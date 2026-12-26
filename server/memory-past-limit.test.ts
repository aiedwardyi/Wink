import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMemoryLookup } from "./memory-lookup.ts";
import { appendNotes } from "./memory-pass.ts";
import { syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { syncBotMemory as syncBotMemory345 } from "./testing/memory-sync-1.0.345.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { appendLines, ensureWorkspace, listMemoryTopics, loadMemory, MEMORY_LOAD_BYTES, MEMORY_LOAD_LINES, MEMORY_SEED, memoryFileRaw, memorySystemPrompt, OVERFLOW_FILE, readMemoryFile, readMemoryTopic, saveMemoryFile, workspaceDir, writeMemoryFile } from "./workspace.ts";

const bot = "museum";
const peer = "annex";
const drive = join(testHome(), "past-limit-drive");
const NOW = new Date(2026, 9, 15, 12).getTime();
const main = (id = bot) => join(ensureWorkspace(id), "MEMORY.md");
const visits = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `- Exhibit ${from + i} stands in the main gallery (noted 2026-05-01)`);
const fact = "- Opal lantern opens on Tuesday (noted 2026-05-02)";
const query = "opal lantern";
// every line of it still loads; one more line and the fact is the first that does not
const full = [...visits(150), fact, ...visits(MEMORY_LOAD_LINES - 151, 150), ""].join("\n");
const note = (line: string, id = bot) => {
  const raw = memoryFileRaw(id);
  appendLines(main(id), appendNotes(raw, [{ line }], NOW).slice(raw.length));
};
const everything = (id: string) => [memoryFileRaw(id), ...listMemoryTopics(id).map(({ name }) => readMemoryTopic(id, name) ?? "")].join("\n");
const recall = () => createMemoryLookup({ dataDir: testHome(), notesPath: () => undefined, clock: () => 0, now: () => NOW });
const take = (index: ReturnType<typeof recall>, id = bot, question = query) => index.take(id, "chat", undefined, question).join("");

afterEach(() => {
  vi.useRealTimers();
  for (const dir of [workspaceDir(bot), workspaceDir(peer), drive]) if (existsSync(dir)) removeTestData(dir);
});

describe("notes past the load budget", () => {
  it.each([["no notes", 0], ["3 KB", 3_000], ["24 KB", 24_000], ["60 KB", 60_000]])("takes a new note of a bot with %s, loads it and keeps every line it had", (_size, bytes) => {
    let before = "";
    for (let i = 0; Buffer.byteLength(before) < bytes; i++) before += `- Exhibit ${i} stands in the main gallery, ${"next to the stairs, ".repeat(i % 9)}since May (noted 2026-05-01)\n`;
    if (before) writeMemoryFile(bot, before);
    note("Uses pnpm");
    expect(memoryFileRaw(bot)).toBe(`${before || MEMORY_SEED}- Uses pnpm (noted 2026-10-15)\n`);
    const loaded = loadMemory(bot, { owner: true })!;
    expect(loaded.text.trimEnd().endsWith("- Uses pnpm (noted 2026-10-15)")).toBe(true);
    expect(Buffer.byteLength(loaded.text)).toBeLessThanOrEqual(MEMORY_LOAD_BYTES);
    expect(loaded.text.trimEnd().split("\n").length + (loaded.hidden ?? 0)).toBe(memoryFileRaw(bot).trimEnd().split("\n").length);
    expect(memorySystemPrompt(bot)).toContain("- Uses pnpm (noted 2026-10-15)");
  });

  it("keeps every line whole when another program adds to the file at the same time", async () => {
    writeMemoryFile(bot, full);
    const path = main();
    const state = new Int32Array(new SharedArrayBuffer(8));
    const writer = new Worker(`
      const { workerData: { path, state } } = require("node:worker_threads");
      const { appendFileSync } = require("node:fs");
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
      for (let i = 0; i < 300; i++) appendFileSync(path, "- Theirs " + i + "\\n");
      Atomics.store(state, 1, 1);
    `, { eval: true, workerData: { path, state } });
    const done = new Promise<number>((resolve, reject) => writer.once("exit", resolve).once("error", reject));
    Atomics.wait(state, 0, 0, 5_000);
    let mine = 0;
    while (mine < 100 || (!Atomics.load(state, 1) && mine < 2_000)) appendLines(path, `- Mine ${mine++}\n`);
    expect(await done).toBe(0);
    const lines = memoryFileRaw(bot).slice(full.length).trimEnd().split("\n");
    expect(lines.filter((line) => line.startsWith("- Theirs "))).toEqual(Array.from({ length: 300 }, (_, i) => `- Theirs ${i}`));
    expect(lines.filter((line) => line.startsWith("- Mine "))).toEqual(Array.from({ length: mine }, (_, i) => `- Mine ${i}`));
    expect(lines).toHaveLength(300 + mine);
    expect(memoryFileRaw(bot).startsWith(full)).toBe(true);
  });

  it("turns away a Settings save opened before a note landed, and keeps both once it is saved again", () => {
    writeMemoryFile(bot, full);
    const opened = readMemoryFile(bot);
    note("Uses pnpm");
    const late = saveMemoryFile(bot, `- Hand edit\n${opened.text}`, opened.revision);
    expect(late.conflict).toBe(true);
    expect(memoryFileRaw(bot)).toBe(`${full}- Uses pnpm (noted 2026-10-15)\n`);
    expect(saveMemoryFile(bot, `- Hand edit\n${late.text}`, late.revision).conflict).toBe(false);
    expect(memoryFileRaw(bot)).toBe(`- Hand edit\n${full}- Uses pnpm (noted 2026-10-15)\n`);
  });

  it("writes nothing for a prompt, a read-only room turn or a turn with notes off", async () => {
    writeMemoryFile(bot, [full, ...visits(80, 400), "- Uses pnpm (noted 2026-10-15)"].join("\n"));
    const before = [memoryFileRaw(bot), ...readdirSync(workspaceDir(bot), { recursive: true })];
    for (const prompt of [memorySystemPrompt(bot), memorySystemPrompt(bot, true), memorySystemPrompt(bot, false, false)]) expect(prompt).toMatch(/older notes are not shown here|older lines of MEMORY.md were cut here/);
    await recall().refresh(bot, true);
    expect([memoryFileRaw(bot), ...readdirSync(workspaceDir(bot), { recursive: true })]).toEqual(before);
  });
});

describe("a note that no longer loads", () => {
  it("answers the first question after a new note took its place", async () => {
    writeMemoryFile(bot, full);
    const running = recall();
    await running.refresh(bot, true);
    expect(memorySystemPrompt(bot)).toContain(fact);
    expect(take(running)).toBe("");
    note("Uses pnpm");
    void running.refresh(bot, true);
    expect(memorySystemPrompt(bot)).not.toContain(fact);
    await running.ready(bot);
    expect(take(running)).toContain(fact);
  });

  it("answers the first question on another PC right after the longer file came in", async () => {
    mkdirSync(drive);
    const first: MemorySyncLedger = { bots: {} }, second: MemorySyncLedger = { bots: {} };
    const push = () => syncBotMemory(drive, "bot-1", ensureWorkspace(bot), first, { host: "first" });
    const pull = () => syncBotMemory(drive, "bot-1", ensureWorkspace(peer), second, { host: "second" });
    writeMemoryFile(bot, full);
    push();
    pull();
    const running = recall();
    await running.refresh(peer, true);
    note("Uses pnpm");
    push();
    expect(Object.values(pull())).toEqual(["pulled"]);
    void running.refresh(peer, true);
    await running.ready(peer);
    expect(memorySystemPrompt(peer)).not.toContain(fact);
    expect(memorySystemPrompt(peer)).toContain("- Uses pnpm (noted 2026-10-15)");
    expect(take(running, peer)).toContain(fact);
  });

  it("is found under its own heading when another section has the same label", async () => {
    const north = "- Hours: opal lantern at nine (noted 2026-04-05)", south = "- Hours: jade prism at ten (noted 2026-04-06)";
    writeMemoryFile(bot, ["## Gallery", ...visits(160), "## North", north, "## South", south, "## Log", ...visits(70, 300), "- Uses pnpm (noted 2026-10-15)"].join("\n"));
    const index = recall();
    await index.refresh(bot, true);
    expect(memorySystemPrompt(bot)).not.toMatch(/opal lantern|jade prism/);
    expect(take(index)).toContain(north);
    expect(take(index, bot, "jade prism")).toContain(south);
  });

  it("is corrected where it stands, and its old value is found no more", async () => {
    const old = "- Venue: opal lantern north (noted 2026-01-10)";
    const raw = [...visits(160), old, ...visits(90, 300), "- Uses pnpm (noted 2026-10-14)", ""].join("\n");
    writeMemoryFile(bot, raw);
    const index = recall();
    await index.refresh(bot, true);
    expect(take(index)).toContain(old);
    const opened = readMemoryFile(bot);
    saveMemoryFile(bot, appendNotes(raw, [{ line: "Venue: opal lantern south", replaces: old }], NOW), opened.revision);
    expect(memoryFileRaw(bot)).toBe(raw.replace(old, "- Venue: opal lantern south (noted 2026-10-15)"));
    await index.refresh(bot, true);
    expect(`${memorySystemPrompt(bot)}${take(index)}`).not.toContain("opal lantern north");
    expect(`${memorySystemPrompt(bot)}${take(index)}`).toContain("- Venue: opal lantern south (noted 2026-10-15)");
  });

  it("is found when side files fill what recall can read", async () => {
    writeMemoryFile(bot, full);
    note("Uses pnpm");
    writeFileSync(join(workspaceDir(bot), "memory", "art.md"), `${"#".repeat(1023)}\n`.repeat(2048));
    const index = recall();
    await index.refresh(bot, true);
    expect(take(index)).toContain(fact);
  });

  it("never comes back without the label that marks it as a password", async () => {
    writeMemoryFile(bot, [...visits(230), "", "Password:", "mockword! (amber cloak)", "", "- Walnut bench by the window (noted 2026-05-03)", "## Later", ...visits(80, 300), "- Uses pnpm (noted 2026-10-15)"].join("\n"));
    const index = recall();
    await index.refresh(bot, true);
    expect(memorySystemPrompt(bot)).not.toContain("mockword!");
    expect(take(index, bot, "amber cloak")).not.toContain("mockword!");
    expect(take(index, bot, "walnut bench")).toContain("- Walnut bench by the window");
  });
});

// 1.0.350 syncs with the code this version has; before that only the sync differed
describe.each([["1.0.345", syncBotMemory345], ["1.0.350", syncBotMemory]] as const)("next to a PC still on %s", (_version, syncOlder) => {
  const ledgers = () => {
    mkdirSync(drive);
    const mine: MemorySyncLedger = { bots: {} }, theirs: MemorySyncLedger = { bots: {} };
    return {
      here: () => syncBotMemory(drive, "bot-1", ensureWorkspace(bot), mine, { host: "here" }),
      // SAFETY: both versions keep the same ledger file.
      there: () => syncOlder(drive, "bot-1", ensureWorkspace(peer), theirs as never, { host: "there" }),
    };
  };
  const pointer = `- memory/${OVERFLOW_FILE}: Auto Notes saved while this file was full; read it when a fact seems missing (noted 2026-10-14)\n`;
  const row = (line: string) => `- ${line} (noted 2026-10-14)\n`;

  it("reads the notes that PC put in its overflow file and leaves the file to it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const { here, there } = ledgers();
    writeMemoryFile(peer, full + pointer);
    const beside = join(ensureWorkspace(peer), "memory", OVERFLOW_FILE);
    writeFileSync(beside, `# Auto notes overflow\n\n${row("Likes green tea")}`);
    there();
    here();
    expect(memorySystemPrompt(bot)).toContain("- Likes green tea (noted 2026-10-14)");
    note("Uses pnpm");
    here();
    there();
    expect(memoryFileRaw(peer)).toBe(`${full}${pointer}- Uses pnpm (noted 2026-10-15)\n`);
    appendLines(beside, row("Has a cat"));
    there();
    here();
    const prompt = memorySystemPrompt(bot);
    for (const line of ["Uses pnpm (noted 2026-10-15)", "Likes green tea (noted 2026-10-14)", "Has a cat (noted 2026-10-14)"]) expect(prompt).toContain(line);
    expect(readMemoryTopic(bot, OVERFLOW_FILE)).toBe(readFileSync(beside, "utf8"));
    expect(memoryFileRaw(bot)).toBe(memoryFileRaw(peer));
  });

  it("loses no note when that PC is behind and has one of its own", () => {
    const { here, there } = ledgers();
    writeMemoryFile(bot, full);
    here();
    there();
    for (const line of ["Uses pnpm", "Likes green tea"]) note(line);
    // it has not seen those two yet
    appendLines(main(peer), row("Has a cat"));
    here();
    there();
    here();
    there();
    for (const id of [bot, peer]) {
      const all = everything(id);
      for (const line of [...full.trimEnd().split("\n"), "- Uses pnpm (noted 2026-10-15)", "- Likes green tea (noted 2026-10-15)", "- Has a cat (noted 2026-10-14)"]) expect(all.split("\n")).toContain(line);
    }
    expect(memoryFileRaw(peer)).toBe(memoryFileRaw(bot));
  });

  it("keeps every note when that PC loses its memory folder", () => {
    const { here, there } = ledgers();
    writeMemoryFile(bot, full);
    note("Uses pnpm");
    writeFileSync(join(workspaceDir(bot), "memory", "opening-hours.md"), "# Hours\n");
    here();
    there();
    removeTestData(join(workspaceDir(peer), "memory"));
    ensureWorkspace(peer);
    there();
    here();
    expect(memoryFileRaw(bot)).toBe(`${full}- Uses pnpm (noted 2026-10-15)\n`);
    expect(memoryFileRaw(peer)).toBe(memoryFileRaw(bot));
  });
});
