import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MapPrs } from "../shared/map-flow.ts";
import { createMapPane } from "./map-pane.ts";
import { createMapPrs } from "./map-prs.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const folders: string[] = [];
const servers: Server[] = [];
const temp = () => { const folder = mkdtempSync(join(tmpdir(), "wink-map-prs-")); folders.push(folder); return folder; };
function repo(origin?: string) {
  const root = temp();
  execFileSync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  if (origin) execFileSync("git", ["-C", root, "remote", "add", "origin", origin], { windowsHide: true });
  return root;
}

const NOW = Date.parse("2026-12-20T10:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

type Counts = Record<string, number>;
const listed = (counts: Counts = {}) => Object.entries(counts).map(([state, count]) => ({ state, count }));
interface PullOver { title?: string; url?: string; author?: { login: string } | null; isDraft?: boolean }
const pull = (number: number, checks: Counts | null = { SUCCESS: 3 }, over: PullOver = {}, statuses: Counts = {}) => ({
  id: `PR_${number}`, number, title: `Change ${number}`, isDraft: false, updatedAt: ago(number), headRefOid: `sha${number}`, author: { login: "dana-cole" },
  commits: { nodes: [{ commit: { statusCheckRollup: checks && { contexts: { totalCount: [...Object.values(checks), ...Object.values(statuses)].reduce((all, count) => all + count, 0), checkRunCountsByState: listed(checks), statusContextCountsByState: listed(statuses) } } } }] }, ...over,
});
const answer = (nodes: object[], total = nodes.length) => ({ data: { viewer: { login: "dana-cole" }, repository: {
  pullRequests: { totalCount: total, nodes }, refs: { totalCount: 14 }, defaultBranchRef: { target: { committedDate: ago(120), messageHeadline: "Keep the cart after signing in" } },
} } });
const check = (name: string, from: number, to: number | null, conclusion = "SUCCESS") => ({ name, status: to === null ? "IN_PROGRESS" : "COMPLETED", conclusion: to === null ? null : conclusion, startedAt: ago(from), completedAt: to === null ? null : ago(to) });
const running = (lists: Record<number, object[]>) => ({ data: { nodes: Object.entries(lists).map(([number, nodes]) => ({ number: Number(number), commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: nodes.length, nodes: nodes.slice(0, 100) } } } }] } })) } });
const usual = (lists: object[][], state = "SUCCESS") => ({ data: { repository: { pullRequests: { nodes: lists.map(nodes => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { totalCount: nodes.length, nodes } } } }] } })) } } } });
const kind = (args: string[]) => args.some(arg => arg.startsWith("ids[]=")) ? "running" : args.some(arg => arg.includes("states:MERGED")) ? "usual" : "open";
type Say = () => object;
const github = (says: { open: Say; running?: Say; usual?: Say }) => vi.fn(async (_cwd: string, args: string[]) => `HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 4990\r\n\r\n${JSON.stringify(says[kind(args)]!())}`);
const kinds = (gh: ReturnType<typeof github>) => gh.mock.calls.map(([, args]) => kind(args));
const fails = (message: string, code: string | number = 1, stdout = "") => () => { throw Object.assign(new Error(message), { code, stdout }); };
const offline = fails("Command failed: gh api graphql\nerror connecting to api.github.com");

it("lists the open pull requests with GitHub's own counts", async () => {
  const gh = github({ open: () => answer([
    pull(1, { SUCCESS: 20, SKIPPED: 2, NEUTRAL: 1 }),
    pull(2, { SUCCESS: 2 }, { author: { login: "mina-park" }, isDraft: true }, { SUCCESS: 1 }),
    pull(3, null, { author: null }),
  ], 64) });
  expect(await createMapPrs(gh).read([repo("git@github.com:Harbor-Shop/harbor-shop.git")])).toEqual({
    repo: "harbor-shop", url: "https://github.com/Harbor-Shop/harbor-shop", total: 64, branches: 14, commit: { title: "Keep the cart after signing in", at: NOW - 7_200_000 },
    rows: [
      { number: 1, title: "Change 1", by: "dana-cole", last: NOW - 60_000, checks: { ok: 23, total: 23, state: "pass" } },
      { number: 2, title: "Change 2", by: "mina-park", other: true, draft: true, last: NOW - 120_000, checks: { ok: 3, total: 3, state: "pass" } },
      { number: 3, title: "Change 3", by: "ghost", other: true, last: NOW - 180_000 },
    ],
  });
  expect(kinds(gh)).toEqual(["open"]);
  expect(gh.mock.calls[0]![1]).toEqual(expect.arrayContaining(["owner=Harbor-Shop", "name=harbor-shop"]));
});

it("only ever reads: every call is one GraphQL query", async () => {
  const gh = github({ open: () => answer([pull(1, { FAILURE: 1, IN_PROGRESS: 1 })]), running: () => running({}), usual: () => usual([]) });
  await createMapPrs(gh).read([repo("https://github.com/o/r.git")]);
  expect(kinds(gh).toSorted()).toEqual(["open", "running", "usual"]);
  for (const [, args] of gh.mock.calls) {
    expect(args.slice(0, 6)).toEqual(["api", "graphql", "--hostname", "github.com", "--include", "-f"]);
    expect(args[6]).toMatch(/^query=query\(/);
  }
});

it("keeps every letter of a stranger's title and builds no address from it", async () => {
  const title = "[x](https://evil.example) **now** 한글 " + "a".repeat(200);
  const list = await createMapPrs(github({ open: () => answer([pull(1, null, { title, url: "https://evil.example/pull/1" })]) })).read([repo("https://github.com/o/r")]);
  expect(list?.rows[0]?.title).toBe(title);
  expect(JSON.stringify({ ...list, rows: [{ ...list?.rows[0], title: "" }] })).not.toContain("evil");
});

it("shares one answer per project for 25 seconds, over folders and readers", async () => {
  const gh = github({ open: () => answer([pull(1)]) });
  const prs = createMapPrs(gh);
  const one = repo("https://github.com/o/r.git"), two = repo("git@github.com:o/r.git");
  await Promise.all([prs.read([one]), prs.read([two])]);
  await prs.read([one]);
  expect(gh).toHaveBeenCalledTimes(1);
  vi.setSystemTime(NOW + 26_000);
  await prs.read([two]);
  expect(gh).toHaveBeenCalledTimes(2);
});

it("asks for the times of running checks in one question and for the usual ones once a day", async () => {
  const gh = github({
    open: () => answer([pull(1, { SUCCESS: 1, IN_PROGRESS: 1 }), pull(2, { FAILURE: 1, QUEUED: 1 }), pull(3)]),
    running: () => running({ 1: [check("lint", 5, 4), check("test", 5, null)], 2: [check("lint", 2, 1, "FAILURE"), check("test", 2, null)] }),
    usual: () => usual([[check("lint", 60, 59), check("test", 60, 51), check("docs", 60, 60, "SKIPPED")]]),
  });
  const prs = createMapPrs(gh);
  const root = repo("https://github.com/o/r");
  const rows = (await prs.read([root]))!.rows;
  expect(rows[0]).toMatchObject({ checks: { ok: 1, total: 3, state: "run" }, run: { left: 4 } });
  expect(rows[1]).toMatchObject({ checks: { ok: 0, total: 3, state: "fail" }, run: { left: 7 }, red: ["lint"] });
  expect(rows[2]?.run).toBeUndefined();
  expect(gh.mock.calls.find(([, args]) => kind(args) === "running")![1]).toEqual(expect.arrayContaining(["ids[]=PR_1", "ids[]=PR_2"]));
  vi.setSystemTime(NOW + 60_000);
  expect((await prs.read([root]))!.rows[0]?.run?.left).toBe(3);
  expect(kinds(gh)).toEqual(["open", "running", "usual", "open", "running"]);
});

it("names the red checks of now, also after a rerun with the same counts", async () => {
  let checks = [check("lint", 9, 8), check("test (windows)", 9, 2, "TIMED_OUT")];
  const gh = github({ open: () => answer([pull(1, { SUCCESS: 1, FAILURE: 1 })]), running: () => running({ 1: checks }) });
  const prs = createMapPrs(gh);
  const root = repo("https://github.com/o/r");
  expect((await prs.read([root]))!.rows[0]).toMatchObject({ checks: { ok: 1, total: 2, state: "fail" }, red: ["test (windows)"] });
  checks = [check("lint", 1, 0, "FAILURE"), check("test (windows)", 1, 0)];
  vi.setSystemTime(NOW + 60_000);
  expect((await prs.read([root]))!.rows[0]?.red).toEqual(["lint"]);
  expect(kinds(gh)).toEqual(["open", "running", "open", "running"]);
});

it("tells no minutes from a check list that GitHub cut at 100", async () => {
  const many = Array.from({ length: 199 }, (_, i) => check(`job ${i}`, 9, 8));
  const full = [check("test", 60, 51)];
  let usually = full;
  const gh = github({ open: () => answer([pull(1, { SUCCESS: 199, IN_PROGRESS: 1 }), pull(2, { IN_PROGRESS: 1 })]), running: () => running({ 1: [...many, check("test", 2, null)], 2: [check("test", 2, null)] }), usual: () => usual([usually]) });
  const root = repo("https://github.com/o/r");
  const rows = (await createMapPrs(gh).read([root]))!.rows;
  expect(rows[0]).toMatchObject({ checks: { ok: 199, total: 200, state: "run" } });
  expect(rows.map(row => row.run?.left)).toEqual([undefined, 7]);
  usually = [...many, ...full];
  expect((await createMapPrs(gh).read([root]))!.rows.map(row => row.run?.left)).toEqual([undefined, undefined]);
});

it("shows the list without a ring when the times can't be read", async () => {
  const gh = github({ open: () => answer([pull(1, { IN_PROGRESS: 1 })]), running: offline, usual: offline });
  const list = await createMapPrs(gh).read([repo("https://github.com/o/r")]);
  expect(list?.rows[0]).toMatchObject({ checks: { ok: 0, total: 1, state: "run" } });
  expect(list?.rows[0]?.run).toBeUndefined();
  expect(list?.failed).toBeUndefined();
});

it("keeps the last list, without a ring, while GitHub is out of reach, and Retry asks at once", async () => {
  const file = join(temp(), "map-prs.json");
  const root = repo("https://github.com/o/r");
  await createMapPrs(github({ open: () => answer([pull(1, { IN_PROGRESS: 1 })]), running: () => running({ 1: [check("test", 1, null)] }), usual: () => usual([]) }), file).read([root]);
  vi.setSystemTime(NOW + 720_000);
  let open: Say = offline;
  const gh = github({ open: () => open() });
  const later = createMapPrs(gh, file);
  expect((await later.last([root]))?.rows).toHaveLength(1);
  expect(gh).not.toHaveBeenCalled();
  const old = await later.read([root]);
  expect(old).toMatchObject({ failed: NOW, rows: [{ number: 1, checks: { state: "run" } }] });
  expect(old?.rows[0]?.run).toBeUndefined();
  open = () => answer([]);
  expect(await later.read([root])).toMatchObject({ total: 0, rows: [] });
  expect((await later.read([root]))?.failed).toBeUndefined();
});

it("shows nothing without gh, a sign-in, the right to see the project or a first list, and forgets a list it may not show", async () => {
  const root = repo("https://github.com/o/r");
  for (const gone of [fails("spawn gh ENOENT", "ENOENT"), fails("To get started with GitHub CLI, please run:  gh auth login", 4), fails("gh: HTTP 401: Bad credentials"), fails("gh: Could not resolve to a Repository with the name 'o/r'.")]) {
    const file = join(temp(), "map-prs.json");
    await createMapPrs(github({ open: () => answer([pull(1)]) }), file).read([root]);
    const prs = createMapPrs(github({ open: gone }), file);
    expect(await prs.last([root])).not.toBeNull();
    expect(await prs.read([root])).toBeNull();
    expect(await prs.last([root])).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("{}");
  }
  expect(await createMapPrs(github({ open: offline })).read([root])).toBeNull();
  const broken = join(temp(), "map-prs.json");
  writeFileSync(broken, "{\"https://github.com/o/r\":{\"at\":1,\"list\":{\"url\":\"https://evil.example\"}}}");
  expect(await createMapPrs(github({ open: offline }), broken).last([root])).toBeNull();
});

it("keeps the last list as long as GitHub asks to be left alone", async () => {
  const root = repo("https://github.com/o/r");
  let open: Say = () => answer([pull(1)]);
  const gh = github({ open: () => open() });
  const prs = createMapPrs(gh, join(temp(), "map-prs.json"));
  await prs.read([root]);
  open = fails("gh: API rate limit exceeded", 1, `HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${(NOW + 600_000) / 1000}\r\n\r\n{}`);
  vi.setSystemTime(NOW + 60_000);
  expect(await prs.read([root])).toMatchObject({ failed: NOW, total: 1 });
  open = () => answer([]);
  vi.setSystemTime(NOW + 599_000);
  expect(await prs.read([root])).toMatchObject({ failed: NOW, total: 1 });
  expect(gh).toHaveBeenCalledTimes(2);
  vi.setSystemTime(NOW + 600_000);
  expect((await prs.read([root]))?.total).toBe(0);
});

it.each(["running", "usual"] as const)("asks nothing more until the pause is over that GitHub asks for on the %s checks", async paused => {
  const root = repo("https://github.com/o/r");
  const says: Record<"open" | "running" | "usual", Say> = {
    open: () => answer([pull(1, { IN_PROGRESS: 1 })]),
    running: () => running({ 1: [check("test", 2, null)] }),
    usual: () => usual([[check("test", 60, 51)]]),
  };
  const well = says[paused];
  says[paused] = fails("gh: HTTP 429", 1, "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 600\r\n\r\n{}");
  const gh = github({ open: () => says.open(), running: () => says.running(), usual: () => says.usual() });
  const prs = createMapPrs(gh);
  expect((await prs.read([root]))?.rows).toHaveLength(1);
  says[paused] = well;
  for (const later of [60_000, 599_000]) {
    vi.setSystemTime(NOW + later);
    const old = await prs.read([root]);
    expect(old).toMatchObject({ failed: NOW, rows: [{ number: 1, checks: { ok: 0, total: 1, state: "run" } }] });
    expect(old?.rows[0]?.run).toBeUndefined();
  }
  expect(gh).toHaveBeenCalledTimes(3);
  vi.setSystemTime(NOW + 600_000);
  const fresh = await prs.read([root]);
  expect(fresh?.failed).toBeUndefined();
  expect(fresh?.rows[0]?.run).toBeDefined();
});

it("asks nothing for a folder without a GitHub project", async () => {
  const gh = github({ open: () => answer([]) });
  const prs = createMapPrs(gh);
  expect(await prs.read([])).toBeNull();
  expect(await prs.read([temp(), repo(), repo("https://gitlab.com/o/r.git"), repo("https://evil.example/github.com/o/r")])).toBeNull();
  expect(await prs.last([repo()])).toBeNull();
  expect(gh).not.toHaveBeenCalled();
});

async function allRead(res: Response) {
  const reader = res.body!.getReader();
  for (let text = ""; !text.endsWith("\n\n") || text.slice(text.lastIndexOf("data: ")).includes('"reading":true');) text += new TextDecoder().decode((await reader.read()).value);
}

it("serves the project of the helper in view, else the bot's own folder", async () => {
  const own = repo("https://github.com/o/own"), helper = repo("https://github.com/o/helper"), plain = temp();
  const gh = github({ open: () => answer([]) });
  const feature = createMapPane({
    gh, folder: () => own, subscribe: () => () => {},
    panes: async () => [{ sessionId: "here", cwd: helper }, { sessionId: "plain", cwd: plain }, { sessionId: "far", cwd: plain, host: "box" }],
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const at = `http://127.0.0.1:${await listenLocal(server)}`;
  // SAFETY: the route answers with the list createMapPrs built.
  const project = async (worker: string) => (await fetch(`${at}/prs?worker=${worker}`).then(res => res.json() as Promise<MapPrs>)).repo;
  expect(await project("")).toBe("own");
  const abort = new AbortController();
  await allRead(await fetch(`${at}/live`, { signal: abort.signal }));
  abort.abort();
  expect(await project("here")).toBe("helper");
  expect(await project("plain")).toBe("own");
  expect(await project("far")).toBe("own");
});

it("serves the project another helper works in when neither the helper in view nor the bot's folder has one", async () => {
  const plain = temp(), helper = repo("https://github.com/o/helper");
  const feature = createMapPane({
    gh: github({ open: () => answer([pull(1)]) }), folder: () => plain, subscribe: () => () => {},
    panes: async () => [{ sessionId: "script", cwd: temp() }, { sessionId: "self", cwd: repo("https://github.com/o/elsewhere"), self: [] }, { sessionId: "here", cwd: helper }],
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const at = `http://127.0.0.1:${await listenLocal(server)}`;
  // SAFETY: the route answers with the list createMapPrs built, or null without a project.
  const ask = async (query: string) => (await fetch(`${at}/prs?${query}`).then(res => res.json() as Promise<MapPrs | null>))?.repo;
  expect(await ask("worker=script")).toBeUndefined();
  const abort = new AbortController();
  await allRead(await fetch(`${at}/live`, { signal: abort.signal }));
  expect(await ask("worker=script")).toBe("helper");
  expect(await ask("worker=script&cached=1")).toBe("helper");
  abort.abort();
});

it("answers for the task that asks, whichever task is open, and marks a list from outside its folder", async () => {
  const harbor = repo("https://github.com/o/harbor"), sails = repo("https://github.com/o/sails");
  const folders: Record<string, string> = { t1: harbor, t2: sails };
  const feature = createMapPane({
    gh: github({ open: () => answer([]) }), folder: (_bot, task = "t1") => folders[task], subscribe: () => () => {},
    panes: async () => [{ sessionId: "self-sails", cwd: sails, self: [] }],
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const at = `http://127.0.0.1:${await listenLocal(server)}`;
  // SAFETY: the route answers with the list createMapPrs built.
  const ask = async (query: string) => { const { repo, away } = await fetch(`${at}/prs?${query}`).then(res => res.json() as Promise<MapPrs>); return [repo, away]; };
  expect(await ask("worker=&thread=t2")).toEqual(["sails", undefined]);
  expect(await ask("worker=&thread=t1")).toEqual(["harbor", undefined]);
  const abort = new AbortController();
  await allRead(await fetch(`${at}/live?thread=t1`, { signal: abort.signal }));
  expect(await ask("worker=self-sails&thread=t1")).toEqual(["sails", true]);
  expect(await ask("worker=self-sails&thread=t1&cached=1")).toEqual(["sails", true]);
  expect(await ask("worker=self-sails&thread=t2")).toEqual(["sails", undefined]);
  abort.abort();
});
