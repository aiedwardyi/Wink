import { execFileSync } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { MapRepo, MapSnapshot } from "../shared/map-pane.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";
import { mapCommitDiff, mapFileDiff, mapFiles as mapChanges, mapFork, mapGit, mapHead, mapDiffLines, mapRepoFiles, mapWalkFiles, MAP_LINE_LIMIT } from "./map-git.ts";
import { createMapPane, type MapPaneRecord } from "./map-pane.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { openSse } from "./testing/sse.ts";
import { watchMapPanes } from "./map-events.ts";
import { terminalReadGrant } from "./terminal-grant.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

const roots: string[] = [];
const servers: Server[] = [];
const streams: ServerResponse[] = [];
const mapFiles = async (...args: Parameters<typeof mapChanges>) => (await mapChanges(...args)).files;
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.end();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  for (const root of roots.splice(0)) await removeTempDir(root);
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), "wink-map-test-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(root, "file.ts"), "const before = 1;\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  return { root, git, base: git("rev-parse", "HEAD") };
}

it("updates the helper's file list when an untracked name changes", async () => {
  const { root, base } = repo();
  const map = await open([{ sessionId: "pane-a", cwd: root, baseHead: base }]);
  const paths = () => fetch(`${map.url}/repo?worker=pane-a`).then(res => res.json()).then(data => (data as MapRepo).paths.sort());
  writeFileSync(join(root, "old.ts"), "draft");
  const first = await map.until(data => data.workers[0].files.some(file => file.path === "old.ts"));
  expect(await paths()).toEqual(["file.ts", "old.ts"]);
  rmSync(join(root, "old.ts"));
  writeFileSync(join(root, "new.ts"), "draft");
  const next = await map.until(data => data.workers[0].files.some(file => file.path === "new.ts"));
  expect(next.workers[0].repoRevision).not.toBe(first.workers[0].repoRevision);
  expect(await paths()).toEqual(["file.ts", "new.ts"]);
  map.close();
});

it("keeps committed, staged, unstaged and untracked edits against launch HEAD", async () => {
  const { root, git, base } = repo();
  writeFileSync(join(root, "file.ts"), "const after = 2;\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "edit");
  writeFileSync(join(root, "new.ts"), "new\nfile\n");
  const files = await mapFiles(root, base);
  expect(files).toEqual(expect.arrayContaining([{ path: "file.ts", added: 1, removed: 1, ranges: [[1, 1]] }, { path: "new.ts", added: 2, removed: 0, ranges: [[1, 2]] }]));
  expect((await mapFileDiff(root, base, files[0])).lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "remove", text: "const before = 1;" }),
    expect.objectContaining({ kind: "add", text: "const after = 2;" }),
  ]));
  writeFileSync(join(root, "file.ts"), "const staged = 3;\n");
  git("add", "file.ts");
  writeFileSync(join(root, "file.ts"), "const unstaged = 4;\n");
  expect((await mapFileDiff(root, base, files[0])).lines.some(line => line.text === "const unstaged = 4;")).toBe(true);
});

it("handles literal unusual paths, deleted files, binary files and large new files", async () => {
  const { root, git, base } = repo();
  git("rm", "-q", "file.ts");
  writeFileSync(join(root, "[hello] space.ts"), "one\ntwo");
  writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, "large.ts"), "x".repeat(2200) + "\n" + "line\n".repeat(1200));
  const files = await mapFiles(root, base);
  expect(files.find(file => file.path === "file.ts")).toMatchObject({ added: 0, removed: 1, deleted: true });
  expect(files.find(file => file.path === "[hello] space.ts")?.deleted).toBeUndefined();
  expect(files.find(file => file.path === "[hello] space.ts")?.added).toBe(2);
  expect(files.find(file => file.path === "large.ts")?.added).toBe(1201);
  expect(await mapFileDiff(root, base, files.find(file => file.path === "image.bin")!)).toEqual({ lines: [], binary: true });
  const large = await mapFileDiff(root, base, files.find(file => file.path === "large.ts")!);
  expect(large.capped).toBe(true);
  expect(large.lines).toHaveLength(MAP_LINE_LIMIT);
  expect(large.lines[0].text).toHaveLength(2000);
});

it("reads plain patches when user Git colors are always enabled", async () => {
  const { root, git, base } = repo();
  git("config", "color.ui", "always");
  git("config", "color.diff", "always");
  writeFileSync(join(root, "file.ts"), "const colored = 2;\n");
  const files = await mapFiles(root, base);
  expect((await mapFileDiff(root, base, files[0])).lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "remove", text: "const before = 1;" }),
    expect.objectContaining({ kind: "add", text: "const colored = 2;" }),
  ]));
});

it("runs no command a repo's own config names", async () => {
  const { root, git, base } = repo();
  const slash = (path: string) => path.replace(/\\/g, "/");
  const marker = join(root, "..", `${root.split(/[\\/]/).pop()}-ran.txt`);
  const hook = join(root, "..", `${root.split(/[\\/]/).pop()}-hook.cjs`);
  roots.push(marker, hook);
  writeFileSync(hook, "require('fs').appendFileSync(process.argv[2], process.argv[3] + '\\n'); if (process.argv[3] === 'clean') process.stdin.pipe(process.stdout);\n");
  const run = (what: string) => `"${slash(process.execPath)}" "${slash(hook)}" "${slash(marker)}" ${what}`;
  git("config", "core.fsmonitor", run("fsmonitor"));
  git("config", "filter.evil.clean", run("clean"));
  git("config", "filter.evil.required", "true");
  writeFileSync(join(root, ".gitattributes"), "* filter=evil\n");
  writeFileSync(join(root, "file.ts"), "const after = 2;\n");
  const files = await mapFiles(root, base);
  await mapFileDiff(root, base, files.find(file => file.path === "file.ts")!);
  await mapRepoFiles(root);
  expect(files.map(file => file.path).sort()).toEqual([".gitattributes", "file.ts"]);
  expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
});

it("starts git without saved keys or Wink's token", async () => {
  const { root } = repo();
  vi.stubEnv("GEMINI_API_KEY", "saved");
  vi.stubEnv("OMB_COMMS_TOKEN", "boot");
  try {
    const env = await mapGit(root, ["-c", "alias.wink-env=!env", "wink-env"]);
    expect(env).toContain("GIT_OPTIONAL_LOCKS=0");
    expect(env).not.toMatch(/GEMINI_API_KEY|OMB_COMMS_TOKEN/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a deleted file diff separate from its replacement directory", async () => {
  const { root, git, base } = repo();
  git("rm", "-q", "file.ts");
  mkdirSync(join(root, "file.ts"));
  writeFileSync(join(root, "file.ts", "app.ts"), "new\n");
  git("add", ".");
  const files = await mapFiles(root, base);
  expect(files).toHaveLength(2);
  expect((await mapFileDiff(root, base, files.find(file => file.path === "file.ts")!)).lines).toEqual([
    { kind: "remove", text: "const before = 1;", line: 1 },
  ]);
  expect((await mapFileDiff(root, base, files.find(file => file.path === "file.ts/app.ts")!)).lines).toEqual([
    { kind: "add", text: "new", line: 1 },
  ]);
});

it("reads the whole file with its changes marked", async () => {
  const { root, git } = repo();
  const text = (six: string) => Array.from({ length: 12 }, (_, index) => index === 5 ? six : `line ${index + 1}`).join("\n") + "\n";
  writeFileSync(join(root, "file.ts"), text("line 6"));
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "long");
  writeFileSync(join(root, "file.ts"), text("line six"));
  const base = git("rev-parse", "HEAD");
  const [file] = await mapFiles(root, base);
  expect((await mapFileDiff(root, base, file)).lines.map(line => line.kind)).toEqual(["fold", ...Array(3).fill("context"), "remove", "add", ...Array(3).fill("context"), "fold"]);
  const whole = await mapFileDiff(root, base, file, true);
  expect(whole.lines.map(line => line.kind)).toEqual([...Array(5).fill("context"), "remove", "add", ...Array(6).fill("context")]);
  expect(whole.lines.at(-1)).toEqual({ kind: "context", text: "line 12", line: 12 });
});

it("keeps each changed file's launch line ranges for clash checks", async () => {
  const { root, git } = repo();
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(root, "file.ts"), lines.join("\n") + "\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "long");
  const base = git("rev-parse", "HEAD");
  const edited = lines.toSpliced(18, 0, "inserted").toSpliced(10, 2).with(2, "three");
  writeFileSync(join(root, "file.ts"), edited.join("\n") + "\n");
  writeFileSync(join(root, "new.ts"), "a\nb\n");
  const files = await mapFiles(root, base);
  expect(files.find(file => file.path === "file.ts")?.ranges).toEqual([[3, 3], [11, 12], [18, 18]]);
  expect(files.find(file => file.path === "new.ts")?.ranges).toEqual([[1, 2]]);
});

it("maps a worker's ranges onto another worker's launch commit so the same original line compares", async () => {
  const { root, git } = repo();
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
  const write = (text: string[]) => writeFileSync(join(root, "file.ts"), text.join("\n") + "\n");
  const commit = (text: string[]) => { write(text); git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "step"); return git("rev-parse", "HEAD"); };
  const common = commit(lines);
  const shifted = lines.toSpliced(0, 0, ...Array.from({ length: 100 }, (_, index) => `top ${index}`)).toSpliced(160, 1, "gone");
  const base = commit(shifted);
  write(shifted.with(149, "edited"));
  expect((await mapFiles(root, base)).find(file => file.path === "file.ts")?.ranges).toEqual([[150, 150]]);
  expect((await mapFiles(root, base, common)).find(file => file.path === "file.ts")?.ranges).toEqual([[50, 50]]);
  write(shifted.with(160, "again").with(50, "inside").with(170, "after"));
  expect((await mapFiles(root, base, common)).find(file => file.path === "file.ts")?.ranges).toEqual([[0, 0], [61, 61], [71, 71]]);
});

it("reads launch line ranges when user Git drops or renames the a/ and b/ prefixes", async () => {
  for (const config of ["diff.noprefix", "diff.mnemonicPrefix"]) {
    const { root, git, base } = repo();
    git("config", config, "true");
    writeFileSync(join(root, "file.ts"), "const changed = 2;\n");
    expect((await mapFiles(root, base)).find(file => file.path === "file.ts")?.ranges).toEqual([[1, 1]]);
  }
});

it("leaves out clash ranges when moving them onto the common launch commit fails or is cut off", async () => {
  const { root, git, base } = repo();
  writeFileSync(join(root, "file.ts"), "const changed = 2;\n");
  expect((await mapFiles(root, base, "0".repeat(40))).find(file => file.path === "file.ts")?.ranges).toBeUndefined();
  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index + 1} ${"x".repeat(24)}`);
  const commit = (text: string[]) => { writeFileSync(join(root, "file.ts"), text.join("\n") + "\n"); git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "step"); return git("rev-parse", "HEAD"); };
  const common = commit(lines);
  const shifted = lines.map((line, index) => index % 2 ? line : `${line} moved`);
  const launch = commit(shifted);
  writeFileSync(join(root, "file.ts"), shifted.with(19_990, "edited").join("\n") + "\n");
  expect((await mapFiles(root, launch)).find(file => file.path === "file.ts")?.ranges).toEqual([[19_991, 19_991]]);
  expect((await mapFiles(root, launch, common)).find(file => file.path === "file.ts")?.ranges).toBeUndefined();
});

it("walks a folder without Git for its file names, skipping dependencies and capping entries", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wink-map-plain-"));
  roots.push(folder);
  for (const dir of ["notes", "node_modules/pkg", ".git"]) mkdirSync(join(folder, dir), { recursive: true });
  for (const file of ["b.txt", "a.txt", "notes/c.md", "node_modules/pkg/index.js", ".git/HEAD"]) writeFileSync(join(folder, file), "x\n");
  const feature = createMapPane({ panes: async () => [{ sessionId: "pane-a", cwd: folder, label: "SCRIPT" }], subscribe: () => () => {} });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/live") streams.push(res);
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const url = `http://127.0.0.1:${await listenLocal(server)}`;
  const abort = new AbortController();
  const reader = (await fetch(`${url}/live`, { signal: abort.signal })).body!.getReader();
  let text = "";
  const whole = () => text.split("\n\n").slice(0, -1).map((event) => JSON.parse(event.slice(6))).find((data) => !data.reading);
  while (!whole()) text += new TextDecoder().decode((await reader.read()).value);
  expect(whole().workers[0]).toMatchObject({ git: false, files: [] });
  const listed = await fetch(`${url}/repo?worker=pane-a`).then(res => res.json());
  abort.abort();
  expect(listed).toEqual({ name: expect.stringMatching(/^wink-map-plain-/), paths: ["a.txt", "b.txt", "notes/c.md"] });
  expect(await mapWalkFiles(folder, 3)).toEqual({ paths: ["a.txt", "b.txt"], partial: true });
  expect(await mapWalkFiles(folder, 6)).toEqual({ paths: ["a.txt", "b.txt", "notes/c.md"] });
});

it("says a folder without Git was listed only in part", async () => {
  const { root } = plain();
  for (let i = 0; i < 5_001; i++) writeFileSync(join(root, `f${String(i).padStart(4, "0")}.txt`), "");
  const map = await open([{ sessionId: "pane-p", cwd: root, label: "PLAIN" }]);
  await map.until(() => true);
  const listed = await fetch(`${map.url}/repo?worker=pane-p`).then(res => res.json() as Promise<{ paths: string[]; partial?: boolean }>);
  map.close();
  expect(listed.paths).toHaveLength(5_000);
  expect(listed.partial).toBe(true);
}, 60_000);

it("reads further into a cut-off diff when asked for more lines", async () => {
  const { root, git, base } = repo();
  writeFileSync(join(root, "long.ts"), "line\n".repeat(1200));
  const file = (await mapFiles(root, base)).find(each => each.path === "long.ts")!;
  expect((await mapFileDiff(root, base, file)).lines).toHaveLength(MAP_LINE_LIMIT);
  const more = await mapFileDiff(root, base, file, false, 1000);
  expect([more.lines.length, more.capped]).toEqual([1000, true]);
  expect((await mapFileDiff(root, base, file, false, 5000)).capped).toBe(false);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "long");
  const sha = git("rev-parse", "HEAD");
  expect((await mapCommitDiff(root, sha, "long.ts")).lines).toHaveLength(MAP_LINE_LIMIT);
  expect((await mapCommitDiff(root, sha, "long.ts", 1000)).lines).toHaveLength(1000);
});

it("shows the whole file when only its mode changed", async () => {
  const { root, git, base } = repo();
  git("update-index", "--chmod=+x", "file.ts");
  const [file] = await mapFiles(root, base);
  expect(file).toEqual({ path: "file.ts", added: 0, removed: 0 });
  expect((await mapFileDiff(root, base, file, true)).lines).toEqual([{ kind: "context", text: "const before = 1;", line: 1 }]);
});

it("folds unchanged runs between unified hunks and caps rendered lines", () => {
  const diff = mapDiffLines("@@ -20,1 +20,1 @@\n-old\n+new\n@@ -50,1 +50,1 @@\n-next\n+last\n");
  expect(diff.lines.filter(line => line.kind === "fold").map(line => [line.line, line.count])).toEqual([[1, 19], [21, 29]]);
  expect(mapDiffLines("@@ -1,0 +1,1000 @@\n" + "+x\n".repeat(1000))).toMatchObject({ capped: true });
});

it.each([1999, 2000, 2001])("caps tracked content at 2000 characters (%s)", length => {
  const diff = mapDiffLines(`@@ -0,0 +1,1 @@\n+${"x".repeat(length)}\n`);
  expect(diff.lines[0].text).toHaveLength(Math.min(length, 2000));
  expect(diff.capped).toBe(length > 2000);
});

it("never shows the bot's thread title as a worker's task", async () => {
  const { root } = repo();
  const deps = { panes: async (): Promise<MapPaneRecord[]> => [{ sessionId: "pane-a", cwd: root, label: "ENGINE-ROWS | opus" }, { sessionId: "pane-b", cwd: root, label: "BIG-PIC | sonnet" }], title: () => "Initialize as my Orbit teacher", subscribe: () => () => {} };
  const feature = createMapPane(deps);
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    streams.push(res);
    void feature.handle(req, res, "bot", "live", url);
  });
  servers.push(server);
  const abort = new AbortController();
  const reader = (await fetch(`http://127.0.0.1:${await listenLocal(server)}/live`, { signal: abort.signal })).body!.getReader();
  let text = "";
  while (!text.includes("BIG-PIC")) text += new TextDecoder().decode((await reader.read()).value);
  abort.abort();
  const { workers }: MapSnapshot = JSON.parse(text.slice(text.lastIndexOf("data: ") + 6).trim());
  expect(workers.map(worker => worker.nick)).toEqual(["ENGINE-ROWS", "BIG-PIC"]);
  expect(text).not.toContain("Initialize as my Orbit teacher");
});

it("does no work before opening, refreshes from real edit events, and stops on close", async () => {
  const { root, git } = repo();
  const read = vi.fn(async (): Promise<MapPaneRecord[]> => [{ sessionId: "pane-a", cwd: root, label: "ALPHA | script", main: false, exited: false }]);
  let listener: (() => void) | undefined;
  const unsub = vi.fn();
  const feature = createMapPane({ panes: read, subscribe: (_bot, next) => { listener = next; return unsub; } });
  expect(read).not.toHaveBeenCalled();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/live") streams.push(res);
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const url = `http://127.0.0.1:${await listenLocal(server)}`;
  const abort = new AbortController();
  const response = await fetch(`${url}/live`, { signal: abort.signal });
  const reader = response.body!.getReader();
  let buffered = "";
  async function until(check: (data: MapSnapshot) => boolean): Promise<MapSnapshot> {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const data: MapSnapshot = JSON.parse(buffered.slice(6, end));
        buffered = buffered.slice(end + 2);
        if (check(data)) return data;
      } else buffered += new TextDecoder().decode((await reader.read()).value);
    }
  }
  await until(data => data.workers.length === 1);
  writeFileSync(join(root, "file.ts"), "const realEdit = 7;\n");
  const changed = await until(data => data.workers[0]?.files.length === 1);
  expect(changed.workers[0]).toMatchObject({ path: "file.ts", nick: "ALPHA" });
  const diff = await fetch(`${url}/file?worker=pane-a&path=file.ts`).then(res => res.json());
  expect(diff).toMatchObject({ lines: expect.arrayContaining([expect.objectContaining({ text: "const realEdit = 7;" })]) });
  expect((await fetch(`${url}/file?worker=pane-a&path=../outside`)).status).toBe(404);
  writeFileSync(join(root, ".git", "info", "exclude"), "ignored.log\n");
  writeFileSync(join(root, "ignored.log"), "noise\n");
  const listed = await fetch(`${url}/repo?worker=pane-a`).then(res => res.json() as Promise<{ name: string; paths: string[] }>);
  expect(listed.paths).toEqual(["file.ts"]);
  expect(listed.name).toMatch(/^wink-map-test-/);
  expect((await fetch(`${url}/repo?worker=pane-b`)).status).toBe(404);
  abort.abort();
  await vi.waitFor(() => expect(unsub).toHaveBeenCalledOnce());
  const count = read.mock.calls.length;
  writeFileSync(join(root, "file.ts"), "closed\n");
  listener?.();
  expect(read).toHaveBeenCalledTimes(count);
  expect((await fetch(`${url}/file?worker=pane-a&path=file.ts`)).status).toBe(404);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "worker commit");
  const againAbort = new AbortController();
  const again = await fetch(`${url}/live`, { signal: againAbort.signal });
  const first = new TextDecoder().decode((await again.body!.getReader().read()).value);
  expect(JSON.parse(first.split("\n\n")[0].slice(6)).workers[0].files).toEqual([{ path: "file.ts", added: 1, removed: 1, ranges: [[1, 1]], stamp: expect.any(String) }]);
  againAbort.abort();
});

it("names every live worker in its first snapshot and has them all read in its last", async () => {
  const workers = ["pane-a", "pane-b", "pane-c"].map(sessionId => {
    const { root } = repo();
    writeFileSync(join(root, "file.ts"), `const ${sessionId.slice(-1)} = 2;\n`);
    return { sessionId, cwd: root, label: sessionId.toUpperCase() };
  });
  const feature = createMapPane({ panes: async () => workers, subscribe: () => () => {} });
  const server = createServer((req, res) => {
    streams.push(res);
    void feature.handle(req, res, "bot", "live", new URL(req.url!, "http://localhost"));
  });
  servers.push(server);
  const abort = new AbortController();
  const reader = (await fetch(`http://127.0.0.1:${await listenLocal(server)}/live`, { signal: abort.signal })).body!.getReader();
  let text = "";
  const seen = (): MapSnapshot[] => text.split("\n\n").slice(0, -1).map(line => JSON.parse(line.slice(6)));
  while (!seen().length || seen().at(-1)!.reading) text += new TextDecoder().decode((await reader.read()).value);
  abort.abort();
  expect(seen()[0]!.workers.map(worker => [worker.nick, worker.reading])).toEqual([["PANE-A", true], ["PANE-B", true], ["PANE-C", true]]);
  expect(seen().at(-1)!.workers.map(worker => [worker.nick, worker.files.length, worker.reading])).toEqual([["PANE-A", 1, undefined], ["PANE-B", 1, undefined], ["PANE-C", 1, undefined]]);
});

it("names the helpers while the bot's own chat is still read, then brings its row in whole", async () => {
  const { root, base } = repo(), mine = repo();
  writeFileSync(join(mine.root, "file.ts"), "const own = 2;\n");
  let chat!: (rows: MapPaneRecord[]) => void;
  const own = new Promise<MapPaneRecord[]>(resolve => { chat = resolve; });
  const map = await open([], undefined, undefined, createMapPane({ panes: async () => [{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }], own: () => own, subscribe: () => () => {} }), true);
  const rows = ({ workers }: MapSnapshot) => workers.map(worker => [worker.nick, worker.reading, worker.files.length]);
  expect(rows(await map.until(() => true))).toEqual([["ALPHA", true, 0]]);
  expect(rows(await map.until(() => true))).toEqual([["ALPHA", undefined, 0]]);
  chat([{ sessionId: "self-a", cwd: mine.root, label: "Teacher", self: ["file.ts"] }]);
  expect(rows(await map.until(data => !data.reading))).toEqual([["ALPHA", undefined, 0], ["Teacher", undefined, 1]]);
  expect(map.seen.flatMap(rows)).not.toContainEqual(["Teacher", true, 0]);
  map.close();
});

it("serves a file of the bot's own row to a file tab also while that row is read again", async () => {
  const { root, base } = repo(), mine = repo();
  writeFileSync(join(mine.root, "file.ts"), "const own = 2;\n");
  let self = ["file.ts"];
  let read = Promise.resolve();
  let finish!: () => void;
  const feature = createMapPane({
    panes: async () => [{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }],
    own: async () => [{ sessionId: "self-a", cwd: mine.root, label: "Teacher", self }],
    reason: () => read.then(() => undefined),
    subscribe: () => () => {},
  });
  const first = await open([], undefined, undefined, feature, true);
  await first.until(data => !data.reading);
  first.close();
  self = ["file.ts", "other.ts"];
  read = new Promise(resolve => { finish = resolve; });
  const again = await open([], undefined, undefined, feature, true);
  expect((await again.until(() => true)).reading).toBe(true);
  expect((await fetch(`${again.url}/raw?worker=self-a&path=file.ts`)).status).toBe(200);
  finish();
  expect((await again.until(data => !data.reading)).workers.map(({ nick }) => nick)).toEqual(["ALPHA", "Teacher"]);
  again.close();
});

it("compares line ranges on the first helper's launch commit, also when only git could tell it", async () => {
  const { root, git, base } = repo();
  const work = join(mkdtempSync(join(tmpdir(), "wink-map-work-")), "work");
  roots.push(join(work, ".."));
  git("worktree", "add", "-q", "-b", "work", work);
  writeFileSync(join(work, "file.ts"), "// moved\nconst before = 1;\n");
  git("-C", work, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "move");
  const launch = git("-C", work, "rev-parse", "HEAD");
  writeFileSync(join(work, "file.ts"), "// moved\nconst before = 2;\n");
  for (const first of [{ baseHead: base }, {}]) {
    const map = await open([{ sessionId: "pane-a", cwd: root, label: "FIRST", ...first }, { sessionId: "pane-b", cwd: work, label: "MOVED", baseHead: launch }]);
    expect((await map.until(() => true)).workers[1]!.files[0]!.ranges).toEqual([[1, 1]]);
    map.close();
  }
});

it("drops a helper that closes without reading the others again", async () => {
  const { root, git, base } = repo();
  const work = join(mkdtempSync(join(tmpdir(), "wink-map-work-")), "work");
  roots.push(join(work, ".."));
  git("worktree", "add", "-q", "-b", "work", work);
  git("-C", work, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "launch");
  writeFileSync(join(work, "file.ts"), "const before = 2;\n");
  const workers = [{ sessionId: "pane-a", cwd: root, label: "FIRST", baseHead: base }, { sessionId: "pane-b", cwd: work, label: "SECOND", baseHead: git("-C", work, "rev-parse", "HEAD") }];
  const map = await open(workers);
  const { revision } = (await map.until(() => true)).workers[1]!;
  workers.shift();
  map.chat();
  expect((await map.until(data => data.workers.length === 1)).workers[0]!.revision).toBe(revision);
  map.close();
});

async function open(workers: MapPaneRecord[], flows?: string, folder?: string, shared?: ReturnType<typeof createMapPane>, unread = false) {
  let listener = () => {};
  const feature = shared ?? createMapPane({ panes: async () => workers, subscribe: (_bot, next) => { listener = next; return () => {}; }, flows, folder: folder ? () => folder : undefined });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/live") streams.push(res);
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const url = `http://127.0.0.1:${await listenLocal(server)}`;
  const abort = new AbortController();
  const reader = (await fetch(`${url}/live`, { signal: abort.signal })).body!.getReader();
  const seen: MapSnapshot[] = [];
  let buffered = "";
  async function until(check: (data: MapSnapshot) => boolean): Promise<MapSnapshot> {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const data: MapSnapshot = JSON.parse(buffered.slice(6, end));
        buffered = buffered.slice(end + 2);
        if (data.reading && !unread) continue;
        seen.push(data);
        if (check(data)) return data;
      } else {
        const { value, done } = await reader.read();
        // A closed stream reads as done forever: without this a failed wait spins.
        if (done) throw new Error("Map stream ended");
        buffered += new TextDecoder().decode(value);
      }
    }
  }
  return { url, seen, until, chat: () => listener(), close: () => abort.abort() };
}

it("reopens on the last snapshot and file list at once, then sends the fresh read", async () => {
  const { root, base } = repo();
  writeFileSync(join(root, "file.ts"), "const first = 2;\n");
  const folder = mkdtempSync(join(tmpdir(), "wink-map-plain-"));
  roots.push(folder);
  writeFileSync(join(folder, "a.txt"), "x\n");
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const feature = createMapPane({ panes: async () => [{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }, { sessionId: "pane-b", cwd: folder, label: "PLAIN" }], subscribe: () => disconnected });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/live") streams.push(res);
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const url = `http://127.0.0.1:${await listenLocal(server)}`;
  const live = async () => {
    const abort = new AbortController();
    const reader = (await fetch(`${url}/live`, { signal: abort.signal })).body!.getReader();
    let buffered = "";
    const next = async (whole = true): Promise<MapSnapshot> => {
      while (!buffered.includes("\n\n")) buffered += new TextDecoder().decode((await reader.read()).value);
      const end = buffered.indexOf("\n\n");
      const data = JSON.parse(buffered.slice(6, end));
      buffered = buffered.slice(end + 2);
      return whole && data.reading ? next() : data;
    };
    return { next, close: () => abort.abort() };
  };
  const paths = (data: MapSnapshot) => data.workers[0].files.map(file => file.path);
  const listed = (worker = "pane-a") => fetch(`${url}/repo?worker=${worker}`).then(res => res.json());
  const first = await live();
  expect(paths(await first.next())).toEqual(["file.ts"]);
  expect(await listed()).toMatchObject({ paths: ["file.ts"] });
  expect(await listed("pane-b")).toMatchObject({ paths: ["a.txt"] });
  first.close();
  // Polling /repo before disconnect starts a background read that replaces the cached list.
  await closed;
  expect((await fetch(`${url}/repo?worker=pane-a`)).status).toBe(404);
  writeFileSync(join(root, "added.ts"), "const added = 1;\n");
  writeFileSync(join(folder, "b.txt"), "x\n");
  const again = await live();
  const last = await again.next(false);
  expect([paths(last), last.reading]).toEqual([["file.ts"], undefined]);
  expect(await listed()).toMatchObject({ paths: ["file.ts"] });
  expect(await listed("pane-b")).toMatchObject({ paths: ["a.txt", "b.txt"] });
  expect((await fetch(`${url}/file?worker=pane-a&path=file.ts`)).status).toBe(200);
  let fresh = paths(await again.next());
  while (fresh.length < 2) fresh = paths(await again.next());
  expect(fresh).toEqual(["file.ts", "added.ts"]);
  await vi.waitFor(async () => expect(await listed()).toMatchObject({ paths: ["added.ts", "file.ts"] }));
  again.close();
});

it.each([0, 1, 2])("keeps helper %i, who wrote last, on top when files are only read, and a real change on top at once", async (writer) => {
  const { watch: real } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const named = new Map<string, (event: "change", name: string) => void>();
  // Windows names a file last read over an hour ago when git reads it. Last access can be off on a PC, so the event is sent here.
  vi.mocked(watch).mockImplementation(((root: string, options: object, listener: (event: string, name: string | null) => void) => {
    const watcher = real(root, options, listener);
    named.set(realpathSync.native(root), listener);
    listener("change", "file.ts");
    return watcher;
  }) as typeof watch);
  const hour = 3_600_000;
  const now = Math.floor(Date.now() / 1_000) * 1_000 + 123;
  const wrote = (i: number) => new Date(now - (i === writer ? 2 : 3 + i) * hour);
  const crew = [0, 1, 2].map((i) => {
    const { root, base } = repo();
    for (const file of ["file.ts", "other.ts"]) { writeFileSync(join(root, file), "const after = 2;\n"); utimesSync(join(root, file), new Date(now - 2 * hour), wrote(i)); }
    return { sessionId: `pane-${i}`, cwd: root, label: `H${i}`, baseHead: base };
  });
  const top = ({ workers }: MapSnapshot) => workers.reduce((last, worker) => worker.editedAt > last.editedAt ? worker : last).nick;
  const reread = (since: MapSnapshot, ids: number[]) => (data: MapSnapshot) => ids.every((i) => data.workers[i]!.revision !== since.workers[i]!.revision);
  try {
    const map = await open(crew);
    const first = await map.until(() => true);
    expect(top(first)).toBe(`H${writer}`);
    for (const { cwd } of crew) named.get(realpathSync.native(cwd))!("change", "other.ts");
    expect(top(await map.until(reread(first, [0, 1, 2])))).toBe(`H${writer}`);
    const [next, after] = [(writer + 1) % 3, (writer + 2) % 3];
    writeFileSync(join(crew[next]!.cwd, "new.ts"), "x\n");
    await map.until((data) => top(data) === `H${next}`);
    writeFileSync(join(crew[after]!.cwd, "file.ts"), "const back = 3;\n");
    utimesSync(join(crew[after]!.cwd, "file.ts"), wrote(after), wrote(after));
    const back = await map.until((data) => top(data) === `H${after}`);
    named.get(realpathSync.native(crew[after]!.cwd))!("change", "other.ts");
    expect(top(await map.until(reread(back, [after])))).toBe(`H${after}`);
    rmSync(join(crew[writer]!.cwd, "file.ts"));
    await map.until((data) => top(data) === `H${writer}`);
    map.close();
  } finally { vi.mocked(watch).mockReset(); }
}, 20_000);

it("reads every helper once before it reads one again that was named meanwhile", async () => {
  const { watch: real } = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(watch).mockImplementation(((root: string, options: object, listener: (event: string, name: string | null) => void) => {
    const watcher = real(root, options, listener);
    listener("change", "file.ts");
    return watcher;
  }) as typeof watch);
  try {
    const crew = Array.from({ length: 6 }, (_, i) => {
      const { root, base } = repo();
      writeFileSync(join(root, "file.ts"), "const after = 2;\n");
      return { sessionId: `pane-${i}`, cwd: root, label: `H${i}`, baseHead: base };
    });
    const map = await open(crew, undefined, undefined, undefined, true);
    const whole = await map.until((data) => !data.reading);
    const reads = crew.map((_, i) => new Set(map.seen.map(({ workers }) => workers[i]!.revision).filter(Boolean)).size);
    expect(reads).toEqual(crew.map(() => 1));
    await map.until(({ workers }) => workers.every((worker, i) => worker.revision !== whole.workers[i]!.revision));
    map.close();
  } finally { vi.mocked(watch).mockReset(); }
}, 20_000);

it("stamps a rewrite that keeps a file's line counts and edit time anew, also while Code is closed, and leaves the other files' stamps", async () => {
  const { root, base } = repo();
  const time = new Date(Math.floor(Date.now() / 1000) * 1000 - 9_750);
  const write = (text: string) => { writeFileSync(join(root, "file.ts"), text); utimesSync(join(root, "file.ts"), time, time); };
  writeFileSync(join(root, "other.ts"), "const other = 1;\n");
  utimesSync(join(root, "other.ts"), time, time);
  write("const v1 = 1;\n");
  const workers = [{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }];
  let disconnected = () => {};
  const feature = createMapPane({ panes: async () => workers, subscribe: () => () => disconnected() });
  const live = await open(workers, undefined, undefined, feature);
  const stamps = (data: MapSnapshot) => ["file.ts", "other.ts"].map(path => data.workers[0].files.find(file => file.path === path)?.stamp);
  const [v1, other] = stamps(await live.until(() => true));
  expect(v1).toBeTypeOf("string");
  write("const v2 = 1;\n");
  const [v2, same] = stamps(await live.until(data => stamps(data)[0] !== v1));
  expect(same).toBe(other);
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  live.close();
  await closed;
  write("const v3 = 1;\n");
  const again = await open(workers, undefined, undefined, feature);
  const [v3, still] = stamps(await again.until(data => stamps(data)[0] !== v2));
  expect(v3).not.toBe(v1);
  expect(still).toBe(other);
  again.close();
});

it.each(["its own repo", "a linked worktree"])("re-reads a helper's changes in %s when the commit they are compared against moves with no file edit", async (where) => {
  const main = repo();
  const commit = (git: typeof main.git, message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", message);
  main.git("branch", "-M", "main");
  let { root } = main;
  if (where === "a linked worktree") {
    root = `${main.root}-linked`;
    roots.push(root);
    main.git("worktree", "add", "-q", "-b", "work", root);
  } else main.git("checkout", "-qb", "work");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8" }).trim();
  writeFileSync(join(root, "file.ts"), "const mine = 2;\n");
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: main.base }]);
  const stamp = (data: MapSnapshot) => data.workers[0].files.find(file => file.path === "file.ts")?.stamp;
  const first = stamp(await map.until(data => data.workers[0].files.length === 1));
  commit(git, "helper commit");
  writeFileSync(join(root, "later.ts"), "const later = 1;\n");
  expect(stamp(await map.until(data => data.workers[0].files.length === 2))).toBe(first);
  // The trunk takes the helper's commit: no file on disk changes.
  git("update-ref", "refs/heads/main", "HEAD");
  const taken = await map.until(data => !stamp(data));
  expect(taken.workers[0].files.map(file => file.path)).toEqual(["later.ts"]);
  map.close();
});

it("marks only the worker whose folder is gone and still opens the others", async () => {
  const { root, base } = repo();
  writeFileSync(join(root, "file.ts"), "const kept = 2;\n");
  const map = await open([{ sessionId: "pane-gone", cwd: join(root, "missing"), label: "GONE", baseHead: base }, { sessionId: "pane-ok", cwd: root, label: "OK" }]);
  const first = await map.until(() => true);
  map.close();
  expect(first.error).toBeUndefined();
  expect(first.workers.map(worker => [worker.nick, worker.files.length, worker.error])).toEqual([["GONE", 0, true], ["OK", 1, undefined]]);
});

it("keeps a healthy worker's changes clear of another worker's failed read, with no blink on later events", async () => {
  const broken = repo();
  const healthy = repo();
  const map = await open([{ sessionId: "pane-a", cwd: broken.root, label: "BROKEN", baseHead: broken.base }, { sessionId: "pane-b", cwd: healthy.root, label: "HEALTHY", baseHead: healthy.base }]);
  await map.until(data => data.workers.length === 2);
  rmSync(join(broken.root, ".git"), { recursive: true, force: true });
  writeFileSync(join(broken.root, "file.ts"), "const lost = 2;\n");
  await map.until(data => data.workers[0].error === true);
  writeFileSync(join(healthy.root, "file.ts"), "const kept = 2;\n");
  const after = await map.until(data => data.workers[1].files.length === 1);
  for (let event = 0; event < 3; event++) map.chat();
  writeFileSync(join(healthy.root, "file.ts"), "const kept = 3;\n");
  await map.until(data => data.workers[1].editedAt > after.workers[1].editedAt);
  expect((await fetch(`${map.url}/file?worker=pane-b&path=file.ts`)).status).toBe(200);
  map.close();
  const broke = map.seen.findIndex(data => data.workers[0]?.error);
  expect(map.seen.slice(broke).every(data => data.workers[0].error === true)).toBe(true);
  expect(map.seen.some(data => data.error || data.workers[1]?.error)).toBe(false);
});

it("lists only the worker's own files and commits after it merges the trunk", async () => {
  const { root, git, base } = repo();
  const commit = (path: string, subject: string) => { writeFileSync(join(root, path), `${subject}\n`); git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", subject); };
  git("branch", "-M", "main");
  git("checkout", "-qb", "work");
  commit("own.ts", "own work");
  const before = await open([{ sessionId: "pane-a", cwd: root, label: "WORK", baseHead: base }]);
  expect((await before.until(() => true)).workers[0].files.map(file => file.path)).toEqual(["own.ts"]);
  before.close();
  git("checkout", "-q", "main");
  for (const name of ["one", "two", "three"]) commit(`theirs-${name}.ts`, `theirs ${name}`);
  git("checkout", "-q", "work");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "-q", "--no-edit", "main");
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "WORK", baseHead: base }]);
  expect((await map.until(() => true)).workers[0].files.map(file => file.path)).toEqual(["own.ts"]);
  const flow = await fetch(`${map.url}/flow?worker=pane-a`).then(res => res.json());
  map.close();
  expect(flow).toMatchObject({ total: 2, commits: [{ subject: "Merge branch 'main' into work" }, { subject: "own work" }] });
});

it("hands a restarted Map the rows this checkout read last, and none before its first read", async () => {
  const { root, base } = repo();
  const dir = mkdtempSync(join(tmpdir(), "wink-map-last-"));
  roots.push(dir);
  const worker = { sessionId: "pane-a", cwd: root, label: "WORK", baseHead: base };
  const first = await open([worker], join(dir, "map-flows.json"));
  await first.until(() => true);
  expect(await fetch(`${first.url}/flow?worker=pane-a&cached=1`).then(res => res.json())).toBeNull();
  const read = await fetch(`${first.url}/flow?worker=pane-a`).then(res => res.json());
  first.close();
  const again = await open([worker], join(dir, "map-flows.json"));
  await again.until(() => true);
  expect(await fetch(`${again.url}/flow?worker=pane-a&cached=1`).then(res => res.json())).toEqual(read);
  again.close();
});

it("keeps the launch commit for a worker on the trunk and for a branch that has not merged it", async () => {
  const { root, git } = repo();
  const commit = (path: string, subject: string) => { writeFileSync(join(root, path), `${subject}\n`); git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", subject); return git("rev-parse", "HEAD"); };
  git("branch", "-M", "main");
  const fork = git("rev-parse", "HEAD");
  git("checkout", "-qb", "work");
  const launch = commit("before.ts", "before the worker");
  commit("own.ts", "own work");
  expect(await mapFork(root, launch)).toBe(launch);
  git("checkout", "-q", "main");
  const trunk = commit("theirs.ts", "theirs");
  expect(await mapFork(root, fork)).toBe(fork);
  git("checkout", "-q", "work");
  expect(await mapFork(root, launch)).toBe(launch);
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "rebase", "-q", "main");
  expect(await mapFork(root, launch)).toBe(trunk);
});

it("never walks a remote pane's local folder", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wink-map-plain-"));
  roots.push(folder);
  writeFileSync(join(folder, "Desktop.txt"), "home\n");
  const map = await open([{ sessionId: "pane-r", cwd: folder, label: "REMOTE", host: "laptop" }]);
  expect((await map.until(() => true)).workers).toEqual([{ id: "pane-r", nick: "REMOTE", git: false, files: [], editedAt: 0 }]);
  const listed = await fetch(`${map.url}/repo?worker=pane-r`).then(res => res.json());
  map.close();
  expect(listed).toEqual({ name: "", paths: [] });
});

it("names the bot's project folder while it has no helpers", async () => {
  const map = await open([], undefined, "D:/work/app");
  expect(await map.until(() => true)).toEqual({ workers: [], folder: "D:/work/app" });
  map.close();
});

it.each([true, false])("keeps files readable without git with a known launch commit: %s", async (known) => {
  const { root, base } = repo();
  vi.stubEnv(Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const map = await open([{ sessionId: "pane-a", cwd: root, baseHead: known ? base : null }]);
  expect((await map.until(() => true)).workers[0]).toMatchObject({ git: false, error: true, gitMissing: true });
  expect(await fetch(`${map.url}/repo?worker=pane-a`).then(res => res.json())).toMatchObject({ paths: ["file.ts"] });
  expect(await fetch(`${map.url}/raw?worker=pane-a&path=file.ts`).then(res => res.text())).toBe("const before = 1;\n");
  writeFileSync(join(root, "added.ts"), "new");
  await map.until(data => !!data.workers[0].repoRevision);
  expect(await fetch(`${map.url}/repo?worker=pane-a`).then(res => res.json())).toMatchObject({ paths: ["added.ts", "file.ts"] });
  map.close();
});

it("recognizes non-git folders", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wink-map-plain-"));
  roots.push(folder);
  expect(await mapHead(folder)).toBeNull();
});

function plain() {
  const root = mkdtempSync(join(tmpdir(), "wink-map-plain-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { windowsHide: true, encoding: "utf8" }).trim();
  return { root, git };
}

it("shows a worker's new files in a folder without git as they land", async () => {
  const { root } = plain();
  const map = await open([{ sessionId: "pane-p", cwd: root, label: "PLAIN" }]);
  expect((await map.until(() => true)).workers[0]).toMatchObject({ git: false, files: [] });
  writeFileSync(join(root, "01_notes.md"), "one\n");
  const after = await map.until(data => data.workers[0].editedAt > 0);
  expect(after.workers[0]).toMatchObject({ git: false, files: [] });
  expect(after.workers[0].repoRevision).toBeTruthy();
  expect(await fetch(`${map.url}/repo?worker=pane-p`).then(res => res.json())).toMatchObject({ paths: ["01_notes.md"] });
  writeFileSync(join(root, "02_notes.md"), "two\n");
  await map.until(data => data.workers[0].editedAt > after.workers[0].editedAt);
  expect(await fetch(`${map.url}/repo?worker=pane-p`).then(res => res.json())).toMatchObject({ paths: ["01_notes.md", "02_notes.md"] });
  map.close();
});

it("reads a repo with no commits as git with every file new, and keeps it through the first commits", async () => {
  const { root, git } = plain();
  git("init", "-q");
  expect(await mapHead(root)).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  writeFileSync(join(root, "a.md"), "a\n");
  const map = await open([{ sessionId: "pane-g", cwd: root, label: "FRESH" }]);
  expect((await map.until(() => true)).workers[0]).toMatchObject({ git: true, files: [{ path: "a.md", added: 1, removed: 0 }] });
  const unborn = await fetch(`${map.url}/flow?worker=pane-g`);
  expect([unborn.status, await unborn.json()]).toEqual([200, expect.objectContaining({ total: 0, pushed: 0, commits: [], pr: null })]);
  git("commit", "-q", "--allow-empty", "-m", "empty");
  writeFileSync(join(root, "b.md"), "b\n");
  await map.until(data => data.workers[0].files.length === 2);
  git("add", ".");
  git("commit", "-qm", "notes");
  writeFileSync(join(root, "c.md"), "c\n");
  const committed = await map.until(data => data.workers[0].files.length === 3);
  expect(committed.workers[0]).toMatchObject({ git: true, path: "c.md" });
  expect(await fetch(`${map.url}/file?worker=pane-g&path=a.md`).then(res => res.json())).toMatchObject({ lines: [{ kind: "add", text: "a", line: 1 }] });
  map.close();
});

it("revisions survive a preserved timestamp copy followed by an empty folder", async () => {
  const { root, git } = plain();
  git("init", "-q");
  const file = join(root, "a.txt");
  const backup = join(plain().root, "a.txt");
  const latest = join(root, "latest.txt");
  writeFileSync(file, "version-A");
  writeFileSync(backup, "version-B");
  writeFileSync(latest, "pinned");
  utimesSync(file, 1700000000, 1700000000);
  utimesSync(backup, 1700000100, 1700000100);
  utimesSync(latest, 1700000200, 1700000200);
  const map = await open([{ sessionId: "pane-a", cwd: root }]);
  const stamp = (data: MapSnapshot) => data.workers[0].editedAt === 1700000200000;
  let first = await map.until(() => true);
  if (!stamp(first)) {
    mkdirSync(join(root, "output"));
    first = await map.until(stamp);
  }
  cpSync(backup, file, { preserveTimestamps: true });
  const copied = await map.until(data => data.workers[0].path === "a.txt");
  mkdirSync(join(root, "artifacts"));
  const last = await map.until(stamp);
  map.close();
  expect(new Set([first, copied, last].map(data => data.workers[0].revision)).size).toBe(3);
});

it("switches a folder to git once it becomes a repo after Map first read it", async () => {
  const { root, git } = plain();
  writeFileSync(join(root, "a.md"), "a\n");
  const map = await open([{ sessionId: "pane-n", cwd: root, label: "LATER" }]);
  expect((await map.until(() => true)).workers[0].git).toBe(false);
  git("init", "-q");
  const repo = await map.until(data => data.workers[0].git);
  expect(repo.workers[0].files.map(file => file.path)).toEqual(["a.md"]);
  map.close();
});

it("reads a folder that became a repo while Map was closed as git when Map opens again", async () => {
  const { root, git } = plain();
  writeFileSync(join(root, "a.md"), "a\n");
  const feature = createMapPane({ panes: async () => [{ sessionId: "pane-l", cwd: root, label: "LATER" }], subscribe: () => () => {} });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/live") streams.push(res);
    void feature.handle(req, res, "bot", url.pathname.slice(1), url);
  });
  servers.push(server);
  const url = `http://127.0.0.1:${await listenLocal(server)}`;
  const open = async (git: boolean) => {
    const abort = new AbortController();
    const reader = (await fetch(`${url}/live`, { signal: abort.signal })).body!.getReader();
    let buffered = "";
    const last = (): MapSnapshot | undefined => buffered.split("\n\n").slice(0, -1).map(line => JSON.parse(line.slice(6))).at(-1);
    while (!last() || last()!.reading || last()!.workers[0]!.git !== git) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Map stream ended");
      buffered += new TextDecoder().decode(value);
    }
    abort.abort();
    return last()!.workers[0];
  };
  expect((await open(false)).git).toBe(false);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "empty");
  expect(await open(true)).toMatchObject({ git: true, files: [{ path: "a.md" }] });
});

it("subscribes to authorized lifecycle events and disconnects when Map closes", async () => {
  const listener = vi.fn();
  let response: ServerResponse | undefined;
  let closed = false;
  const server = createServer((req, res) => {
    expect(req.url).toBe("/v1/bots/bot/terminal/map-events");
    expect(req.headers.authorization).toBe(`Bearer ${terminalReadGrant("secret", "bot")}`);
    response = res;
    streams.push(res);
    res.once("close", () => { closed = true; });
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write("{}\n");
  });
  servers.push(server);
  const stop = watchMapPanes({ url: `http://127.0.0.1:${await listenLocal(server)}`, token: "secret" }, "bot", listener);
  await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
  response!.write("{}\n");
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
  stop();
  await vi.waitFor(() => expect(closed).toBe(true));
});

it("disconnects when the lifecycle bridge rejects the request", async () => {
  const server = createServer((_req, res) => { res.writeHead(503); res.end(); });
  servers.push(server);
  const disconnected = vi.fn();
  const stop = watchMapPanes({ url: `http://127.0.0.1:${await listenLocal(server)}`, token: "secret" }, "bot", vi.fn(), disconnected);
  try { await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce()); }
  finally { stop(); }
});

it("lists every file of a repo whose file list runs past the usual git output cap", async () => {
  const { root } = repo();
  const dir = "d".repeat(120);
  mkdirSync(join(root, dir));
  for (let i = 0; i < 4500; i++) writeFileSync(join(root, dir, `f${i}.ts`), "");
  const paths = await mapRepoFiles(root);
  expect(paths).toHaveLength(4501);
  expect(paths.join("").length).toBeGreaterThan(512 * 1024);
}, 60_000);

it("shows the lines settled in a merge against its first parent", async () => {
  const { root, git, base } = repo();
  const commit = (text: string) => {
    writeFileSync(join(root, "file.ts"), text + "\n");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", text);
  };
  git("switch", "-qc", "other");
  commit("other");
  git("switch", "-qc", "ours", base);
  commit("ours");
  expect(() => git("-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "other")).toThrow();
  commit("settled");
  const sha = git("rev-parse", "HEAD");
  const map = await open([{ sessionId: "pane-a", cwd: root, baseHead: base }]);
  await map.until(data => data.workers.length > 0);
  expect(await fetch(`${map.url}/commit?worker=pane-a&sha=${sha}`).then(res => res.json())).toMatchObject({ files: [{ path: "file.ts", added: 1, removed: 1 }] });
  expect((await mapCommitDiff(root, sha, "file.ts")).lines).toMatchObject([{ kind: "remove", text: "ours" }, { kind: "add", text: "settled" }]);
  map.close();
});

it("reads one commit's files and diff, and serves a worker's own file to a file tab after the stream closes", async () => {
  const { root, git, base } = repo();
  writeFileSync(join(root, "file.ts"), "const after = 2;\n");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "edit");
  const sha = git("rev-parse", "HEAD");
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }]);
  await map.until(data => data.workers.length > 0);
  expect(await fetch(`${map.url}/commit?worker=pane-a&sha=${sha}`).then(res => res.json())).toEqual({ files: [{ path: "file.ts", added: 1, removed: 1 }] });
  expect(await fetch(`${map.url}/commit?worker=pane-a&sha=${base}`).then(res => res.json())).toEqual({ files: [{ path: "file.ts", added: 1, removed: 0 }] });
  const diff = await fetch(`${map.url}/file?worker=pane-a&path=file.ts&sha=${sha}`).then(res => res.json());
  expect(diff).toMatchObject({ lines: [{ kind: "remove", text: "const before = 1;" }, { kind: "add", text: "const after = 2;" }] });
  expect((await fetch(`${map.url}/commit?worker=pane-a&sha=--output=x`)).status).toBe(404);
  writeFileSync(join(root, "gone.ts"), "soon gone\n");
  git("add", "gone.ts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "add");
  git("rm", "-q", "gone.ts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "drop");
  expect(await fetch(`${map.url}/commit?worker=pane-a&sha=${git("rev-parse", "HEAD")}`).then(res => res.json())).toEqual({ files: [{ path: "gone.ts", added: 0, removed: 1, deleted: true }] });
  map.close();
  const raw = await fetch(`${map.url}/raw?worker=pane-a&path=file.ts`);
  expect([raw.status, raw.headers.get("content-type"), raw.headers.get("content-security-policy"), await raw.text()]).toEqual([200, "text/plain; charset=utf-8", "sandbox", "const after = 2;\n"]);
  for (const path of ["../outside.ts", ".git/config", "missing.ts"]) expect((await fetch(`${map.url}/raw?worker=pane-a&path=${encodeURIComponent(path)}`)).status).toBe(404);
  expect((await fetch(`${map.url}/raw?worker=pane-z&path=file.ts`)).status).toBe(404);
});

it("tells a file tab each change of its file, and that it is gone", async () => {
  const { root, base } = repo();
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }]);
  await map.until(data => data.workers.length > 0);
  map.close();
  const url = `${map.url}/raw?worker=pane-a&path=file.ts`;
  const stream = await openSse(url);
  onTestFinished(stream.close);
  const mark = (await fetch(url)).headers.get("x-file-mark");
  await stream.until(state => state === mark);
  writeFileSync(join(root, "file.ts"), "const live = 3;\n");
  await stream.until(state => /-16$/.test(state));
  rmSync(join(root, "file.ts"));
  await stream.until(state => state === null);
  expect((await fetch(url)).headers.get("x-file-gone")).toBe("1");
});

it("leaves no file open for a file tab that closed before it loaded", async () => {
  const { root, base } = repo();
  writeFileSync(join(root, "large.txt"), "x".repeat(8 * 1024 * 1024));
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }]);
  await map.until(data => data.workers.length > 0);
  map.close();
  const next = () => { const fd = openSync(join(root, "file.ts"), "r"); closeSync(fd); return fd; };
  const before = next();
  for (let i = 0; i < 20; i++) await fetch(`${map.url}/raw?worker=pane-a&path=large.txt`).then(res => res.body!.cancel());
  await vi.waitFor(() => expect(next() - before).toBeLessThan(10), { timeout: 5000 });
});

it("serves a file as it was in the picked commit, even one gone from disk since", async () => {
  const { root, git, base } = repo();
  writeFileSync(join(root, "notes.md"), "one\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "one");
  const sha = git("rev-parse", "HEAD");
  writeFileSync(join(root, "notes.md"), "two\n");
  git("rm", "-q", "file.ts");
  const map = await open([{ sessionId: "pane-a", cwd: root, label: "ALPHA", baseHead: base }]);
  await map.until(data => data.workers.length > 0);
  const raw = (path: string, at = sha) => fetch(`${map.url}/raw?worker=pane-a&path=${encodeURIComponent(path)}&sha=${at}`);
  expect(await raw("notes.md").then(res => res.text())).toBe("one\n");
  expect(await raw("file.ts").then(res => res.text())).toBe("const before = 1;\n");
  expect(await fetch(`${map.url}/raw?worker=pane-a&path=notes.md`).then(res => res.text())).toBe("two\n");
  for (const [path, at] of [["missing.md", sha], ["notes.md", "--output=x"], ["../outside.ts", sha]]) expect((await raw(path, at)).status).toBe(404);
  map.close();
});
