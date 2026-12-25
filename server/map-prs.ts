import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { MapPrRow, MapPrs } from "../shared/map-flow.ts";
import { writeFileAtomic } from "./atomic.ts";
import { mapGit } from "./map-git.ts";
import { ghRun, githubWeb, type MapGh } from "./map-pr.ts";
import { createMapRuns, type MapAsk, type OpenChecks } from "./map-runs.ts";
import { githubProblem, githubSlowdown, headersOf } from "./routine-github.ts";

const COUNTS = "contexts(first:1){totalCount checkRunCountsByState{state count} statusContextCountsByState{state count}}";
const OPEN = `query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{id number title isDraft updatedAt headRefOid author{login} commits(last:1){nodes{commit{statusCheckRollup{${COUNTS}}}}}}} refs(refPrefix:"refs/heads/"){totalCount} defaultBranchRef{target{... on Commit{committedDate messageHeadline}}}}}`;
const SHARED_FOR = 25_000;
const KEEP = 200;

const counts = z.array(z.object({ state: z.string(), count: z.number() })).nullish();
const answerSchema = z.object({ data: z.object({
  viewer: z.object({ login: z.string() }),
  repository: z.object({
    pullRequests: z.object({
      totalCount: z.number(),
      nodes: z.array(z.object({
        id: z.string(), number: z.number().int().positive(), title: z.string(), isDraft: z.boolean(), updatedAt: z.string(), headRefOid: z.string(), author: z.object({ login: z.string() }).nullish(),
        commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ contexts: z.object({ totalCount: z.number(), checkRunCountsByState: counts, statusContextCountsByState: counts }) }).nullish() }) })) }),
      }).nullable()).transform(nodes => nodes.filter(node => node !== null)),
    }),
    refs: z.object({ totalCount: z.number() }).nullish(),
    defaultBranchRef: z.object({ target: z.object({ committedDate: z.string().optional(), messageHeadline: z.string().optional() }) }).nullish(),
  }),
}) });
const savedSchema = z.record(z.string(), z.object({
  at: z.number(),
  list: z.object({
    repo: z.string(), url: z.string().startsWith("https://github.com/"), total: z.number(), branches: z.number(), commit: z.object({ title: z.string(), at: z.number() }).optional(),
    rows: z.array(z.object({
      number: z.number(), title: z.string(), by: z.string(), other: z.boolean().optional(), draft: z.boolean().optional(), last: z.number(), red: z.array(z.string()).optional(),
      checks: z.object({ ok: z.number(), total: z.number(), state: z.enum(["pass", "fail", "run"]) }).optional(),
    })),
  }),
}));
type Saved = z.infer<typeof savedSchema>[string];

const PASSED = /^(?:SUCCESS|NEUTRAL|SKIPPED)$/;
const RUNS = /^(?:QUEUED|IN_PROGRESS|PENDING|WAITING|REQUESTED|EXPECTED)$/;

function readList({ data: { viewer, repository } }: z.infer<typeof answerSchema>, url: string) {
  const open: OpenChecks[] = [];
  const rows = repository.pullRequests.nodes.map((pull): MapPrRow => {
    const contexts = pull.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    const states = [...contexts?.checkRunCountsByState ?? [], ...contexts?.statusContextCountsByState ?? []];
    const sum = (kind: RegExp) => states.reduce((all, { state, count }) => kind.test(state) ? all + count : all, 0);
    const total = contexts?.totalCount ?? 0, ok = sum(PASSED), running = sum(RUNS), failed = total > ok + running;
    if (running || failed) open.push({ id: pull.id, number: pull.number, sha: pull.headRefOid, running: running > 0 });
    return {
      number: pull.number, title: pull.title, by: pull.author?.login ?? "ghost", last: Date.parse(pull.updatedAt),
      ...pull.author?.login !== viewer.login && { other: true }, ...pull.isDraft && { draft: true },
      ...total > 0 && { checks: { ok, total, state: failed ? "fail" as const : running ? "run" as const : "pass" as const } },
    };
  });
  const last = repository.defaultBranchRef?.target;
  const list: MapPrs = {
    repo: url.split("/").at(-1)!, url, total: repository.pullRequests.totalCount, rows, branches: repository.refs?.totalCount ?? 0,
    ...last?.committedDate && { commit: { title: last.messageHeadline ?? "", at: Date.parse(last.committedDate) } },
  };
  return { list, open };
}

// Without gh, a sign-in or a right to see the project there is nothing to show, not even the last list.
const noGithub = (error: Error & { code?: unknown }) => error.code === 4 || githubProblem(error) !== "unread" || /Could not resolve to a Repository/.test(String(error));

/** A project's shared answer. pause: GitHub asked to be left alone until then. */
interface Known { until: number; pause: number; answer: Promise<MapPrs | null> }

export function createMapPrs(gh: MapGh = ghRun, file?: string) {
  const known = new Map<string, Known>();
  const readRuns = createMapRuns();
  let saved: Promise<Map<string, Saved>> | undefined;
  let folder = false;
  const load = () => saved ??= (file ? readFile(file, "utf8").then(text => new Map(Object.entries(savedSchema.parse(JSON.parse(text))))) : Promise.reject(new Error("no file"))).catch(() => new Map());

  async function keep(url: string, list: MapPrs | null) {
    const lists = await load();
    if (!lists.delete(url) && !list) return;
    // The minutes left are old by the time a saved list shows.
    if (list) lists.set(url, { at: Date.now(), list: { ...list, rows: list.rows.map(row => ({ ...row, run: undefined })) } });
    for (const old of [...lists.keys()].slice(0, Math.max(0, lists.size - KEEP))) lists.delete(old);
    if (file) try { if (!folder) { mkdirSync(dirname(file), { recursive: true }); folder = true; } writeFileAtomic(file, JSON.stringify(Object.fromEntries(lists))); } catch { /* the list still shows; only the next open waits */ }
  }

  /** The first of these folders with a project on GitHub. */
  async function project(roots: readonly string[]) {
    for (const root of roots) {
      const url = githubWeb(await mapGit(root, ["remote", "get-url", "origin"]).catch(() => ""));
      if (url) return { root, url };
    }
    return null;
  }

  /** The last list, without minutes, and since when it is old. */
  async function old(url: string): Promise<MapPrs | null> {
    const saved = (await load()).get(url);
    return saved ? { ...saved.list, failed: saved.at } : null;
  }

  async function question(root: string, url: string, entry: Known): Promise<MapPrs> {
    const [owner, name] = url.split("/").slice(-2);
    const repo = [`owner=${owner}`, `name=${name}`];
    const ask: MapAsk = async (answer, query, vars) => {
      const raw = await gh(root, ["api", "graphql", "--hostname", "github.com", "--include", ...[`query=${query}`, ...vars].flatMap(value => ["-f", value])]).catch((error: Error) => {
        const slow = githubSlowdown(error, Date.now());
        if (slow !== undefined) entry.pause = Math.max(entry.pause, Date.now() + slow);
        throw error;
      });
      return answer.parse(JSON.parse(raw.slice(headersOf(raw).length)));
    };
    const { list, open } = readList(await ask(answerSchema, OPEN, repo), url);
    const runs = await readRuns(url, repo, open, ask);
    for (const row of list.rows) {
      const { run, red, total = 0 } = runs.get(row.number) ?? {};
      if (red?.length) row.red = red;
      if (!run || !row.checks) continue;
      row.run = run;
      row.checks.total = Math.max(row.checks.total, total);
    }
    return list;
  }

  async function read(roots: readonly string[]): Promise<MapPrs | null> {
    const at = await project(roots);
    if (!at) return null;
    const { root, url } = at;
    const shared = known.get(url);
    if (shared && Date.now() < shared.until) return shared.answer;
    const entry: Known = { until: Infinity, pause: 0, answer: Promise.resolve(null) };
    known.set(url, entry);
    entry.answer = question(root, url, entry).then(async list => {
      entry.until = Math.max(Date.now() + SHARED_FOR, entry.pause);
      await keep(url, list);
      if (entry.pause > Date.now()) entry.answer = old(url);
      return list;
    }, async (error: Error) => {
      const gone = noGithub(error);
      entry.until = gone || entry.pause ? Math.max(Date.now() + SHARED_FOR, entry.pause) : 0;
      if (gone) { await keep(url, null); return null; }
      return old(url);
    });
    return entry.answer;
  }

  async function last(roots: readonly string[]): Promise<MapPrs | null> {
    const at = await project(roots);
    return at ? (await load()).get(at.url)?.list ?? null : null;
  }

  return { read, last, project };
}
