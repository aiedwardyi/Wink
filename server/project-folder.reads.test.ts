// What a send reads to find the chat's folder, counted instead of timed: old lines and files on this PC.
import type * as Fs from "node:fs";
import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { applyResolvedProjectFolder, checkProjectFolders, resolveProjectFolder, userProjectTexts, userProjectTextsInPieces, type ProjectFolderInput } from "./project-folder.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";

const reads = vi.hoisted(() => ({ files: 0 }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- counts the real reads; nothing is replaced.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const count = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A) => { reads.files++; return read(...args); };
  const counted = { ...actual, readFileSync: count(actual.readFileSync), readdirSync: count(actual.readdirSync), statSync: count(actual.statSync) };
  return { ...counted, default: counted };
});

type Row = { role: string; kind: string; text: string; at: number };
const temps = createTempDirs();
afterAll(() => temps.remove());

let root: string;
let rows: Row[];
let remembered: string | undefined;
beforeEach(() => {
  root = temps.make(join(tmpdir(), "folder-reads-"));
  rows = [];
  remembered = undefined;
});
const folder = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
/** Until what is made next gets a later time than `dir` has: some PCs' file clock stands still for several milliseconds. */
const laterThan = (dir: string) => {
  const probe = join(root, "clock");
  do writeFileSync(probe, ""); while (statSync(probe).mtimeMs <= statSync(dir).mtimeMs);
};
const say = (text: string) => rows.push({ role: "user", kind: "text", text, at: rows.length + 1 });

/** One send, the way server/index.ts resolves its folder; counts the old lines and files it read on the server thread. */
async function send(text: string, recentPaths: string[] = []) {
  if (rows.at(-1)?.text !== text) say(text);
  const input = { remembered, userTexts: userProjectTexts(rows), recentPaths, searchRoots: [join(root, "home")], history: rows };
  const matchAll = vi.spyOn(String.prototype, "matchAll");
  reads.files = 0;
  try {
    const checked = await checkProjectFolders(input);
    const cwd = applyResolvedProjectFolder({ ...input, checked, remember: (dir) => { remembered = dir; }, forget: () => { remembered = undefined; } });
    return { cwd, patterns: matchAll.mock.calls.length, files: reads.files };
  } finally {
    matchAll.mockRestore();
  }
}

describe("a send in a long chat", () => {
  it("checks the folder for a loaded chat before a send without reading its old files again", async () => {
    const dir = folder("shop");
    for (let i = 0; i < 64; i++) say(`Look at ${folder("work-" + i)}`);
    say(`Now use ${dir}`);
    const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "// The spawn shape", "let enginesReady", "server/index.ts");
    const task = { resumeCursors: {} };
    const store = { taskByThread: () => task, loaded: () => true, activePath: () => rows, messagesFor: () => rows };
    const launch = evalSlice<() => Promise<{ fresh?: { cwd?: string } }>>({
      store, box: { boxConfigured: () => false }, cfg: {}, otherWriter: () => null, projectPathsFromRecords: () => [], pageVersion: () => undefined,
      userProjectTexts, userProjectTextsInPieces, ensureWorkspace: () => root,
      checkProjectFolders: (input: ProjectFolderInput) => checkProjectFolders({ ...input, searchRoots: [] }),
      resolveProjectFolder: (input: ProjectFolderInput) => resolveProjectFolder({ ...input, searchRoots: [] }),
      bot: { id: "bot", threadId: "shop", composio: false, shareTerminalWithChat: false, computer: "off" },
      instance: { instanceId: "one", driverKind: "claudeAgent", adapter: { capabilities: {} } },
    }, `${ts.transpile(source, { target: ts.ScriptTarget.ESNext })}; return () => prepareLaunch(bot, instance);`, "prewarm");
    expect((await launch()).fresh?.cwd).toBe(dir);
    reads.files = 0;
    expect((await launch()).fresh?.cwd).toBe(dir);
    expect(reads.files).toBeLessThan(5);
  });

  it("reads the new line and no older one, and no file it already read", async () => {
    const projects = Array.from({ length: 20 }, (_, i) => folder(`home/project-${i}`));
    for (let i = 0; i < 2000; i++) say(`Please make page ${i} calmer, see C:/gone/place-${i % 50}`);
    await send("And now the header", projects);
    for (const text of ["And the footer", "Then the Sidebar too", "And the footer"]) {
      const { cwd, patterns, files } = await send(text, projects);
      expect(cwd).toBeUndefined();
      expect(patterns).toBeLessThan(40);
      expect(files).toBeLessThan(5);
    }
  });

  it("reads no older line again when the last one is corrected, and corrected again", async () => {
    const projects = Array.from({ length: 20 }, (_, i) => folder(`home/project-${i}`));
    for (let i = 0; i < 2000; i++) say(`Please make page ${i} calmer`);
    await send("And now the header", projects);
    await send("And the foter", projects);
    for (const text of ["And the footer", "And the footer, in blue"]) {
      rows.pop();
      expect((await send(text, projects)).patterns).toBeLessThan(40);
    }
  });

  it("switches to a folder named in a new message, also after a restart, an edit, a retry and a branch switch", async () => {
    const [first, second, third, fourth, fifth] = ["one", "two", "three", "four", "five"].map((name) => folder(`work/${name}`));
    expect((await send(`work in ${first}`)).cwd).toBe(first);
    expect((await send("keep going")).cwd).toBe(first);
    expect((await send(`now ${second}`)).cwd).toBe(second);
    // a restart loads the rows anew
    rows = rows.map((row) => ({ ...row }));
    expect((await send("keep going")).cwd).toBe(second);
    expect((await send(`now ${third}`)).cwd).toBe(third);
    // an edit adds the changed line as a new row; a retry sends the last line again
    expect((await send(`now ${fourth}`)).cwd).toBe(fourth);
    expect((await send(`now ${fourth}`)).cwd).toBe(fourth);
    // another branch keeps every row, and a synced change can rewrite one in place
    rows[rows.length - 1] = { ...rows.at(-1)!, text: `now ${fifth}` };
    expect((await send("keep going")).cwd).toBe(fifth);
    expect(remembered).toBe(fifth);
  });

  it("finds a folder made after the line that named it", async () => {
    const home = folder("home");
    expect((await send("make a new project called Lighthouse")).cwd).toBeUndefined();
    expect((await send("go ahead")).cwd).toBeUndefined();
    laterThan(home);
    const made = folder("home/Lighthouse");
    expect((await send("add tests")).cwd).toBe(made);
  });

  it("reads the chat again only once when a quoted folder appears", async () => {
    const quoted = join(root, "My Site");
    await send(`open "${quoted}" for me`);
    for (let i = 0; i < 200; i++) say("make it calmer");
    expect((await send("go ahead")).cwd).toBeUndefined();
    folder("My Site");
    expect((await send("again")).cwd).toBe(quoted);
    const later = await send("and again");
    expect(later.cwd).toBe(quoted);
    expect(later.patterns).toBeLessThan(40);
  });

  it("finds a folder behind hundreds of files and folders, and reads none of them", async () => {
    const home = folder("home");
    for (let i = 0; i < 401; i++) {
      writeFileSync(join(home, `a-file-${i}`), "");
      folder(`home/folder-${i}`);
    }
    const harbour = folder("home/zzz-harbour");
    const { cwd, files } = await send("work in zzz-harbour now");
    expect(cwd).toBe(harbour);
    expect(files).toBeLessThan(10);
    expect((await send("Please fix the Login page")).files).toBeLessThan(10);
  });

  it("finds a linked folder, a folder's readme name behind hidden ones, and no linked or broken file", async () => {
    const home = folder("home");
    for (let i = 0; i < 401; i++) writeFileSync(join(home, `.dot-${i}`), "");
    writeFileSync(join(folder("home/site"), "README.md"), "# Nimbus\n");
    symlinkSync(folder("elsewhere"), join(home, "linked-app"), "junction");
    symlinkSync(folder("gone"), join(home, "broken-app"), "junction");
    rmSync(join(root, "gone"), { recursive: true });
    expect((await send("work in broken-app")).cwd).toBeUndefined();
    expect((await send("work in linked-app")).cwd).toBe(join(home, "linked-app"));
    expect((await send("tidy Nimbus please")).cwd).toBe(join(home, "site"));
  });

  it("knows a project by its new name once its readme changes", async () => {
    const site = folder("work/site");
    writeFileSync(join(site, "README.md"), "# Nimbus\n");
    expect((await send("tidy Stratus please", [site])).cwd).toBeUndefined();
    writeFileSync(join(site, "README.md"), "# Stratus app\n\nRenamed.\n");
    writeFileSync(join(site, "README.md"), "# Stratus\n\nRenamed again.\n");
    expect((await send("keep going", [site])).cwd).toBe(site);
  });

  it("still forgets a folder an earlier line ruled out", async () => {
    const orbit = folder("work/orbit");
    remembered = orbit;
    expect((await send("not orbit")).cwd).toBeUndefined();
    remembered = orbit;
    expect((await send("keep going")).cwd).toBeUndefined();
    expect(remembered).toBeUndefined();
  });
});
