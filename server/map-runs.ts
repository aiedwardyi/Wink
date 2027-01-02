import { z } from "zod";
import type { MapPrRun } from "../shared/map-flow.ts";
import { checkState } from "./map-pr.ts";

/** Asks GitHub one GraphQL question; vars are name=value. */
export type MapAsk = <T>(answer: z.ZodType<T>, query: string, vars: string[]) => Promise<T>;
/** One open pull request whose checks run or failed. */
export interface OpenChecks { id: string; number: number; sha: string; running: boolean }
interface Checks { run?: MapPrRun; red?: string[]; total?: number }
interface TimeLeft { run: MapPrRun; end: number }
interface Kept { usual?: { at: number; times: UsualTimes | null }; ends: Map<string, { end: number; seen: Set<string> }> }

const RUNNING = `query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{number commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){totalCount nodes{... on CheckRun{name status conclusion startedAt completedAt} ... on StatusContext{name:context state startedAt:createdAt}}}}}}}}}}`;
const USUAL = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:10,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){totalCount nodes{... on CheckRun{name status conclusion startedAt completedAt}}}}}}}}}}}`;
/** GitHub lists this many checks at once: a longer list is not whole, so it tells no minutes. */
const LISTED = 100;
const MIN = 60_000;
const DAY = 86_400_000;

const checkSchema = z.object({ name: z.string(), status: z.string().optional(), state: z.string().optional(), conclusion: z.string().nullish(), startedAt: z.string().nullish(), completedAt: z.string().nullish() });
export type RunCheck = z.infer<typeof checkSchema>;
// A node of another kind comes back empty.
const nodes = <T extends z.ZodType>(item: T) => z.array(z.unknown()).nullish().transform(list => (list ?? []).flatMap(node => { const read = item.safeParse(node); return read.success ? [read.data] : []; }));
const commitOf = <T extends z.ZodType>(rollup: T) => z.object({ nodes: nodes(z.object({ commit: z.object({ statusCheckRollup: rollup.nullish() }) })) });
const runningSchema = z.object({ data: z.object({ nodes: nodes(z.object({ number: z.number(), commits: commitOf(z.object({ contexts: z.object({ totalCount: z.number(), nodes: nodes(checkSchema) }) })) })) }) });
const usualSchema = z.object({ data: z.object({ repository: z.object({ pullRequests: z.object({ nodes: nodes(z.object({ commits: commitOf(z.object({ state: z.string(), contexts: z.object({ totalCount: z.number(), nodes: nodes(checkSchema) }) })) })) }) }) }) });

const at = (time?: string | null) => time ? Date.parse(time) : NaN;
const open = (check: RunCheck) => checkState(check) === "pending";
const ran = (checks: readonly RunCheck[]) => checks.filter(check => check.conclusion !== "SKIPPED" && check.startedAt).map(check => ({ name: check.name, green: check.conclusion === "SUCCESS", from: at(check.startedAt), to: at(check.completedAt) }));
// The second slowest of the last five: the middle one is too hopeful, the slowest one too careful.
const usually = (minutes: readonly number[]) => { const five = minutes.slice(0, 5).sort((a, b) => a - b); return five.at(-2) ?? five.at(-1); };

export interface UsualTimes { usual: Map<string, number>; last: Set<string>; after: number; total: number }

/** How long each check takes, from the check lists of the last green runs, newest first. */
export function usualTimes(greenRuns: readonly { total: number; checks: readonly RunCheck[] }[]): UsualTimes | null {
  const runs = greenRuns.map(run => ran(run.checks)).filter(run => run.length);
  const newest = runs[0];
  if (!newest) return null;
  // GitHub lists the small check that starts only when all others are done late, so the count grows.
  const last = new Set(newest.filter(check => newest.length > 1 && newest.every(other => other === check || other.to <= check.from + 5000)).map(check => check.name));
  const minutes = new Map<string, number[]>();
  const after: number[] = [];
  for (const run of runs) {
    for (const check of run) if (check.green) minutes.set(check.name, [...minutes.get(check.name) ?? [], (check.to - check.from) / MIN]);
    const main = run.filter(check => !last.has(check.name));
    if (main.length) after.push(Math.max(0, (Math.max(...run.map(check => check.to)) - Math.max(...main.map(check => check.to))) / MIN));
  }
  return { usual: new Map([...minutes].map(([name, list]) => [name, usually(list)!])), last, after: usually(after) ?? 0, total: greenRuns[0]!.total };
}

// GitHub drops a check from the list when it runs again, so a run that is gone tells a new start.
const started = (checks: readonly RunCheck[]) => new Set(checks.flatMap(check => check.state ? open(check) ? [] : [check.name] : check.startedAt && /^(?:IN_PROGRESS|COMPLETED)$/.test(check.status ?? "") ? [`${check.name} ${check.startedAt}`] : []));

/** What the row says of checks that run. end is what the last read of this commit promised: it only moves earlier, and -Infinity stays late. */
export function timeLeft(checks: readonly RunCheck[], known: UsualTimes | null, now: number, end = Infinity): TimeLeft {
  if (end === -Infinity) return { run: { late: true }, end };
  const first = Math.min(now, ...ran(checks).map(check => check.from));
  const waits = checks.filter(check => open(check) && !known?.last.has(check.name));
  if (!known || (waits.length && !waits.some(check => known.usual.has(check.name)))) return { run: { since: Math.max(1, Math.round((now - first) / MIN)) }, end };
  const each = waits.map(check => { const usual = known.usual.get(check.name) ?? 0; return check.startedAt ? usual - (now - at(check.startedAt)) / MIN : usual; });
  const next = now + (Math.max(0, ...each) + known.after) * MIN;
  if (next > end + MIN || now > end + MIN) return { run: { late: true }, end };
  const kept = Math.min(end, next);
  return { run: { left: Math.max(1, Math.round((kept - now) / MIN)), part: Math.min(1, (now - first) / Math.max(1, kept - first)) }, end: kept };
}

export function createMapRuns() {
  const projects = new Map<string, Kept>();

  return async function read(project: string, repo: string[], rows: readonly OpenChecks[], ask: MapAsk): Promise<Map<number, Checks>> {
    const kept: Kept = projects.get(project) ?? { ends: new Map() };
    projects.set(project, kept);
    const usual = async () => {
      if (!kept.usual || Date.now() - kept.usual.at >= DAY) {
        const rollups = (await ask(usualSchema, USUAL, repo)).data.repository.pullRequests.nodes.flatMap(pull => pull.commits.nodes[0]?.commit.statusCheckRollup ?? []);
        kept.usual = { at: Date.now(), times: usualTimes(rollups.filter(rollup => rollup.state === "SUCCESS" && rollup.contexts.totalCount <= LISTED).map(({ contexts }) => ({ total: contexts.totalCount, checks: contexts.nodes }))) };
      }
      return kept.usual.times;
    };
    const [lists, times] = await Promise.all([
      rows.length ? ask(runningSchema, RUNNING, rows.map(row => `ids[]=${row.id}`)).then(({ data }) => new Map(data.nodes.map(pull => [pull.number, pull.commits.nodes[0]?.commit.statusCheckRollup?.contexts ?? { totalCount: 0, nodes: [] }])), () => null) : null,
      rows.some(row => row.running) ? usual().catch(() => null) : null,
    ]);
    const ends: Kept["ends"] = new Map();
    const found = new Map<number, Checks>();
    for (const row of rows) {
      const list = lists?.get(row.number);
      const names = list?.nodes.filter(check => checkState(check) === "fail").map(check => check.name);
      const before = kept.ends.get(row.sha);
      if (row.running && before) ends.set(row.sha, before);
      if (!row.running || !list || list.totalCount > LISTED) { found.set(row.number, { red: names }); continue; }
      const checks = list.nodes;
      const seen = started(checks);
      const again = before && [...before.seen].some(check => !seen.has(check));
      const { run, end } = timeLeft(checks, times, Date.now(), again ? undefined : before?.end);
      ends.set(row.sha, { end: run.late ? -Infinity : end, seen });
      found.set(row.number, { run, red: names, total: times?.total });
    }
    kept.ends = ends;
    return found;
  };
}
