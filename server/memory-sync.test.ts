import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DREAMED_FILE } from "./dream-archive.ts";
import { ensureMemorySyncDevice, isSyncedFile, markTalked, markTidied, memorySyncDir, pinMemoryJobOwner, syncBotMemory, tidiesHere, type LegacyMemoryLedger, type MemorySyncLedger } from "./memory-sync.ts";
import { isNight, parseResting, renderResting, restingItems, type RestLine } from "./note-rest.ts";
import { listMemoryTopics, MEMORY_SEED, memoryHealth, memorySystemPrompt, readMemoryTopic, workspaceDir } from "./workspace.ts";
import { applyPicks, currentPicks, parseTimeline } from "./picks.ts";
import { syncBotMemory as syncBotMemory345 } from "./testing/memory-sync-1.0.345.ts";

const roots: string[] = [];

// memory/dreamed.md as versions up to 1.0.355 wrote it
const DREAMED_HEAD = "# Dreamed notes\n\nLines Dreaming moved out of MEMORY.md, word for word, oldest first.\n";
const dreamedEntry = (runId: string, moves: Array<{ at: number; text: string }>, now: number) => {
  const date = new Date(now).toISOString().slice(0, 10);
  return [`## ${date} (run ${runId})`, ...moves.flatMap(({ at, text }) => [text, `  - from MEMORY.md:${at + 1} on ${date}: every date it names is past`])].join("\n");
};
const markUndone = (text: string, runId: string, now: number) => text.replace(` (run ${runId})\n`, ` (run ${runId}), undone ${new Date(now).toISOString().slice(0, 10)}\n`);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// PCs with their own Drive replicas; nothing crosses until deliver()
function pcs(count = 2) {
  const root = mkdtempSync(join(tmpdir(), "orbit-memory-sync-"));
  roots.push(root);
  return Array.from({ length: count }, (_, i) => {
    const folder = join(root, `drive-${i}`);
    mkdirSync(folder);
    const ledger: MemorySyncLedger = { bots: {} };
    const legacy: LegacyMemoryLedger = {};
    return { folder, workspace: join(root, `pc-${i}`), ledger, legacy, host: `host-${i}` };
  });
}

type PC = ReturnType<typeof pcs>[number];

const sync = (pc: PC) => syncBotMemory(pc.folder, "bot-1", pc.workspace, pc.ledger, { legacy: pc.legacy, host: pc.host });
const ownSnapshot = (pc: PC) => join(memorySyncDir(pc.folder, "bot-1"), `${pc.ledger.device}.json`);
const capture = (pc: PC) => readFileSync(ownSnapshot(pc), "utf8");

// Drive hands another PC's snapshot to this one, or replays an old one
function receive(from: PC, to: PC, snapshot = capture(from)) {
  mkdirSync(memorySyncDir(to.folder, "bot-1"), { recursive: true });
  writeFileSync(join(memorySyncDir(to.folder, "bot-1"), `${from.ledger.device}.json`), snapshot);
}

function edit(pc: PC, text: string | null, file = "MEMORY.md", at?: number) {
  const path = join(pc.workspace, file);
  if (text === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  if (at) utimesSync(path, at / 1000, at / 1000);
}

const read = (pc: PC, file = "MEMORY.md") => (existsSync(join(pc.workspace, file)) ? readFileSync(join(pc.workspace, file), "utf8") : null);
const nonblankLines = (text: string) => text.split("\n").filter((line) => line.trim());
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// the set-aside copies' text, without the note memory sync puts on top
const parked = (pc: PC) =>
  existsSync(join(pc.workspace, "memory"))
    ? readdirSync(join(pc.workspace, "memory"))
        .filter((name) => name.includes(".conflict-"))
        .map((name) => read(pc, `memory/${name}`)!.replace(/^<!-- memory sync:[^\n]*\n/, ""))
        .sort()
    : [];

// every PC starts from the same notes
function seed(text: string, ...all: PC[]) {
  edit(all[0], text);
  for (const pc of all) sync(pc);
  for (const pc of all.slice(1)) {
    receive(all[0], pc);
    sync(pc);
  }
}

// every PC hands its snapshot to every other until nothing changes
function settle(...all: PC[]) {
  for (let round = 0; round < 4; round++) {
    for (const from of all) for (const to of all) if (from !== to && from.ledger.device) receive(from, to);
    for (const pc of all) sync(pc);
  }
}

describe("memory sync", () => {
  it("leaves two untouched workspaces byte for byte unchanged", () => {
    const all = pcs();
    const originals = {
      "MEMORY.md": "\ufeff# Memory\r\npnpm\r\nwork ready\r\n",
      "memory/MEMORY.conflict-1234abcd.md": "<!-- memory sync: a copy of MEMORY.md set aside when two PCs changed it at once -->\npnpm\n",
      "memory/프로젝트/진행.md": "배포\n\n",
      "memory/Q&A.txt": "no final newline",
      "memory/empty.MD": "",
    };
    for (const pc of all) {
      for (const [file, body] of Object.entries(originals)) edit(pc, body, file);
      sync(pc);
    }
    settle(...all);
    for (const pc of all) {
      const files = readdirSync(pc.workspace, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
      expect(files).toHaveLength(Object.keys(originals).length);
      for (const [file, body] of Object.entries(originals)) expect(readFileSync(join(pc.workspace, file))).toEqual(Buffer.from(body));
    }
  });

  it("applies a losing deletion before dropping the covered copy", () => {
    const [h, w] = pcs();
    seed("pnpm\nincorrect deployment\n", h, w);
    edit(h, "pnpm\n");
    sync(h);
    edit(w, "pnpm\nincorrect deployment\nwork ready\n");
    markTalked(w.ledger, "bot-1", 9_000);
    sync(w);
    receive(h, w);
    sync(w);
    receive(w, h);
    sync(h);
    for (const pc of [h, w]) {
      expect(read(pc)).toBe("pnpm\nwork ready\n");
      expect(parked(pc)).toEqual([]);
    }
  });

  it("carries cuts through a three-PC tie and keeps the other edits for review", () => {
    const [a, b, c] = pcs(3);
    seed("pnpm\nincorrect deployment\n", a, b, c);
    edit(a, "pnpm\nreview this\n");
    edit(b, "pnpm\nincorrect deployment\nwork ready\n");
    edit(c, "pnpm\nincorrect deployment\nthird edit\n");
    markTalked(b.ledger, "bot-1", 9_000);
    markTalked(c.ledger, "bot-1", 1_000);
    for (const pc of [a, b, c]) sync(pc);
    receive(a, c);
    sync(c);
    receive(c, b);
    sync(b);
    settle(a, b, c);
    for (const pc of [a, b, c]) {
      expect(read(pc)).toBe("pnpm\nwork ready\n");
      expect(parked(pc).join("")).toContain("review this");
    }
  });

  it("keeps rewritten lines and CRLF while applying only cuts since the last shared text", () => {
    const [a, b] = pcs();
    seed("old\r\nremove\r\nagain\r\nchange\r\nsame\r\nsame\r\n", a, b);
    edit(a, "remove\r\nagain\r\nchange\r\nsame\r\nsame\r\n");
    sync(a);
    receive(a, b);
    sync(b);
    edit(a, "same\r\n");
    sync(a);
    edit(b, "remove\r\nchanged\r\nsame\r\nsame\r\n");
    sync(b);
    edit(b, "old\r\nremove\r\nagain\r\nchanged\r\nsame\r\nsame\r\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    receive(b, a);
    sync(a);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe("old\r\nagain\r\nchanged\r\nsame\r\n");
  });

  it("keeps a line the last writer put back after clearing all notes, however often the other PC took it out", () => {
    const [a, b] = pcs();
    seed("base\nmint\n", a, b);
    for (const each of ["base\n", "base\nmint\n", "base\n"]) {
      edit(a, each);
      sync(a);
    }
    for (const each of ["", "base\nmint\nnew\n"]) {
      edit(b, each);
      sync(b);
    }
    markTalked(b.ledger, "bot-1", 9_000);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe("base\nmint\nnew\n");
  });

  it.each([true, false])("keeps a changed side file and reports the other PC's deletion (delete ranked first %s)", (first) => {
    const [a, b] = pcs();
    const id = first ? "delete-first" : "edit-first";
    a.workspace = workspaceDir(id);
    const file = "memory/topic.md";
    edit(a, "draft\n", file);
    sync(a);
    receive(a, b);
    sync(b);
    edit(a, null, file);
    edit(b, "ready\n", file);
    markTalked((first ? a : b).ledger, "bot-1", 9_000);
    sync(a);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc, file)).toBe("ready\n");
      expect(parked(pc)).toEqual(["ready\n"]);
    }
    expect(memorySystemPrompt(id)).toContain("the other PC had deleted it");
  });

  it("keeps background jobs on the owner if its ledger is copied to another PC", () => {
    const [owner, mirror] = pcs();
    seed(MEMORY_SEED, owner);
    pinMemoryJobOwner(owner.ledger, "bot-1", "pc-a");
    expect(tidiesHere(owner.ledger, "bot-1", "pc-a")).toBe(true);
    Object.assign(mirror.ledger, structuredClone(owner.ledger));
    sync(mirror);
    expect(tidiesHere(mirror.ledger, "bot-1", "pc-a")).toBe(false);
    expect(tidiesHere(mirror.ledger, "bot-1", "pc-b")).toBe(false);
    expect(tidiesHere(owner.ledger, "bot-1", "pc-a")).toBe(true);
  });

  it("keeps background jobs on a renamed PC but not on a copy on another PC", () => {
    const ledger: MemorySyncLedger = { bots: {} };
    ensureMemorySyncDevice(ledger, "aaaaaaaaaaaa");
    pinMemoryJobOwner(ledger, "bot-1", "pc-a");
    const copy = structuredClone(ledger);
    // saved under the old hostname
    ledger.host = "old-host";
    ensureMemorySyncDevice(ledger, "aaaaaaaaaaaa");
    expect(tidiesHere(ledger, "bot-1", "pc-a", "aaaaaaaaaaaa")).toBe(true);
    copy.host = "other-pc";
    ensureMemorySyncDevice(copy, "bbbbbbbbbbbb");
    expect(tidiesHere(copy, "bot-1", "pc-a", "bbbbbbbbbbbb")).toBe(false);
  });

  it("recovers a timeline parked by an older build without asking the bot to edit it", () => {
    const [a] = pcs();
    const at = new Date(2026, 10, 17, 10).getTime();
    const file = "memory/decisions.md";
    edit(a, applyPicks("", [{ kind: "pick", at, key: "forum", picked: "A - plain list", said: "a" }])!.text, file);
    edit(a, applyPicks("", [{ kind: "pick", at: at + 60_000, key: "forum", picked: "C - Reddit cards", said: "c" }])!.text, "memory/decisions.conflict-e059d14f.md");
    sync(a);
    expect(currentPicks(read(a, file))[0]?.picked).toBe("C - Reddit cards");
    const merged = read(a, file);
    sync(a);
    expect(read(a, file)).toBe(merged);
  });
  it("merges concurrent timelines by key and pick time and converges", () => {
    const [a, b] = pcs();
    const file = "memory/decisions.md";
    const at = new Date(2026, 10, 17, 10).getTime();
    const initial = applyPicks("", [{ kind: "pick", at, key: "forum", picked: "A - plain list", said: "a" }])!.text;
    edit(a, initial, file);
    sync(a); receive(a, b); sync(b);
    edit(a, applyPicks(initial, [{ kind: "pick", at: at + 120_000, key: "forum", picked: "C - Reddit cards", said: "actually c" }])!.text, file);
    edit(b, applyPicks(initial, [
      { kind: "pick", at: at + 60_000, key: "forum", picked: "B - tiles", said: "b" },
      { kind: "pick", at: at + 60_000, key: "theme", picked: "Dark", said: "dark" },
    ])!.text, file);
    sync(a); sync(b); receive(a, b); receive(b, a); sync(a); sync(b);
    expect(currentPicks(read(a, file)).map(({ picked }) => picked).sort()).toEqual(["C - Reddit cards", "Dark"]);
    expect(parseTimeline(read(a, file)!).entries.some(({ picked, replacedBy }) => picked === "B - tiles" && replacedBy)).toBe(true);
    expect(parked(a)).toEqual([]);
    receive(a, b); sync(b); receive(b, a); sync(a);
    expect(read(a, file)).toBe(read(b, file));
    expect(sync(a)[file]).toBe("current");
  });
  it("reads split roots and keeps the local snapshot in its existing folder", () => {
    const [a, b] = pcs();
    edit(a, "from a");
    sync(a);
    renameSync(join(a.folder, "memory-v2"), join(a.folder, "memory-v2 (1)"));
    edit(a, "a later");
    sync(a);
    const path = join(a.folder, "memory-v2 (1)", "bot-1", `${a.ledger.device}.json`);
    expect(JSON.parse(readFileSync(path, "utf8")).files["MEMORY.md"].text).toBe("a later");
    expect(existsSync(ownSnapshot(a))).toBe(false);
    const target = join(b.folder, "memory-v2 (2)", "bot-1");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, `${a.ledger.device}.json`), readFileSync(path));
    sync(b);
    expect(read(b)).toBe("a later");
  });

  it("pushes local changes and pulls them on the other PC", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n- prefers pnpm\n");
    edit(a, "deploy notes\n", "memory/deploy.md");
    expect(sync(a)).toEqual({ "MEMORY.md": "pushed", "memory/deploy.md": "pushed" });
    edit(b, MEMORY_SEED);
    sync(b);
    receive(a, b);
    expect(sync(b)).toEqual({ "MEMORY.md": "pulled", "memory/deploy.md": "pulled" });
    expect(read(b)).toBe("# Memory\n- prefers pnpm\n");
    expect(read(b, "memory/deploy.md")).toBe("deploy notes\n");
    expect(sync(b)).toEqual({ "MEMORY.md": "current", "memory/deploy.md": "current" });
  });

  it("follows a delete made on the other PC", () => {
    const [a, b] = pcs();
    edit(a, "stale\n", "memory/old.md");
    sync(a);
    sync(b);
    receive(a, b);
    expect(sync(b)["memory/old.md"]).toBe("pulled");
    edit(a, null, "memory/old.md");
    expect(sync(a)["memory/old.md"]).toBe("pushed");
    receive(a, b);
    expect(sync(b)["memory/old.md"]).toBe("pulled");
    expect(read(b, "memory/old.md")).toBeNull();
  });

  it("keeps edits to different files from both PCs", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "base\nfrom a\n");
    sync(a);
    edit(b, "work notes\n", "memory/work.md");
    sync(b);
    receive(a, b);
    receive(b, a);
    sync(a);
    sync(b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe("base\nfrom a\n");
      expect(read(pc, "memory/work.md")).toBe("work notes\n");
      expect(parked(pc)).toEqual([]);
    }
  });

  it.each([[19, 19], [19, 20]])("has each night once in the archive when both PCs undid one, or one did, while the other added a night (days %i and %i)", (dayA, dayB) => {
    const [a, b] = pcs();
    const day = (date: number) => new Date(2026, 10, date, 12).getTime();
    const entry = (runId: string, text: string) => `\n${dreamedEntry(runId, [{ at: 3, text }], day(18))}\n`;
    const archive = `${DREAMED_HEAD}${entry("one", "- Lives in Busan")}${entry("two", "- Likes green tea")}`;
    edit(a, archive, DREAMED_FILE);
    settle(a, b);
    edit(a, markUndone(archive, "one", day(dayA)) + entry("three", "- Dentist at 3pm"), DREAMED_FILE);
    edit(b, markUndone(markUndone(archive, "one", day(dayB)), "two", day(dayB)), DREAMED_FILE);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc, DREAMED_FILE)!.split("\n").filter((line) => line.startsWith("## ")).sort()).toEqual([
        `## 2026-11-18 (run one), undone 2026-11-${dayA}`, "## 2026-11-18 (run three)", `## 2026-11-18 (run two), undone 2026-11-${dayB}`,
      ]);
      expect(parked(pc)).toEqual([]);
      expect(readdirSync(join(pc.workspace, "memory"))).toEqual(["dreamed.md"]);
    }
  });

  it.each(["its own run", "an undo", "a hand edit"])("keeps a line one PC dreamed into the archive when the other PC's copy has %s", (variant) => {
    const [a, b] = pcs();
    const at = new Date(2026, 10, 19, 12).getTime();
    const before = "# Memory\n\n- Keeps tea in the blue tin\n- Dentist on 11-02 at 3pm\n";
    const after = "# Memory\n\n- Keeps tea in the blue tin\n";
    const archive = `${DREAMED_HEAD}\n${dreamedEntry("old", [{ at: 3, text: "- Lives in Busan" }], at)}\n`;
    edit(a, before);
    edit(a, archive, DREAMED_FILE);
    settle(a, b);
    edit(a, after);
    markTidied(a.ledger, "bot-1", before, after);
    edit(a, `${archive}\n${dreamedEntry("night", [{ at: 3, text: "- Dentist on 11-02 at 3pm" }], at)}\n`, DREAMED_FILE);
    sync(a);
    const theirs = variant === "its own run"
      ? `${archive}\n${dreamedEntry("other", [{ at: 2, text: "- Likes green tea" }], at)}\n`
      : variant === "an undo" ? markUndone(archive, "old", at) : archive.replace("- Lives in Busan", "- Lives in Busan, Haeundae");
    edit(b, theirs, DREAMED_FILE);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe(after);
      const kept = read(pc, DREAMED_FILE)!;
      expect(kept).toContain("- Dentist on 11-02 at 3pm\n");
      for (const line of nonblankLines(theirs)) expect(kept).toContain(line);
    }
    expect(read(a, DREAMED_FILE)).toBe(read(b, DREAMED_FILE));
  });

  it("keeps the old words of notes two PCs each replaced", () => {
    const [a, b] = pcs();
    const head = "# Replaced notes\n\n- Likes tea (noted 2026-10-01, replaced 2026-11-01 by: Likes coffee)\n";
    const rows = ["- Lives in Seoul (noted 2026-10-02, replaced 2026-12-01 by: Lives in Busan)", "- Uses npm (noted 2026-10-03, replaced 2026-12-01 by: Uses pnpm)"];
    edit(a, "# Memory\n");
    edit(a, head, "memory/replaced-notes-history.md");
    settle(a, b);
    edit(a, `${head}${rows[0]}\n`, "memory/replaced-notes-history.md");
    edit(b, `${head}${rows[1]}\n`, "memory/replaced-notes-history.md");
    sync(a);
    settle(a, b);
    for (const pc of [a, b]) {
      for (const row of [...rows, "- Likes tea (noted 2026-10-01"]) expect(read(pc, "memory/replaced-notes-history.md")).toContain(row);
    }
    expect([...parked(a), ...parked(b)]).toEqual([]);
  });

  it("keeps replaced history out of older builds so an older PC neither loses a line nor sees an orphan", () => {
    const [a, b, old] = pcs(3);
    a.ledger.device = "aaaaaaaaaaaa";
    a.ledger.host = a.host;
    b.ledger.device = "cccccccccccc";
    b.ledger.host = b.host;
    old.ledger.device = "bbbbbbbbbbbb";
    old.ledger.host = old.host;
    const head = "# Replaced notes\n\n- Likes tea (noted 2026-10-01, replaced 2026-11-01 by: Likes coffee)\n";
    const rows = ["- Lives in Seoul (noted 2026-10-02, replaced 2026-12-01 by: Lives in Busan)", "- Uses npm (noted 2026-10-03, replaced 2026-12-01 by: Uses pnpm)"];
    const syncOld = () => syncBotMemory345(old.folder, "bot-1", old.workspace, old.ledger, { legacy: old.legacy, host: old.host });
    edit(a, "# Memory\n");
    edit(a, head, "memory/replaced-notes-history.md");
    sync(a);
    expect(JSON.parse(capture(a)).files["memory/replaced-notes-history.md"]).toBeUndefined();
    receive(a, b);
    sync(b);
    receive(a, old);
    syncOld();
    expect(read(old, "memory/replaced-notes-history.md")).toBeNull();
    // Both new PCs add a history row offline, and the older PC syncs seeing both first.
    edit(a, `${head}${rows[0]}\n`, "memory/replaced-notes-history.md");
    edit(b, `${head}${rows[1]}\n`, "memory/replaced-notes-history.md");
    markTalked(a.ledger, "bot-1", 100);
    markTalked(b.ledger, "bot-1", 500);
    sync(a);
    sync(b);
    receive(a, old);
    receive(b, old);
    syncOld();
    for (let round = 0; round < 3; round++) {
      for (const [from, to] of [[old, a], [old, b], [a, b], [b, a], [a, old], [b, old]] as const) receive(from, to);
      sync(a);
      sync(b);
      syncOld();
    }
    expect(read(old, "memory/replaced-notes-history.md")).toBeNull();
    expect([...parked(a), ...parked(b), ...parked(old)]).toEqual([]);
    for (const pc of [a, b]) for (const row of [...rows, "- Likes tea (noted 2026-10-01"]) expect(read(pc, "memory/replaced-notes-history.md")).toContain(row);
    // Once the older PC upgrades, it pulls the merged history.
    sync(old);
    expect(read(old, "memory/replaced-notes-history.md")).toBe(read(a, "memory/replaced-notes-history.md"));
  });

  it.each([["deletes", null], ["empties", ""]] as const)("keeps a line one PC dreamed when the PC the user last messaged %s its older archive", (_, gone) => {
    const [a, b] = pcs();
    const at = new Date(2026, 10, 19, 12).getTime();
    const archive = `${DREAMED_HEAD}\n${dreamedEntry("old", [{ at: 3, text: "- Lives in Busan" }], at)}\n`;
    edit(a, "# Memory\n\n- Keeps tea in the blue tin\n");
    edit(a, archive, DREAMED_FILE);
    settle(a, b);
    edit(a, `${archive}\n${dreamedEntry("night", [{ at: 3, text: "- Opaline kestrel parcels go to Alverton" }], at)}\n`, DREAMED_FILE);
    markTalked(a.ledger, "bot-1", 5_000);
    sync(a);
    edit(b, gone, DREAMED_FILE);
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc, DREAMED_FILE)).toContain("- Opaline kestrel parcels go to Alverton\n");
      expect(parked(pc)).toEqual([]);
    }
    expect(read(a, DREAMED_FILE)).toBe(read(b, DREAMED_FILE));
  });

  it("keeps the copy from the PC the user last messaged and sets the other aside on both PCs", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "from a\n");
    markTalked(a.ledger, "bot-1", 5_000);
    sync(a);
    edit(b, "from b\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    receive(a, b);
    receive(b, a);
    expect(sync(a)["MEMORY.md"]).toBe("conflict");
    expect(sync(b)["MEMORY.md"]).toBe("conflict");
    for (const pc of [a, b]) {
      expect(read(pc)).toBe("from b\n");
      expect(parked(pc)).toEqual(["from a\n"]);
    }
    for (let round = 0; round < 2; round++) {
      receive(a, b);
      receive(b, a);
      expect(sync(a)["MEMORY.md"]).toBe("current");
      expect(sync(b)["MEMORY.md"]).toBe("current");
    }
    expect(parked(a)).toEqual(["from a\n"]);
    expect(parked(b)).toEqual(["from a\n"]);
  });

  it("dates the set-aside copy so the bot can tell how old it is", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "from a\n", "MEMORY.md", Date.UTC(2026, 9, 2, 9, 21));
    sync(a);
    edit(b, "from b\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    receive(a, b);
    sync(b);
    const name = readdirSync(join(b.workspace, "memory")).find((file) => file.includes(".conflict-"))!;
    expect(name).toMatch(/^MEMORY\.conflict-[0-9a-f]{8}\.md$/);
    expect(read(b, `memory/${name}`)!.split("\n")[0]).toContain("last edited 2026-10-02 09:21 UTC");
  });

  it("breaks a tie by the later edit when the user messaged neither PC", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "from a\n", "MEMORY.md", 3_000_000_000);
    sync(a);
    edit(b, "from b\n", "MEMORY.md", 2_000_000_000);
    sync(b);
    receive(a, b);
    receive(b, a);
    sync(a);
    sync(b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe("from a\n");
      expect(parked(pc)).toEqual(["from b\n"]);
    }
  });

  it("keeps the other PC's text when a delete wins a tie", () => {
    const [a, b] = pcs();
    seed("deploy Fridays\n", a, b);
    edit(a, null);
    markTalked(a.ledger, "bot-1", 9_000);
    sync(a);
    edit(b, "deploy Fridays\nwork ready\n");
    sync(b);
    receive(a, b);
    expect(sync(b)["MEMORY.md"]).toBe("conflict");
    expect(read(b)).toBeNull();
    expect(parked(b)).toEqual(["deploy Fridays\nwork ready\n"]);
  });

  it("ignores a replayed older copy after a correction", () => {
    const [h, w] = pcs();
    seed("pnpm\n", h, w);
    edit(w, "pnpm\nincorrect deployment\n");
    sync(w);
    const stale = capture(w);
    receive(w, h);
    expect(sync(h)["MEMORY.md"]).toBe("pulled");
    edit(h, "pnpm\n");
    expect(sync(h)["MEMORY.md"]).toBe("pushed");
    receive(w, h, stale);
    expect(sync(h)["MEMORY.md"]).toBe("current");
    expect(read(h)).toBe("pnpm\n");
    expect(parked(h)).toEqual([]);
  });

  it("sets aside an edit to a copy this PC undid, however many edits ago", () => {
    for (const depth of [1, 8, 20]) {
      const [h, w] = pcs();
      seed("pnpm\n", h, w);
      edit(w, "pnpm\nincorrect deployment\n");
      sync(w);
      receive(w, h);
      sync(h);
      for (let i = 1; i < depth; i++) {
        edit(h, `intermediate ${i}\n`);
        sync(h);
      }
      edit(h, "pnpm\n");
      markTalked(h.ledger, "bot-1", 9_000);
      sync(h);
      edit(w, "pnpm\nincorrect deployment\nwork ready\n");
      sync(w);
      receive(w, h);
      expect(sync(h)["MEMORY.md"], `depth ${depth}`).toBe("conflict");
      expect(read(h), `depth ${depth}`).toBe("pnpm\n");
      expect(parked(h), `depth ${depth}`).toEqual(["pnpm\nincorrect deployment\nwork ready\n"]);
    }
  });

  it("ignores snapshots it cannot read or trust", () => {
    const [h, w] = pcs();
    seed("pnpm\n", h, w);
    const device = w.ledger.device!;
    // a snapshot claiming a newer "stale" copy, with `vv` spliced in as raw JSON
    const stale = (vv: string, { file = "MEMORY.md", version = 1, owner = device } = {}) =>
      `{"format":"orbit.memory-sync","version":${version},"device":"${owner}","talkedAt":0,"files":{${JSON.stringify(file)}:{"vv":${vv},"at":1,"text":"stale\\n"}}}`;
    const home = h.ledger.device!;
    // each would win if trusted: it claims every edit home made and more
    const newer = `{"${home}":5,"${device}":99}`;
    const bad = [
      "{ half a file",
      stale(newer, { owner: "ffffffffffff" }),
      stale(newer, { version: 2 }),
      stale(`{"${home}":5,"${device}":-1}`),
      stale(`{"${home}":5,"${device}":1.5}`),
      stale(`{"${home}":5,"${device}":9007199254740992}`),
      stale(`{"${home}":5,"not-a-device":99}`),
      stale("[99]"),
      stale(`"99"`),
      stale("null"),
      stale(newer, { file: "../escape.md" }),
      stale(newer, { file: "memory/../../escape.md" }),
    ];
    for (const snapshot of bad) {
      receive(w, h, snapshot);
      expect(sync(h)["MEMORY.md"], snapshot).toBe("current");
      expect(read(h)).toBe("pnpm\n");
    }
    expect(existsSync(join(h.workspace, "..", "escape.md"))).toBe(false);
    expect(parked(h)).toEqual([]);
    receive(w, h, stale(newer));
    expect(sync(h)["MEMORY.md"]).toBe("pulled");
    expect(read(h)).toBe("stale\n");
  });

  it("gives a ledger copied from another PC its own identity", () => {
    const [h, w] = pcs();
    edit(h, "pnpm\n");
    sync(h);
    w.ledger = structuredClone(h.ledger);
    edit(w, "pnpm\n");
    edit(h, "home correction\n");
    markTalked(h.ledger, "bot-1", 9_000);
    sync(h);
    edit(w, "work divergent\n");
    sync(w);
    edit(w, "work divergent plus\n");
    sync(w);
    expect(w.ledger.device).not.toBe(h.ledger.device);
    receive(w, h);
    expect(sync(h)["MEMORY.md"]).toBe("conflict");
    expect(read(h)).toBe("home correction\n");
    expect(parked(h)).toEqual(["work divergent plus\n"]);
  });

  it("does not reuse its counts after its ledger is rolled back", () => {
    const [h, w] = pcs();
    seed("v1\n", h, w);
    const backup = structuredClone(h.ledger);
    edit(h, "v2\n");
    sync(h);
    receive(h, w);
    sync(w);
    h.ledger = backup;
    edit(h, "v3 after restore\n");
    sync(h);
    receive(h, w);
    expect(sync(w)["MEMORY.md"]).toBe("pulled");
    expect(read(w)).toBe("v3 after restore\n");
    expect(parked(w)).toEqual([]);
  });

  it("treats the same versions with different text as a tie", () => {
    const [h, w] = pcs();
    seed("pnpm\n", h, w);
    const forged = JSON.parse(capture(h));
    forged.files["MEMORY.md"].text = "forged\n";
    receive(h, w, JSON.stringify(forged));
    expect(sync(w)["MEMORY.md"]).toBe("conflict");
    expect([read(w), ...parked(w)].sort()).toEqual(["forged\n", "pnpm\n"]);
  });

  it("settles on one of two copies a PC made in one moment", () => {
    for (const texts of [["one\n", "two\n"], ["two\n", "one\n"]]) {
      const [w, l] = pcs();
      seed("base\n", w, l);
      edit(w, texts[0]!, "MEMORY.md", 3_000_000_000);
      sync(w);
      receive(w, l);
      sync(l);
      // as a PC that joined it with a third one's copy counts it
      l.ledger.bots["bot-1"]!.files["MEMORY.md"]!.vv[l.ledger.device!] = 7;
      sync(l);
      edit(w, texts[1]!, "MEMORY.md", 3_000_000_000);
      settle(w, l);
      for (const pc of [w, l]) expect([read(pc), parked(pc)]).toEqual([texts[1], [texts[0]]]);
    }
  });

  it("relays hundreds of alternating edits to a PC that was away, without a conflict", () => {
    const [h, w, l] = pcs(3);
    seed("v0\n", h, w, l);
    for (let i = 1; i <= 320; i++) {
      const [from, to] = i % 2 ? [w, h] : [h, w];
      edit(from, `v${i}\n`);
      sync(from);
      receive(from, to);
      expect(sync(to)["MEMORY.md"]).toBe("pulled");
    }
    receive(h, l);
    receive(w, l);
    expect(sync(l)["MEMORY.md"]).toBe("pulled");
    expect(read(l)).toBe("v320\n");
    expect(parked(l)).toEqual([]);
    // ~970 fsync'd writes: 1.6 s on Linux, 17.1 s on a passing Windows CI run, over 30 s on a slow one
  }, 90_000);

  it("pulls a copy two other PCs built on since this one last synced", () => {
    const [a, b, c] = pcs(3);
    seed("v1\n", a, b, c);
    edit(a, "v2\n");
    sync(a);
    receive(a, b);
    sync(b);
    edit(b, "v3\n");
    sync(b);
    receive(b, c);
    sync(c);
    edit(c, "v4\n");
    sync(c);
    receive(c, a);
    expect(sync(a)["MEMORY.md"]).toBe("pulled");
    expect(read(a)).toBe("v4\n");
  });

  it("joins PCs that already hold the same notes without a conflict", () => {
    const [h, w] = pcs();
    edit(h, "same\n");
    edit(w, "same\n");
    sync(h);
    sync(w);
    receive(h, w);
    receive(w, h);
    expect(sync(h)["MEMORY.md"]).toBe("current");
    expect(sync(w)["MEMORY.md"]).toBe("current");
    edit(w, "same\nmore\n");
    sync(w);
    receive(w, h);
    expect(sync(h)["MEMORY.md"]).toBe("pulled");
    expect(parked(h)).toEqual([]);
  });

  it("lets a copy the older build pulled give way on first sync, and sets aside the older of two it pushed", () => {
    const [h, w] = pcs();
    edit(h, "home notes\n");
    edit(h, "home deploy\n", "memory/deploy.md", Date.UTC(2026, 9, 1));
    h.legacy = {
      "bot-1/MEMORY.md": sha("home notes\n"),
      "~bot-1/MEMORY.md": sha("older\n"),
      "bot-1/memory/deploy.md": sha("home deploy\n"),
    };
    edit(w, "older\n");
    edit(w, "work deploy\n", "memory/deploy.md", Date.UTC(2026, 9, 3));
    w.legacy = {
      "bot-1/MEMORY.md": sha("older\n"),
      "~bot-1/MEMORY.md": sha("older\n"),
      "bot-1/memory/deploy.md": sha("work deploy\n"),
      "~bot-1/memory/deploy.md": sha("home deploy\n"),
    };
    markTalked(h.ledger, "bot-1", 9_000);
    sync(h);
    sync(w);
    receive(h, w);
    receive(w, h);
    expect(sync(w)).toMatchObject({ "MEMORY.md": "pulled", "memory/deploy.md": "conflict" });
    expect(sync(h)).toMatchObject({ "MEMORY.md": "current", "memory/deploy.md": "conflict" });
    for (const pc of [h, w]) {
      expect(read(pc)).toBe("home notes\n");
      expect(read(pc, "memory/deploy.md")).toBe("work deploy\n");
      expect(parked(pc)).toEqual(["home deploy\n"]);
    }
  });

  it("lets a copy the older build last pushed lose a tie to a later edit, even on the PC the user just messaged", () => {
    const [h, l] = pcs();
    edit(h, "newer\n", "MEMORY.md", Date.UTC(2026, 9, 4));
    markTalked(h.ledger, "bot-1", 5_000);
    sync(h);
    edit(l, "oct 2\n", "MEMORY.md", Date.UTC(2026, 9, 2));
    l.legacy = { "bot-1/MEMORY.md": sha("oct 2\n"), "~bot-1/MEMORY.md": sha("older\n") };
    sync(l);
    markTalked(l.ledger, "bot-1", 9_000);
    receive(h, l);
    expect(sync(l)["MEMORY.md"]).toBe("conflict");
    expect(read(l)).toBe("newer\n");
    expect(parked(l)).toEqual(["oct 2\n"]);
    receive(l, h);
    sync(h);
    expect(read(h)).toBe("newer\n");
  });

  it("keeps a file the older build deleted from coming back from a PC that still has it", () => {
    const [h, l] = pcs();
    edit(h, "notes\n");
    h.legacy = { "bot-1/MEMORY.md": sha("notes\n"), "~bot-1/MEMORY.md": sha("notes\n") };
    const sidecar = join(h.folder, "memory", "bot-1", ".ancestry", "memory", "client.md.json");
    mkdirSync(join(sidecar, ".."), { recursive: true });
    writeFileSync(sidecar, '{"hash":null}\n');
    sync(h);
    edit(l, "notes\n");
    edit(l, "client: acme\n", "memory/client.md");
    l.legacy = {
      "bot-1/MEMORY.md": sha("notes\n"),
      "~bot-1/MEMORY.md": sha("notes\n"),
      "bot-1/memory/client.md": sha("client: acme\n"),
      "~bot-1/memory/client.md": sha("client: acme\n"),
    };
    sync(l);
    receive(h, l);
    receive(l, h);
    sync(l);
    sync(h);
    for (const pc of [h, l]) expect(read(pc, "memory/client.md")).toBeNull();
    expect(parked(l)).toEqual([]);
  });

  it("keeps a delete made on the older build during the update gap", () => {
    const [h, w] = pcs();
    edit(h, "notes\n");
    edit(h, "old topic\n", "memory/old.md", Date.UTC(2026, 9, 1));
    h.legacy = {
      "bot-1/MEMORY.md": sha("notes\n"),
      "~bot-1/MEMORY.md": sha("notes\n"),
      "bot-1/memory/old.md": sha("old topic\n"),
      "~bot-1/memory/old.md": sha("older topic\n"),
    };
    sync(h);
    edit(w, "notes\n");
    w.legacy = { "bot-1/MEMORY.md": sha("notes\n"), "~bot-1/MEMORY.md": sha("notes\n") };
    const sidecar = join(w.folder, "memory", "bot-1", ".ancestry", "memory", "old.md.json");
    mkdirSync(join(sidecar, ".."), { recursive: true });
    writeFileSync(sidecar, '{"hash":null}\n');
    sync(w);
    receive(h, w);
    sync(w);
    receive(w, h);
    sync(h);
    for (const pc of [h, w]) {
      expect(read(pc, "memory/old.md")).toBeNull();
      expect(parked(pc)).toEqual(["old topic\n"]);
    }
  });

  it("drops a set-aside copy once its file holds every line of it, on both PCs", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "from a\n");
    sync(a);
    edit(b, "from b\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    receive(a, b);
    sync(b);
    receive(b, a);
    sync(a);
    expect(parked(a)).toEqual(["from a\n"]);
    edit(b, "from b\nmore\n");
    sync(b);
    expect(parked(b)).toEqual(["from a\n"]);
    edit(b, "from b\nmore\nfrom a\n");
    sync(b);
    expect(parked(b)).toEqual([]);
    receive(b, a);
    sync(a);
    expect(read(a)).toBe("from b\nmore\nfrom a\n");
    expect(parked(a)).toEqual([]);
  });

  it("keeps a copy it sets aside again after the one of the same name was cleared", () => {
    const [a, b] = pcs();
    const noon = Date.UTC(2026, 0, 5, 12);
    let seconds = 0;
    const save = (pc: PC, text: string) => {
      edit(pc, text, "MEMORY.md", noon + 1_000 * ++seconds);
      sync(pc);
    };
    const send = (from: PC, to: PC) => {
      receive(from, to);
      sync(to);
    };
    seed("tea\n", a, b);
    save(a, "tea\nbasil\n");
    save(a, "tea\n");
    save(b, "tea\nbasil\n");
    send(b, a);
    send(a, b);
    save(a, "tea\nbasil\n");
    save(b, "tea\napron\n");
    send(a, b);
    settle(a, b);
    for (const pc of [a, b]) expect([read(pc), ...parked(pc)].join("")).toContain("basil\n");
    expect(capture(a)).toBe((settle(a, b), capture(a)));
  });

  it("drops a set-aside copy right away when it adds nothing to the copy kept", () => {
    const [h, w] = pcs();
    seed("pnpm\n", h, w);
    edit(h, "pnpm\ndeploy Fridays\n");
    sync(h);
    edit(w, "pnpm\ndeploy Fridays\nwork ready\n");
    markTalked(w.ledger, "bot-1", 9_000);
    sync(w);
    receive(h, w);
    expect(sync(w)["MEMORY.md"]).toBe("conflict");
    expect(read(w)).toBe("pnpm\ndeploy Fridays\nwork ready\n");
    expect(parked(w)).toEqual([]);
  });

  it("re-seeds Drive from local files when the folder is gone", () => {
    const [a] = pcs(1);
    edit(a, "notes\n");
    sync(a);
    rmSync(memorySyncDir(a.folder, "bot-1"), { recursive: true });
    sync(a);
    expect(read(a)).toBe("notes\n");
    expect(JSON.parse(capture(a)).files["MEMORY.md"].text).toBe("notes\n");
  });

  it("pulls into a missing workspace instead of deleting the notes everywhere", () => {
    const [a, b] = pcs();
    seed("notes\n", a, b);
    rmSync(b.workspace, { recursive: true });
    expect(sync(b)["MEMORY.md"]).toBe("pulled");
    expect(read(b)).toBe("notes\n");
    receive(b, a);
    expect(sync(a)["MEMORY.md"]).toBe("current");
    expect(read(a)).toBe("notes\n");
  });

  it("restores a missing workspace from this PC's own newest snapshot", () => {
    const [h, w] = pcs();
    seed("notes\n", h, w);
    edit(h, "notes\nnew home note\n");
    edit(h, "home only\n", "memory/home.md");
    sync(h);
    rmSync(h.workspace, { recursive: true });
    receive(w, h);
    sync(h);
    expect(read(h)).toBe("notes\nnew home note\n");
    expect(read(h, "memory/home.md")).toBe("home only\n");
    expect(parked(h)).toEqual([]);
    const published = JSON.parse(capture(h)).files;
    expect(published["MEMORY.md"].text).toBe("notes\nnew home note\n");
    expect(published["memory/home.md"].text).toBe("home only\n");
  });

  it("repairs its own snapshot when Drive puts back an older or broken copy", () => {
    const [h] = pcs(1);
    edit(h, "v1\n");
    sync(h);
    const old = capture(h);
    edit(h, "v2\n");
    sync(h);
    for (const bad of [old, "{ half a file"]) {
      writeFileSync(ownSnapshot(h), bad);
      expect(sync(h)["MEMORY.md"]).toBe("current");
      expect(JSON.parse(capture(h)).files["MEMORY.md"].text).toBe("v2\n");
    }
  });

  it("keeps the last-messaged PC's copy when a third PC relays the tie", () => {
    const [h, w, l] = pcs(3);
    seed("base\n", h, w, l);
    edit(h, "from home\n");
    markTalked(h.ledger, "bot-1", 9_000);
    sync(h);
    edit(w, "from work\n");
    markTalked(w.ledger, "bot-1", 1_000);
    sync(w);
    receive(h, l);
    expect(sync(l)["MEMORY.md"]).toBe("pulled");
    receive(w, l);
    expect(sync(l)["MEMORY.md"]).toBe("conflict");
    receive(l, w);
    sync(w);
    receive(l, h);
    sync(h);
    for (const pc of [h, w, l]) {
      expect(read(pc)).toBe("from home\n");
      expect(parked(pc)).toEqual(["from work\n"]);
    }
  });

  it("keeps a set-aside copy whose lines sit in a different order in its file", () => {
    const [a, b] = pcs();
    seed("base\n", a, b);
    edit(a, "## Ana\n- owns deploys\n## Bo\n- owns docs\n");
    sync(a);
    edit(b, "## Ana\n- owns docs\n## Bo\n- owns deploys\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    receive(a, b);
    expect(sync(b)["MEMORY.md"]).toBe("conflict");
    expect(read(b)).toBe("## Ana\n- owns docs\n## Bo\n- owns deploys\n");
    expect(parked(b)).toEqual(["## Ana\n- owns deploys\n## Bo\n- owns docs\n"]);
  });

  it("joins a new PC's first notes into the full notes, whichever PC sees the other first", () => {
    const full = `# Memory\n\n${Array.from({ length: 30 }, (_, n) => `- fact ${n + 1} the user told this bot`).join("\n")}\n`;
    for (const order of ["first pass", "b sees a", "a sees b", "both at once"]) {
      const [a, b] = pcs();
      edit(a, full);
      markTalked(a.ledger, "bot-1", 5_000);
      sync(a);
      edit(b, "# Memory\n\n- Likes tea\n");
      markTalked(b.ledger, "bot-1", 9_000);
      if (order !== "first pass") sync(b);
      if (order === "first pass" || order === "b sees a") {
        receive(a, b);
        sync(b);
      } else if (order === "a sees b") {
        receive(b, a);
        sync(a);
      } else {
        receive(a, b);
        receive(b, a);
        sync(a);
        sync(b);
      }
      for (let round = 0; round < 2; round++) {
        receive(a, b);
        receive(b, a);
        sync(a);
        sync(b);
      }
      for (const pc of [a, b]) {
        expect(read(pc), order).toBe(`${full}- Likes tea\n`);
        expect(parked(pc), order).toEqual([]);
      }
    }
  });

  it("uses one topic rule for sync, the Memory list, reading and health", () => {
    const [a, b] = pcs();
    const id = "wide-topics";
    b.workspace = workspaceDir(id);
    const names = ["Q&A.md", "notes (old).md", "john's prefs.md", "README.MD", "todo.txt", "가/나/다/라/마/바/사/아/일정, +#!.TxT", ".draft.md", "📌.md", `${"n".repeat(225)}.md`];
    for (const name of names) edit(a, name, `memory/${name}`);
    sync(a);
    receive(a, b);
    sync(b);
    expect(listMemoryTopics(id).map((topic) => topic.name).sort()).toEqual([...names].sort());
    expect(memoryHealth(id).orphans.sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(isSyncedFile(`memory/${name}`)).toBe(true);
      expect(readMemoryTopic(id, name)).toBe(name);
    }
    edit(b, names.map((name) => `Read memory/${name} before work`).join("\n"));
    expect(memoryHealth(id)).toMatchObject({ orphans: [], untriggered: [] });
  });

  it("keeps topic discovery and extension checks in one place", () => {
    for (const [module, start, end] of [
      ["memory-sync", "function memoryFiles(", "function readRaw("],
      ["workspace", "function listMemoryTopics(", "export const MEMORY_LINE_MAX_BYTES"],
      ["workspace", "function memoryHealth(", "function readMemoryTopic("],
      ["memory-lookup", "function sideFiles(", "function withinBudget("],
    ]) {
      const source = readFileSync(new URL(`./${module}.ts`, import.meta.url), "utf8");
      const body = source.slice(source.indexOf(start), source.indexOf(end));
      expect(body, start).toContain("memoryTopicNames(");
      expect(body, start).not.toMatch(/readdir|TOPIC_NAME|TOPIC_FOLDER|\.(?:md|txt)\b|\.endsWith\(/i);
    }
  });

  it("rejects unsafe components at every depth", () => {
    for (const name of ["CON.md", "com1.old.txt", "lpt².md", "aux /x.md", "NUL/x.md", "a./x.md", "b /c.md", "a//b.md", "a/../b.md", "a/./b.md", "a/b/c/d/e/f/g/h/i/x.md", "a.dat", ...[...':*?"<>|\\\u0000\u001f\u007f'].map((c) => `a${c}b.md`)]) {
      expect(isSyncedFile(`memory/${name}`), name).toBe(false);
    }
  });

  it("does not follow linked files or folders when publishing, reading or pulling", () => {
    const [a, b] = pcs();
    const id = "linked-topics";
    a.workspace = workspaceDir(id);
    const dir = join(a.workspace, "memory");
    mkdirSync(dir, { recursive: true });
    const target = join(a.folder, "private.md");
    writeFileSync(target, "private");
    linkSync(target, join(dir, "linked.md"));
    symlinkSync(a.folder, join(dir, "outside"), "junction");
    try {
      sync(a);
      expect(capture(a)).not.toContain("private");
      expect(listMemoryTopics(id)).toEqual([]);
      expect(readMemoryTopic(id, "outside/private.md")).toBeNull();
      edit(b, "incoming", "memory/outside/incoming.md");
      sync(b);
      receive(b, a);
      sync(a);
      expect(existsSync(join(a.folder, "incoming.md"))).toBe(false);
    } finally {
      unlinkSync(join(dir, "outside"));
    }
  });

  describe("after a stop inside a swap", () => {
    const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const NOTES = "- Uses pnpm\n";
    const left = (pc: PC) => readdirSync(pc.workspace, { recursive: true }).map(String).filter((name) => /\.(?:held|tmp)$/.test(name));

    it.each([
      ["a night of 1.0.352", "MEMORY.md", [`${ID}.held`]],
      ["an editor", "MEMORY.md", [`${process.pid}.${ID}.tmp`]],
      ["an editor just before its rename", "MEMORY.md", [`${process.pid}.${ID}.tmp`, `${process.pid}.${ID}.held`]],
      ["the overflow file", "memory/auto-notes-overflow.md", [`${process.pid}.${ID}.held`]],
    ])("syncs a file %s left with more than one name", (_, file, names) => {
      const [a, b] = pcs();
      edit(a, NOTES, file);
      settle(a, b);
      for (const name of names) linkSync(join(b.workspace, file), join(b.workspace, `${file}.${name}`));
      edit(a, `${NOTES}- Lives in Lisbon\n`, file);
      settle(a, b);
      expect(read(b, file)).toBe(`${NOTES}- Lives in Lisbon\n`);
      expect([left(b), parked(b)]).toEqual([[], []]);
    });

    it("sets aside words only the leftover holds, and not a line the archive has", () => {
      const [a] = pcs(1);
      edit(a, NOTES);
      edit(a, `${DREAMED_HEAD}\n- Likes tea\n`, DREAMED_FILE);
      edit(a, `${NOTES}- Likes tea\n`, `MEMORY.md.${ID}.held`);
      sync(a);
      expect([left(a), parked(a)]).toEqual([[], []]);
      edit(a, `${NOTES}- Phone is 555-0100\n`, `MEMORY.md.${ID}.held`);
      sync(a);
      expect([left(a), parked(a), read(a)]).toEqual([[], [`${NOTES}- Phone is 555-0100\n`], NOTES]);
    });

    it("leaves a swap another running process makes, and a link that is none of ours", () => {
      const [a] = pcs(1);
      edit(a, NOTES);
      for (const name of [`${process.ppid}.${ID}.held`, "backup"]) {
        const link = join(a.workspace, `MEMORY.md.${name}`);
        linkSync(join(a.workspace, "MEMORY.md"), link);
        expect(sync(a)["MEMORY.md"]).toBe("skipped");
        expect(existsSync(link)).toBe(true);
        unlinkSync(link);
      }
    });
  });

  it("keeps new names outside both file lists read by older PCs", () => {
    const [a] = pcs(1);
    for (const name of ["plain.md", "한글.md", "a/b.md", "Q&A.txt"]) edit(a, name, `memory/${name}`);
    sync(a);
    const snapshot = JSON.parse(capture(a));
    expect(Object.keys(snapshot.files)).toEqual(["memory/plain.md"]);
    expect(Object.keys(snapshot.wide).sort()).toEqual(["memory/a/b.md", "memory/한글.md"]);
    expect(snapshot.extra?.["memory/Q&A.txt"]?.text).toBe("Q&A.txt");
  });

  // Point MEMORY_344 at server/memory-sync.ts from an exported 1.0.344 tree.
  it.runIf(process.env.MEMORY_344)("exchanges old names both ways with 1.0.344 while new PCs keep the rest", async () => {
    const old: typeof import("./memory-sync.ts") = await import(/* @vite-ignore */ process.env.MEMORY_344!);
    const [a, b, c] = pcs(3);
    const syncOld = () => old.syncBotMemory(b.folder, "bot-1", b.workspace, b.ledger, { host: b.host });
    const names = ["MEMORY.md", "memory/plain.md", "memory/한글.md", "memory/a/b.md"];
    const extra = "memory/Q&A.txt";
    for (const file of [...names, extra]) edit(a, "new", file);
    sync(a);
    for (const section of ["files", "wide"]) {
      const snapshot = JSON.parse(capture(a));
      snapshot[section][extra] = { vv: { [a.ledger.device!]: 1 }, at: 1, text: "new" };
      receive(a, b, JSON.stringify(snapshot));
      syncOld();
      expect(read(b)).toBeNull();
    }
    receive(a, b);
    syncOld();
    for (const file of names) {
      expect(read(b, file)).toBe("new");
      edit(b, "old", file);
    }
    expect(read(b, extra)).toBeNull();
    syncOld();
    expect(capture(b)).not.toContain(extra);
    receive(b, a);
    sync(a);
    receive(a, c);
    receive(b, c);
    sync(c);
    for (const pc of [a, c]) {
      for (const file of names) expect(read(pc, file)).toBe("old");
      expect(read(pc, extra)).toBe("new");
    }
  });

  it("syncs side files named in any language and in subfolders, where older builds still read the rest", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n- see memory/프로젝트.md\n");
    edit(a, "Korean-named notes\n", "memory/프로젝트.md");
    edit(a, "plan in a subfolder\n", "memory/projects/launch-plan.md");
    sync(a);
    receive(a, b);
    sync(b);
    expect(read(b, "memory/프로젝트.md")).toBe("Korean-named notes\n");
    expect(read(b, "memory/projects/launch-plan.md")).toBe("plan in a subfolder\n");
    // an older build parses `files` with its ASCII, no-folder name rule and rejects the whole snapshot on any other name
    const snapshot = JSON.parse(capture(a));
    expect(Object.keys(snapshot.files).every((name) => name === "MEMORY.md" || /^memory\/[\w][\w .-]{0,199}\.md$/.test(name))).toBe(true);
    expect(Object.keys(snapshot.wide).sort()).toEqual(["memory/projects/launch-plan.md", "memory/프로젝트.md"]);
  });

  it("keeps a side file moved into a subfolder on the other PC", () => {
    const [a, b] = pcs();
    seed("# Memory\n- Launch plan: read memory/launch-plan.md before release talk\n", a, b);
    edit(a, "Launch on Dec 1.\n", "memory/launch-plan.md");
    sync(a);
    receive(a, b);
    sync(b);
    mkdirSync(join(a.workspace, "memory", "archive"));
    renameSync(join(a.workspace, "memory", "launch-plan.md"), join(a.workspace, "memory", "archive", "launch-plan.md"));
    edit(a, "# Memory\n- Launch plan: read memory/archive/launch-plan.md before release talk\n");
    sync(a);
    receive(a, b);
    sync(b);
    expect(read(b, "memory/archive/launch-plan.md")).toBe("Launch on Dec 1.\n");
    expect(read(b, "memory/launch-plan.md")).toBeNull();
  });

  it("joins a fresh third PC's notes into a file two PCs both edited, with every line kept on all three", () => {
    const full = `# Memory\n\n${Array.from({ length: 30 }, (_, n) => `- fact ${n + 1} the user told this bot`).join("\n")}\n`;
    const [a, b, c] = pcs(3);
    seed(full, a, b);
    edit(b, `${full}- fact from b\n`);
    sync(b);
    receive(b, a);
    sync(a);
    edit(a, `${full}- fact from b\n- fact from a\n`);
    sync(a);
    receive(a, b);
    sync(b);
    edit(c, "# Memory\n\n- Likes tea\n");
    markTalked(c.ledger, "bot-1", 9_000);
    settle(a, b, c);
    for (const pc of [a, b, c]) {
      expect(read(pc)).toBe(`${full}- fact from b\n- fact from a\n- Likes tea\n`);
      expect(parked(pc)).toEqual([]);
    }
  });

  it("joins a reinstalled PC's fresh notes into the pair's file", () => {
    const full = `# Memory\n\n${Array.from({ length: 30 }, (_, n) => `- fact ${n + 1}`).join("\n")}\n`;
    const [a, b] = pcs();
    seed(full, a, b);
    edit(b, `${full}- fact from b\n`);
    sync(b);
    receive(b, a);
    sync(a);
    rmSync(b.workspace, { recursive: true, force: true });
    b.ledger = { bots: {} };
    edit(b, "# Memory\n\n- Likes tea\n");
    markTalked(b.ledger, "bot-1", 9_000);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe(`${full}- fact from b\n- Likes tea\n`);
      expect(parked(pc)).toEqual([]);
    }
  });

  it("reads CRLF and LF first copies as the same lines", () => {
    const facts = Array.from({ length: 30 }, (_, n) => `- fact ${n + 1}`);
    const [a, b] = pcs();
    edit(a, `# Memory\r\n\r\n${facts.join("\r\n")}\r\n`);
    sync(a);
    edit(b, `# Memory\n\n${facts.join("\n")}\n- Likes tea\n`);
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) {
      const lines = read(pc)!.split(/\r?\n/).filter(Boolean);
      expect(lines).toEqual(["# Memory", ...facts, "- Likes tea"]);
      expect(parked(pc)).toEqual([]);
    }
  });

  it("keeps a line deleted while a first join was on its way, whoever the user messaged last", () => {
    const facts = Array.from({ length: 30 }, (_, n) => `- fact ${n + 1}`);
    const full = `# Memory\n\n${facts.join("\n")}\n`;
    const trimmed = full.replace("- fact 3\n", "");
    for (const last of ["a", "b"]) {
      for (const joinedOnA of [false, true]) {
        const [a, b] = pcs();
        edit(a, full);
        markTalked(a.ledger, "bot-1", last === "a" ? 9_000 : 5_000);
        sync(a);
        edit(b, "# Memory\n\n- Likes tea\n");
        markTalked(b.ledger, "bot-1", last === "b" ? 9_000 : 5_000);
        sync(b);
        const bFirst = capture(b);
        receive(a, b);
        sync(b);
        if (joinedOnA) {
          receive(b, a, bFirst);
          sync(a);
          edit(a, `${trimmed}- Likes tea\n`);
        } else {
          edit(a, trimmed);
        }
        sync(a);
        settle(a, b);
        const label = `${last} talked last, ${joinedOnA ? "a joined too" : "a never saw b"}`;
        for (const pc of [a, b]) {
          expect(read(pc), label).toBe(`${trimmed}- Likes tea\n`);
          expect(parked(pc), label).toEqual([]);
        }
      }
    }
  });

  it("puts a joined line under its own heading, keeps repeated lines, and sets aside a copy whose line it moved", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n\n## Likes\n- Coffee\n- Jazz\n- Hiking\n\n## Work\n- Ships on Fridays\n- Uses vim\n");
    sync(a);
    edit(b, "# Memory\n\n## Likes\n- Tea\n\n## Dislikes\n- Coffee\n\n---\n---\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    settle(a, b);
    const want = "# Memory\n\n## Likes\n- Coffee\n- Jazz\n- Hiking\n- Tea\n\n## Work\n- Ships on Fridays\n- Uses vim\n\n## Dislikes\n---\n---\n";
    for (const pc of [a, b]) {
      expect(read(pc)).toBe(want);
      expect(parked(pc)).toEqual(["# Memory\n\n## Likes\n- Tea\n\n## Dislikes\n- Coffee\n\n---\n---\n"]);
    }
  });

  it("syncs a note moved into a folder whose name ends in .md", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n- x\n");
    edit(a, "# Plan\n- p\n", "memory/plan.md");
    sync(a);
    settle(a, b);
    expect(read(b, "memory/plan.md")).toBe("# Plan\n- p\n");
    rmSync(join(a.workspace, "memory/plan.md"));
    edit(a, "# Plan\n- p\n", "memory/archive.md/plan.md");
    sync(a);
    settle(a, b);
    expect(read(b, "memory/archive.md/plan.md")).toBe("# Plan\n- p\n");
    expect(read(b, "memory/plan.md")).toBeNull();
  });

  it("keeps a line deleted on the other PC out of a copy this PC kept after losing its ledger", () => {
    const facts = Array.from({ length: 10 }, (_, n) => `- fact ${n + 1}`);
    const full = `# Memory\n\n${facts.join("\n")}\n`;
    // the new device id sorts before or after the old snapshot, so either is read first
    for (const [oldSnapshot, device] of [["kept", "000000000000"], ["kept", "ffffffffffff"], ["gone", "000000000000"]] as const) {
      const [a, b] = pcs();
      seed(full, a, b);
      if (oldSnapshot === "gone") rmSync(ownSnapshot(b));
      b.ledger = { bots: {}, device, host: b.host };
      edit(a, full.replace("- fact 4\n", ""));
      sync(a);
      markTalked(b.ledger, "bot-1", 9_000);
      sync(b);
      settle(a, b);
      for (const pc of [a, b]) {
        expect(read(pc), `${oldSnapshot} ${device}`).toBe(full.replace("- fact 4\n", ""));
        expect(parked(pc), `${oldSnapshot} ${device}`).toEqual([]);
      }
    }
  });

  it("joins back the full notes an older build set aside when it took a new PC's first notes, either way it broke the tie", () => {
    const full = `# Memory\n\n${Array.from({ length: 30 }, (_, n) => `- fact ${n + 1}`).join("\n")}\n`;
    for (const kept of ["note", "full"]) {
      const [a, b] = pcs();
      edit(a, full);
      sync(a);
      edit(b, "# Memory\n\n- Likes tea\n");
      markTalked(b.ledger, "bot-1", 9_000);
      sync(b);
      // what the older build on A publishes after its tie: one copy kept, the other set aside under the same versions
      const mine = JSON.parse(capture(a));
      delete mine.joins;
      const theirs = JSON.parse(capture(b));
      const vv = { ...mine.files["MEMORY.md"].vv, ...theirs.files["MEMORY.md"].vv };
      const lost = kept === "note" ? full : "# Memory\n\n- Likes tea\n";
      const body = `<!-- memory sync: a copy of MEMORY.md set aside when two PCs changed it at once -->\n${lost}`;
      mine.files = {
        "MEMORY.md": kept === "note" ? { vv, at: 1, text: "# Memory\n\n- Likes tea\n", by: { device: b.ledger.device, talkedAt: 9_000 } } : { vv, at: 1, text: full },
        [`memory/MEMORY.conflict-${sha(body).slice(0, 8)}.md`]: { vv, at: 1, text: body },
      };
      receive(a, b, `${JSON.stringify(mine)}\n`);
      sync(b);
      expect(read(b), kept).toBe(`${full}- Likes tea\n`);
      expect(parked(b), kept).toEqual([]);
    }
  });

  it("still sets aside one of two edits made at once to a file a join built, once the join has settled", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n\n- Budget: 100 dollars\n- Owns deploys\n");
    sync(a);
    edit(b, "# Memory\n\n- Likes tea\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    settle(a, b);
    const joined = "# Memory\n\n- Budget: 100 dollars\n- Owns deploys\n- Likes tea\n";
    expect(read(a)).toBe(joined);
    edit(a, joined.replace("100", "200"));
    sync(a);
    edit(b, joined.replace("100", "300"));
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe(joined.replace("100", "300"));
      expect(parked(pc)).toEqual([joined.replace("100", "200")]);
    }
  });

  it("publishes the last good copy of a file it cannot read this pass", () => {
    const [a] = pcs(1);
    edit(a, "deploy notes\n", "memory/deploy.md");
    sync(a);
    const before = JSON.parse(capture(a)).files["memory/deploy.md"];
    rmSync(join(a.workspace, "memory/deploy.md"));
    mkdirSync(join(a.workspace, "memory/deploy.md"));
    expect(sync(a)["memory/deploy.md"]).toBe("skipped");
    expect(JSON.parse(capture(a)).files["memory/deploy.md"]).toEqual(before);
  });

  it.each(["both", "one"])("keeps a note gone that one PC took out of two sections and the other out of one (last talked to: %s)", (talked) => {
    const [both, one] = pcs();
    const full = "# Memory\n## Office\n- extension 2020\n- desk A\n## Home\n- extension 2020\n- desk B\n";
    seed(full, both, one);
    edit(both, full.replaceAll("- extension 2020\n", ""));
    edit(one, full.replace("- extension 2020\n", ""));
    markTalked((talked === "one" ? one : both).ledger, "bot-1", 9_000);
    settle(both, one);
    for (const pc of [both, one]) expect(read(pc)).toBe(full.replaceAll("- extension 2020\n", ""));
  });

  it.each([["once", ["- extension 2020\n"]], ["twice", ["", "- extension 2020\n- extension 2020\n"]]])("keeps a note one PC took out and wrote again when the other wrote it %s more and then took all of it out", (_, more) => {
    const [back, gone] = pcs();
    const full = "# Memory\n- desk A\n- extension 2020\n";
    seed(full, back, gone);
    for (const text of ["# Memory\n- desk A\n", `${full}- desk B\n`]) {
      edit(back, text);
      sync(back);
    }
    for (const text of [...more.map((each) => (each ? `${more.length > 1 ? "# Memory\n- desk A\n" : full}${each}` : "# Memory\n- desk A\n")), "# Memory\n- desk A\n"]) {
      edit(gone, text);
      sync(gone);
    }
    markTalked(back.ledger, "bot-1", 9_000);
    settle(back, gone);
    for (const pc of [back, gone]) expect(read(pc)).toBe(`${full}- desk B\n`);
  });

  it.each([
    ["the second heading", "## Seoul\n- ext 12\n## Busan\n- ext 12\n", "## Seoul\n- ext 12\n## Busan\n", "## Seoul\n- ext 12\n## Busan\n"],
    ["the first heading", "## Seoul\n- ext 12\n## Busan\n- ext 12\n", "## Seoul\n## Busan\n- ext 12\n", "## Seoul\n## Busan\n- ext 12\n"],
    ["a heading that went too", "## Seoul\n### Desk\n- ext 12\n## Busan\n### Desk\n- ext 12\n", "## Seoul\n### Desk\n- ext 12\n## Busan\n", "## Seoul\n### Desk\n- ext 12\n## Busan\n"],
    ["a later place under one heading", "- desk A\n- ext 12\n- desk B\n- ext 12\n- desk C\n", "- desk A\n- ext 12\n- desk B\n- desk C\n", "- desk A\n- ext 12\n- desk B\n- desk C\n"],
    ["the second heading, the first one renamed", "## Seoul\n- ext 12\n## Busan\n- ext 12\n", "## Seoul HQ\n- ext 12\n## Busan\n", "- ext 12\n## Busan\n"],
    ["the second heading, the two swapped", "## Seoul\n- ext 12\n## Busan\n- ext 12\n", "## Busan\n## Seoul\n- ext 12\n", "## Seoul\n- ext 12\n## Busan\n"],
  ])("takes a line that stands twice out where the other PC did: %s", (_, full, cut, stays) => {
    const [a, b, c] = pcs(3);
    seed(`# Memory\n${full}`, a, b, c);
    edit(a, `# Memory\n${full}- tea\n`);
    sync(a);
    edit(b, `# Memory\n${cut}`);
    sync(b);
    markTalked(a.ledger, "bot-1", 9_000);
    settle(a, b, c);
    for (const pc of [a, b, c]) expect(read(pc)).toBe(`# Memory\n${stays}- tea\n`);
  });

  describe.each([2, 3])("on %i PCs", (count) => it.each([
    ["the week headings rolled on, the later one", "## Next\n- May 8\n- ext 12\n## This\n- May 1\n- ext 12\n", "## This\n- May 8\n- ext 12\n## Last\n- May 1\n- ext 12\n", "## Next\n- May 8\n- ext 12\n## This\n- May 1\n", "## This\n- May 8\n- ext 12\n## Last\n- May 1\n"],
    ["a label without a heading renamed", "Seoul\n- ext 12\nBusan\n- ext 12\n", "Seoul\n- ext 12\nEast\n- ext 12\n", "Seoul\n- ext 12\nBusan\n", "Seoul\n- ext 12\nEast\n"],
    ["a label without a heading renamed, the first one", "Seoul\n- ext 12\nBusan\n- ext 12\n", "Seoul\n- ext 12\nEast\n- ext 12\n", "Seoul\nBusan\n- ext 12\n", "Seoul\nEast\n- ext 12\n"],
    ["a label under two equal headings renamed", "## Office\n- Floor 1\n- ext 12\n## Office\n- Floor 2\n- ext 12\n", "## Office\n- Floor 1\n- ext 12\n## Office\n- Floor 3\n- ext 12\n", "## Office\n- Floor 1\n- ext 12\n## Office\n- Floor 2\n", "## Office\n- Floor 1\n- ext 12\n## Office\n- Floor 3\n"],
    ["equal lines around both, one written between", "## Seoul\n- ext 12\n---\n## Busan\n- ext 12\n---\n", "## Seoul\n- ext 12\n---\n## Busan\n- ext 12\n- bank\n---\n", "## Seoul\n---\n## Busan\n- ext 12\n---\n", "## Seoul\n---\n## Busan\n- ext 12\n- bank\n---\n"],
    ["equal lines all around", "- desk\n- hours\n- ext 12\n- hours\n- ext 12\n- bank\n", "- desk 2\n- hours\n- ext 12\n- hours\n- ext 12\n- bank\n", "- desk\n- hours\n- hours\n- ext 12\n- bank\n", "- desk 2\n- hours\n- hours\n- ext 12\n- bank\n"],
    ["equal lines all around, the later one", "- desk\n- hours\n- ext 12\n- hours\n- ext 12\n- hours\n", "- desk\n- hours\n- ext 12\n- hours\n- ext 12\n- hours\n", "- desk\n- hours\n- ext 12\n- hours\n- hours\n", "- desk\n- hours\n- ext 12\n- hours\n- hours\n"],
  ])("takes a line that stands twice out where the other PC did: %s", (_, full, kept, cut, stays) => {
    for (const eol of ["\n", "\r\n"]) {
      const all = pcs(count);
      const text = (body: string) => `# 메모\n${body}`.replaceAll("\n", eol);
      seed(text(full), ...all);
      edit(all[0]!, text(`${kept}- tea\n`));
      sync(all[0]!);
      edit(all[1]!, text(cut));
      sync(all[1]!);
      markTalked(all[0]!.ledger, "bot-1", 9_000);
      settle(...all);
      for (const pc of all) expect(read(pc)).toBe(text(`${stays}- tea\n`));
    }
  }));

  describe.each([2, 3])("on %i PCs", (count) => it.each([
    ["the week headings rolled on", "## Next\n- May 8\n- ext 12\n## This\n- May 1\n- ext 12\n", "## This\n- May 8\n- ext 12\n## Last\n- May 1\n- ext 12\n", "## Next\n- May 8\n## This\n- May 1\n- ext 12\n"],
    ["the week headings rolled on and a line written between", "## Next\n- May 8\n- ext 12\n## This\n- May 1\n- ext 12\n", "## This\n- May 8\n- ext 12\n## Last\n- May 1\n- bank\n- ext 12\n", "## Next\n- May 8\n## This\n- May 1\n- ext 12\n"],
    ["the levels of two accounts moved on", "## Account\n- May 8\n- High\n- ext 12\n- hours\n## Account\n- May 1\n- Normal\n- ext 12\n- hours\n", "## Account\n- May 8\n- Normal\n- ext 12\n- hours\n## Account\n- May 1\n- Low\n- ext 12\n- hours\n", "## Account\n- May 8\n- High\n- hours\n## Account\n- May 1\n- Normal\n- ext 12\n- hours\n"],
    ["the duties of three offices went round", "## 제주\n- 지수\n- 평일\n- 내선 55\n- 휴무\n## 대전\n- 예나\n- 평일\n- 내선 55\n- 휴무\n## 인천\n- 하린\n- 평일\n- 내선 55\n- 휴무\n", "## 제주\n- 하린\n- 평일\n- 내선 55\n- 휴무\n## 대전\n- 지수\n- 평일\n- 내선 55\n- 휴무\n## 인천\n- 예나\n- 평일\n- 내선 55\n- 휴무\n", "## 제주\n- 지수\n- 평일\n- 휴무\n## 대전\n- 예나\n- 평일\n- 내선 55\n- 휴무\n## 인천\n- 하린\n- 평일\n- 내선 55\n- 휴무\n"],
    ["one of three offices moved and got a new name", "## Suwon\n- desk\n- ext 12\n- hours\n## Daegu\n- desk\n- ext 12\n- hours\n## Seoul\n- desk\n- ext 12\n- hours\n", "## Daegu\n- desk\n- ext 12\n- hours\n## Seoul\n- desk\n- ext 12\n- hours\n## Suwon Annex\n- desk\n- ext 12\n- hours\n", "## Suwon\n- desk\n- ext 12\n- hours\n## Daegu\n- desk\n- hours\n## Seoul\n- desk\n- ext 12\n- hours\n"],
    ["two offices swapped their shifts", "## Morning\n- Hana\n- Busan\n- desk\n- ext 12\n- hours\n## Evening\n- Min\n- Jeju\n- desk\n- ext 12\n- hours\n", "## Morning\n- Hana\n- Jeju\n- desk\n- ext 12\n- hours\n## Evening\n- Min\n- Busan\n- desk\n- ext 12\n- hours\n", "## Morning\n- Hana\n- Busan\n- desk\n- ext 12\n- hours\n## Evening\n- Min\n- Jeju\n- desk\n- hours\n"],
    ["a task moved above one with new hours", "- [ ] Courier\n- before 10\n- desk\n- ext 12\n- weekdays\n- [ ] Printing\n- after 3\n- desk\n- ext 12\n- weekdays\n", "- [ ] Printing\n- after 3\n- desk\n- ext 12\n- weekdays\n- [ ] Courier\n- mornings\n- desk\n- ext 12\n- weekdays\n", "- [ ] Courier\n- before 10\n- desk\n- ext 12\n- weekdays\n- [ ] Printing\n- after 3\n- desk\n- weekdays\n"],
  ])("keeps every copy of a line when it is not sure which one the other PC took out, until it goes again: %s", (_, full, kept, cut) => {
    const all = pcs(count);
    seed(`# Memory\n${full}`, ...all);
    edit(all[0]!, `# Memory\n${kept}- tea\n`);
    sync(all[0]!);
    edit(all[1]!, `# Memory\n${cut}`);
    sync(all[1]!);
    markTalked(all[0]!.ledger, "bot-1", 9_000);
    settle(...all);
    for (const pc of all) expect(read(pc)).toBe(`# Memory\n${kept}- tea\n`);
    const again = kept.replace(/- (ext 12|내선 55)\n/, "");
    edit(all[1]!, `# Memory\n${again}- tea\n`);
    sync(all[1]!);
    settle(...all);
    for (const pc of all) expect(read(pc)).toBe(`# Memory\n${again}- tea\n`);
  }));

  it("keeps every copy of a line when the PC that took one out hears late who spoke last", () => {
    const office = (name: string, day: number, ext = true) => `## ${name}\n- May ${day}\n- desk\n${ext ? "- ext 12\n" : ""}- hours\n`;
    const [a, b] = pcs();
    seed(`# Memory\n${office("Suwon", 1)}${office("Daegu", 8)}${office("Seoul", 15)}`, a, b);
    const kept = `# Memory\n${office("Suwon", 1)}${office("Seoul", 15)}${office("Daegu Annex", 8)}- tea\n`;
    edit(a, kept);
    sync(a);
    markTalked(b.ledger, "bot-1", 4_000);
    edit(b, `# Memory\n${office("Suwon", 1, false)}${office("Daegu", 8)}${office("Seoul", 15)}`);
    sync(b);
    markTalked(a.ledger, "bot-1", 9_000);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe(kept);
    const again = kept.replace("- ext 12\n", "");
    edit(b, again);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe(again);
  });

  it.each([["heading", "## "], ["name", ""]])("keeps every copy of a line when the PC that took one out had already joined a new %s above another", (_, mark) => {
    const notes = (name: string, ext = "- ext 12\n") => `# Memory\n${mark}Busan\n${ext}${mark}${name}\n- ext 12\n`;
    const [a, b] = pcs();
    seed(notes("Jeju"), a, b);
    edit(a, notes("Jeju East"));
    sync(a);
    markTalked(b.ledger, "bot-1", 4_000);
    edit(b, notes("Jeju", ""));
    receive(a, b);
    sync(b);
    markTalked(a.ledger, "bot-1", 9_000);
    edit(a, `${notes("Jeju East")}- tea\n`);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe(`${notes("Jeju East")}- tea\n`);
    edit(b, `${notes("Jeju East", "")}- tea\n`);
    sync(b);
    settle(a, b);
    for (const pc of [a, b]) expect(read(pc)).toBe(`${notes("Jeju East", "")}- tea\n`);
  });

  it("takes a line out where the other PC did when a new PC's first notes were joined meanwhile", () => {
    const [a, b] = pcs();
    edit(a, "# Memory\n## Seoul\n- ext 12\n## Busan\n- ext 12\n- desk\n");
    sync(a);
    edit(b, "# Memory\n- tea\n");
    sync(b);
    receive(a, b);
    sync(b);
    edit(a, "# Memory\n## Seoul\n- ext 12\n## Busan\n- desk\n");
    sync(a);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe("# Memory\n- tea\n## Seoul\n- ext 12\n## Busan\n- desk\n");
      expect(parked(pc)).toEqual([]);
    }
  });

  describe("a new PC that writes on before it has met the full notes", () => {
    const full = `# Memory\n\n${Array.from({ length: 30 }, (_, n) => `- fact ${n + 1} the user told this bot`).join("\n")}\n`;
    // a holds the full notes and has b's first ones; b has not seen a yet
    const metOnOneSide = (count = 2) => {
      const all = pcs(count);
      const [a, b] = all;
      edit(a, full);
      sync(a);
      edit(b, "# Memory\n\n- Likes tea\n");
      sync(b);
      receive(b, a);
      sync(a);
      return all;
    };

    it("keeps the full notes and both PCs' later lines, whoever talked last", () => {
      for (const last of [0, 1]) {
        const all = metOnOneSide();
        const [a, b] = all;
        edit(a, `${read(a)}- fact from a\n`);
        edit(b, "# Memory\n\n- Likes tea\n- fact from b\n");
        markTalked(all[last].ledger, "bot-1", 9_000);
        sync(a);
        sync(b);
        settle(a, b);
        for (const pc of all) {
          expect(nonblankLines(read(pc)!).sort(), `${last}`).toEqual(nonblankLines(`${full}- Likes tea\n- fact from a\n- fact from b\n`).sort());
          expect(parked(pc)).toEqual([]);
        }
      }
    });

    it("keeps what either PC took out before they met", () => {
      const [a, b] = metOnOneSide();
      edit(a, read(a)!.replace("- fact 3 the user told this bot\n", ""));
      edit(b, "# Memory\n\n- Likes green tea\n");
      markTalked(b.ledger, "bot-1", 9_000);
      sync(a);
      sync(b);
      settle(a, b);
      for (const pc of [a, b]) {
        expect(nonblankLines(read(pc)!).sort()).toEqual(nonblankLines(`${full.replace("- fact 3 the user told this bot\n", "")}- Likes green tea\n`).sort());
        expect(parked(pc)).toEqual([]);
      }
    });

    it("keeps the full notes when the new PC cleared its own before they met", () => {
      const [a, b] = metOnOneSide();
      edit(b, null);
      markTalked(b.ledger, "bot-1", 9_000);
      edit(a, `${read(a)}- fact from a\n`);
      sync(a);
      sync(b);
      settle(a, b);
      for (const pc of [a, b]) expect(nonblankLines(read(pc)!)).toEqual(expect.arrayContaining(nonblankLines(`${full}- fact from a\n`).slice(1)));
    });

    it("keeps every line and every cut on three PCs that met two by two", () => {
      const [a, b, c] = metOnOneSide(3);
      edit(c, "# Memory\n\n- Has a cat\n");
      sync(c);
      receive(c, b);
      sync(b);
      edit(b, read(b)!.replace("- Likes tea\n", ""));
      edit(a, `${read(a)!.replace("- fact 3 the user told this bot\n", "")}- fact from a\n`);
      edit(c, "# Memory\n\n- Has a cat\n- fact from c\n");
      markTalked(c.ledger, "bot-1", 9_000);
      for (const pc of [a, b, c]) sync(pc);
      settle(a, b, c);
      for (const pc of [a, b, c]) {
        expect(nonblankLines(read(pc)!).sort()).toEqual(nonblankLines(`${full.replace("- fact 3 the user told this bot\n", "")}- Has a cat\n- fact from a\n- fact from c\n`).sort());
        expect(parked(pc)).toEqual([]);
      }
    });

    it("shows an older build a join nobody edited as one, without the cuts and texts from before it", () => {
      const [a, b] = pcs();
      edit(a, full);
      sync(a);
      edit(a, full.replace("- fact 3 the user told this bot\n", ""));
      sync(a);
      edit(a, `${read(a)}- fact from a\n`);
      const mine = read(a)!;
      sync(a);
      edit(b, "# Memory\n\n- Likes tea\n");
      sync(b);
      receive(b, a);
      sync(a);
      const { joined, edits } = JSON.parse(capture(a)).files["MEMORY.md"];
      expect(joined).toEqual([...[mine, read(b)!].sort((x, y) => (sha(x) < sha(y) ? -1 : 1)), read(a)!].map((text) => sha(text).slice(0, 16)));
      expect(edits).toEqual([]);
    });

    it.each([["keeps a line out that one PC took out before another joined and edited its copy", 1], ["takes one of two equal lines out when both took one out after that", 2]])("%s", (_, mints) => {
      const [a, b, c] = pcs(3);
      const talk = (pc: PC, at: number) => markTalked(pc.ledger, "bot-1", at);
      for (const [pc, text] of [[a, `# Memory\n- Tea\n${"- Mint\n".repeat(mints)}`], [b, "# Memory\n- Desk\n"], [c, "# Memory\n- Box\n"]] as const) {
        edit(pc, text);
        sync(pc);
      }
      for (const pc of [c, a]) {
        receive(b, pc);
        sync(pc);
      }
      talk(a, 1_000);
      edit(a, read(a)!.replace("- Tea\n", ""));
      sync(a);
      talk(c, 2_000);
      edit(c, `${read(c)}- Blue\n`);
      sync(c);
      receive(a, c);
      sync(c);
      edit(c, read(c)!.replace("- Box\n", "").replace(mints > 1 ? "- Mint\n" : "", ""));
      sync(c);
      edit(a, read(a)!.replace("- Mint\n", ""));
      sync(a);
      settle(a, b, c);
      for (const pc of [a, b, c]) expect(nonblankLines(read(pc)!).sort()).toEqual(["# Memory", "- Blue", "- Desk", ...(mints > 1 ? ["- Mint"] : [])]);
    });

    it("takes notes emptied or rewritten on purpose once the two have met", () => {
      for (const text of [null, "# Memory\n\n- Only this\n"]) {
        const [a, b] = metOnOneSide();
        edit(b, "# Memory\n\n- Likes tea\n- fact from b\n");
        sync(b);
        settle(a, b);
        edit(b, text);
        sync(b);
        settle(a, b);
        for (const pc of [a, b]) expect(read(pc)).toBe(text);
      }
    });

    it("keeps a line out that one PC took out before two pairs that shared the notes as a file met", () => {
      const [a, b, c, d] = pcs(4);
      const shared = "# Memory\n- pnpm\n- incorrect deployment\n- desk\n";
      edit(a, shared);
      sync(a);
      edit(b, shared);
      sync(b);
      edit(a, "# Memory\n- pnpm\n- desk\n");
      edit(c, "# Memory\n- pnpm\n");
      edit(d, "# Memory\n- desk\n");
      for (const pc of [c, d]) sync(pc);
      markTalked(a.ledger, "bot-1", 9_000);
      sync(a);
      settle(a, c);
      settle(b, d);
      settle(a, b, c, d);
      for (const pc of [a, b, c, d]) expect(nonblankLines(read(pc)!).sort()).toEqual(["# Memory", "- desk", "- pnpm"]);
    });

    it("keeps a line that was cut and written again while the other PC took it out", () => {
      const [a, b] = pcs();
      edit(a, "# Memory\n- pnpm\n");
      edit(b, "# Memory\n- tea\n- desk\n");
      sync(a);
      sync(b);
      receive(b, a);
      sync(a);
      edit(a, "# Memory\n- pnpm\n- desk\n");
      sync(a);
      for (const text of ["# Memory\n- desk\n", "# Memory\n- tea\n- desk\n", "# Memory\n- desk\n", "# Memory\n- tea\n- desk\n"]) {
        edit(b, text);
        sync(b);
      }
      settle(a, b);
      for (const pc of [a, b]) expect(nonblankLines(read(pc)!)).toContain("- tea");
    });
  });

  describe("a join an older build made or passed on", () => {
    const lives = (count: number, older: number) => {
      const all = pcs(count);
      let old: PC | undefined = all[older];
      const update = () => { old = undefined; };
      const run = (pc: PC) => (pc === old ? syncBotMemory345(pc.folder, "bot-1", pc.workspace, pc.ledger as never, { legacy: pc.legacy, host: pc.host }) : sync(pc));
      const save = (at: number, ...lines: string[]) => {
        edit(all[at]!, ["# Memory", ...lines, ""].join("\n"));
        run(all[at]!);
      };
      const send = (from: number, to: number) => {
        receive(all[from]!, all[to]!);
        run(all[to]!);
      };
      const meet = () => {
        for (let round = 0; round < 4; round++) {
          for (const from of all) for (const to of all) if (from !== to && from.ledger.device) receive(from, to);
          all.forEach(run);
        }
        return all.map(capture);
      };
      const restart = () => all.forEach((pc) => { pc.ledger = JSON.parse(JSON.stringify(pc.ledger)); });
      return { all, save, send, meet, update, restart };
    };

    it.each<[string, number, number, (life: ReturnType<typeof lives>) => void]>([
      ["an older build joined it with a new PC's first notes", 3, 1, () => {}],
      ["another PC joined that join with its own notes first", 4, 1, ({ save, send }) => {
        save(3, "- Desk");
        send(1, 3);
        send(3, 0);
      }],
      ["an older build passed on the join", 4, 3, ({ send }) => {
        send(1, 3);
        send(3, 0);
      }],
    ])("keeps a line cut on two PCs and written again in a set-aside copy when %s, and in the notes when all are updated", (_, count, older, way) => {
      for (const at of [older, -1]) {
        const life = lives(count, at);
        const { all, save, send, meet } = life;
        save(0, "- Mint");
        send(0, 1);
        save(0);
        save(1);
        save(1, "- Mint");
        save(2, "- Lamp");
        send(2, 1);
        way(life);
        const still = meet();
        expect(meet()).toEqual(still);
        const aside = parked(all[0]!);
        expect(aside).toEqual(at < 0 ? [] : [expect.stringContaining("- Mint\n")]);
        for (const pc of all) {
          expect(nonblankLines(read(pc)!).includes("- Mint")).toBe(at < 0);
          expect(parked(pc)).toEqual(aside);
          // an older build would take the mark for a text two copies share
          expect(JSON.parse(capture(pc)).files["MEMORY.md"].joined ?? []).not.toContain("");
        }
      }
    });

    it("keeps a line out that nobody wrote again, for one set-aside copy at most, and none when all are updated", () => {
      for (const older of [1, -1]) {
        const { all, save, send, meet } = lives(3, older);
        save(0, "- Mint");
        send(0, 1);
        save(0);
        save(2, "- Lamp");
        send(2, 1);
        const still = meet();
        expect(meet()).toEqual(still);
        for (const pc of all) {
          expect(nonblankLines(read(pc)!)).toEqual(["# Memory", "- Lamp"]);
          expect(parked(pc).length).toBeLessThanOrEqual(older < 0 ? 0 : 1);
        }
      }
    });

    it.each<[string, number, number, boolean, (life: ReturnType<typeof lives>, again: string[]) => void]>([
      ["a new PC writes it before the notes reached it", 2, -1, true, ({ save, send }, again) => {
        save(0, "- Keep", "- Mint");
        save(0, "- Keep");
        save(1, "- Lamp");
        send(1, 0);
        save(1, "- Lamp", ...again);
      }],
      ["a third PC joins it before the cut arrives", 3, -1, true, ({ save, send }, again) => {
        save(0, "- Keep", "- Mint");
        send(0, 1);
        save(2, "- Lamp");
        save(0, "- Keep");
        save(1, "- Keep", "- Mint", "- Cup");
        save(1, "- Keep", "- Cup");
        save(1, "- Keep", "- Cup", ...again);
        send(1, 2);
      }],
      ["an older build passes it into a tie", 3, 2, false, ({ all, save, send }, again) => {
        save(0, "- Mint");
        send(0, 1);
        save(2, "- Lamp");
        save(0);
        send(0, 1);
        save(1, ...again);
        save(0, "- Cup");
        send(1, 2);
        send(0, 1);
        save(2, ...nonblankLines(read(all[2]!)!).slice(1), "- Apple");
      }],
      ["more than 32 saves came after it", 2, -1, false, ({ save, send, meet }, again) => {
        save(0, "- Mint");
        save(1, "- Lamp");
        send(1, 0);
        meet();
        save(0, "- Lamp");
        save(1, "- Lamp");
        save(1, "- Lamp", ...again);
        for (let day = 1; day <= 33; day++) save(1, "- Lamp", ...again, `- Day ${day}`);
      }],
    ])("keeps a line cut on two PCs and written again when %s, and keeps it out when nobody wrote it", (_, count, older, noted, story) => {
      for (const again of [["- Mint"], []]) {
        const life = lives(count, older);
        story(life, again);
        const still = life.meet();
        expect(life.meet()).toEqual(still);
        const holds = (text: string) => nonblankLines(text).includes("- Mint");
        for (const pc of life.all) {
          expect(parked(pc)).toEqual(parked(life.all[0]!));
          if (!again.length) expect(holds(read(pc)!)).toBe(false);
          else if (noted) expect([holds(read(pc)!), parked(pc)]).toEqual([true, []]);
          else expect([read(pc)!, ...parked(pc)].filter(holds)).toHaveLength(1);
        }
      }
    });

    it("still knows a cut when it joins after more saves than a lineage keeps", () => {
      const { all, save, send, meet } = lives(3, -1);
      const days = Array.from({ length: 40 }, (_, day) => `- Day ${day}`);
      save(0, "- Mint", "- Rope");
      for (let day = 1; day <= 40; day++) save(0, "- Mint", ...(day < 30 ? ["- Rope"] : []), ...days.slice(0, day));
      send(0, 1);
      save(2, "- Lamp");
      send(2, 1);
      send(1, 2);
      save(0, ...days);
      send(1, 0);
      save(2, ...nonblankLines(read(all[2]!)!).slice(1), "- Cup");
      send(0, 2);
      meet();
      for (const pc of all) expect(nonblankLines(read(pc)!)).not.toContain("- Mint");
    });

    it("keeps a written line in the lineage as a short hash, not in full", () => {
      const { all, save } = lives(1, -1);
      save(0, "- Keep");
      save(0, "- Keep", "- Mint");
      expect(JSON.parse(capture(all[0]!)).files["MEMORY.md"].edits.at(-1).wrote).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
    });

    it("holds a line written again once when an older build dropped what a join handed on", () => {
      const { all, save, send, meet } = lives(3, 0);
      save(0, "- Mint");
      save(1, "- Lamp");
      save(1, "- Lamp", "- Mint");
      send(0, 1);
      send(1, 0);
      save(0, "- Lamp");
      send(1, 2);
      save(1, "- Lamp");
      save(0, "- Lamp", "- Mint");
      send(0, 1);
      meet();
      for (const pc of all) expect([read(pc)!, ...parked(pc)].filter((text) => nonblankLines(text).includes("- Mint"))).toHaveLength(1);
    });

    it("keeps a line a new PC wrote when a third PC's first notes are joined before the cut arrives", () => {
      const { all, save, send, meet } = lives(3, -1);
      save(0, "- Keep", "- Mint");
      save(0, "- Keep");
      save(1, "- Lamp");
      send(1, 0);
      save(1, "- Lamp", "- Mint");
      save(2, "- Desk");
      send(2, 1);
      meet();
      for (const pc of all) expect([...nonblankLines(read(pc)!)].sort()).toEqual(["# Memory", "- Desk", "- Keep", "- Lamp", "- Mint"]);
    });

    it("keeps a line an older PC put back after a new one wrote and cut the same line unseen", () => {
      const { all, save, send, meet } = lives(3, 1);
      save(0, "- Keep");
      send(0, 1);
      save(2, "- Lamp");
      send(2, 0);
      const lines = nonblankLines(read(all[0]!)!).slice(1);
      save(0, ...lines, "- Mint");
      save(0, ...lines);
      save(1, "- Keep", "- Mint", "- Cup");
      save(1, "- Keep", "- Cup");
      save(1, "- Keep", "- Cup", "- Mint");
      meet();
      for (const pc of all) expect(nonblankLines(read(pc)!)).toContain("- Mint");
    });

    it.each<[string, (life: ReturnType<typeof lives>) => void]>([
      ["joined", ({ save, send }) => {
        save(1, "- Lamp");
        send(0, 1);
        send(1, 0);
      }],
      ["share", ({ send }) => send(0, 1)],
    ])("keeps a line one PC wrote when the other wrote and cut the same one in notes they %s", (_, way) => {
      const life = lives(2, -1);
      const { all, save, meet } = life;
      save(0, "- Keep");
      way(life);
      const lines = nonblankLines(read(all[0]!)!).slice(1);
      save(0, ...lines, "- Mint");
      save(0, ...lines);
      save(1, ...lines, "- Mint");
      const still = meet();
      expect(meet()).toEqual(still);
      for (const pc of all) expect([read(pc), ...parked(pc)].join("\n")).toContain("- Mint\n");
    });

    it("sets a copy aside when its list is too full to say whether a cut line was written again", () => {
      const { all, save, send, meet } = lives(3, -1);
      save(0, "- Keep", "- Mint");
      save(0, "- Keep");
      const [lamp, desk] = ["Lamp", "Desk"].map((name) => Array.from({ length: 34 }, (_, day) => `- ${name} ${day}`));
      lamp!.forEach((_, day) => save(1, ...lamp!.slice(0, day + 1)));
      send(1, 0);
      save(1, ...lamp!, "- Mint");
      desk!.forEach((_, day) => save(2, ...desk!.slice(0, day + 1)));
      send(2, 1);
      const still = meet();
      expect(meet()).toEqual(still);
      for (const pc of all) expect([read(pc), ...parked(pc)].join("\n")).toContain("- Mint\n");
    });

    const days = (name: string, count: number) => Array.from({ length: count }, (_, day) => `- ${name} ${day}`);

    it.each<[string, (life: ReturnType<typeof lives>) => void]>([
      ["in the save that cleared a long list", ({ save, send }) => {
        save(1, ...days("Lamp", 401));
        send(1, 0);
        save(2, "- Desk");
        send(2, 1);
        save(1, "- Desk", "- Mint");
      }],
      ["before a save that cleared a long list", ({ save, send }) => {
        save(1, ...days("Lamp", 401));
        send(1, 0);
        save(2, "- Desk");
        send(2, 1);
        save(1, ...days("Lamp", 401), "- Desk", "- Mint");
        save(1, "- Desk", "- Mint");
      }],
      ["before a join of two long lists of cuts", ({ save, send }) => {
        save(1, ...days("Lamp", 250));
        send(1, 0);
        save(1, "- Mint");
        save(2, ...days("Desk", 250));
        save(2, "- Desk");
        send(2, 1);
      }],
      ["and 32 more saves, in notes made apart with the same words", ({ save }) => {
        save(1, "- Keep");
        save(1, "- Keep", "- Mint");
        days("Lamp", 32).forEach((_, day, lines) => save(1, "- Keep", "- Mint", ...lines.slice(0, day + 1)));
      }],
    ])("keeps a line cut on one PC that another wrote %s", (_, way) => {
      const life = lives(3, -1);
      const { all, save, meet } = life;
      save(0, "- Keep", "- Mint");
      save(0, "- Keep");
      way(life);
      const still = meet();
      expect(meet()).toEqual(still);
      for (const pc of all) expect([read(pc), ...parked(pc)].join("\n")).toContain("- Mint\n");
    });

    it("keeps a line in a set-aside copy when the PC that cuts it out took the join in before its own update", () => {
      const { all, save, send, meet, update } = lives(3, 1);
      save(1, "- Lamp");
      save(2, "- Desk");
      save(0, "- Keep", "- Mint");
      send(0, 2);
      save(0, "- Keep");
      save(0, "- Keep", "- Mint");
      send(1, 0);
      send(0, 1);
      update();
      save(2, "- Desk", "- Keep");
      send(2, 1);
      send(1, 0);
      const still = meet();
      expect(meet()).toEqual(still);
      for (const pc of all) expect([read(pc), ...parked(pc)].join("\n")).toContain("- Mint\n");
    });

    const cups = (lines: string[]) => lines.map((line) => line.replace("Cup", "Cups"));
    it.each<[string, string[], (lines: string[]) => string[]]>([
      ["under another heading", ["## Kitchen", "- Mint", "## Market", "- Oil"], (lines) => [...lines, "- Mint"]],
      ["to the end of its list", ["- Mint", "- Oil", "- Salt"], (lines) => [...lines, "- Mint"]],
      ["under a new heading, beside a line it reworded", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), "## Herbs", "- Mint"]],
      ["into the list above when it took its heading out", ["## Kitchen", "- Cup", "## Herbs", "- Mint"], (lines) => lines.map((line) => line.replace("## Herbs", "- Mint"))],
      ["under a second heading of the same words, beside a line it reworded", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), "## Kitchen", "- Mint"]],
      ["under the same words one level lower", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), "### Kitchen", "- Mint"]],
      ["under a heading an example above has the words of", ["## Kitchen", "```md", "## Herbs", "```", "- Mint", "- Cup"], (lines) => [...cups(lines), "## Herbs", "- Mint"]],
      ["to the same list of a new day below", ["# Monday", "## Shopping", "- Mint", "- Cup"], (lines) => [...cups(lines), "# Tuesday", "## Shopping", "- Mint"]],
      ["to the same list of a new day on top", ["# Monday", "## Shopping", "- Mint", "- Cup"], (lines) => ["# Tuesday", "## Shopping", "- Mint", ...cups(lines)]],
      ["under a heading it swapped with another", ["## Kitchen", "- Mint", "- Cup", "## Kitchen", "- Oil"], (lines) => ["## Kitchen", "- Oil", "## Kitchen", "- Mint", ...lines.slice(lines.indexOf("- Oil") + 1), "- Cups"]],
      ["under a heading with a space in front", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), " ## Herbs", "- Mint"]],
      ["under an underlined heading", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), "Herbs", "-----", "- Mint"]],
      ["within its list, beside a line it reworded", ["## Kitchen", "- Mint", "- Cup"], (lines) => [...cups(lines), "- Mint"]],
      ["from the end under a heading with a space in front", ["## Kitchen", "- Cup", "- Mint"], (lines) => [...lines, " ## Herbs", "- Mint"]],
      ["from the end under a heading with a space in front, beside a line it reworded", ["## Kitchen", "- Cup", "- Mint"], (lines) => [...cups(lines), " ## Herbs", "- Mint"]],
      ["from the end under an underlined heading", ["## Kitchen", "- Cup", "- Mint"], (lines) => [...cups(lines), "Herbs", "-----", "- Mint"]],
      ["alone under a heading with a space in front", ["## Kitchen", "- Mint"], (lines) => [...lines, " ## Herbs", "- Mint"]],
      ["alone under an underlined heading", ["## Kitchen", "- Mint"], (lines) => [...lines, "Herbs", "-----", "- Mint"]],
      ["with all below it under a heading with a space in front", ["## Kitchen", "- Cup", "- Mint", "- Oil"], (lines) => lines.flatMap((line) => (line === "- Oil" ? [" ## Herbs", "- Mint", line] : cups([line])))],
      ["with the line below it under a heading with a space in front", ["## Kitchen", "- Mint", "- Tea", "- Cup"], (lines) => [...cups(lines.filter((line) => line !== "- Tea")), " ## Herbs", "- Mint", "- Tea"]],
      ["with the line below it under an underlined heading", ["## Kitchen", "- Mint", "- Tea", "- Cup"], (lines) => [...cups(lines.filter((line) => line !== "- Tea")), "Herbs", "=====", "- Mint", "- Tea"]],
      ["under a new heading put above its underlined one", ["## Kitchen", "- Cup", "Herbs", "-----", "- Mint"], (lines) => [...lines.flatMap((line) => (line === "Herbs" ? ["## Market", line] : [line])), "- Mint"]],
    ])("keeps a line cut on one PC that another moved %s", (_, lines, move) => {
      for (const [cutter, mover] of [[0, 1], [1, 0]] as const) for (const late of [0, 1]) {
        const { all, save, send, meet, restart } = lives(3, -1);
        save(cutter, ...lines);
        send(cutter, mover);
        save(2, "- Bucket");
        send(2, mover);
        const cut = () => save(cutter, ...lines.filter((line) => line !== "- Mint"));
        if (!late) cut();
        save(mover, ...move(nonblankLines(read(all[mover]!)!).slice(1).filter((line) => line !== "- Mint")));
        if (late) cut();
        restart();
        const still = meet();
        expect(meet()).toEqual(still);
        for (const pc of all) expect(read(pc)).toContain("- Mint\n");
      }
    });

    it.each([
      ["an empty", "- Mint\n- Cup\n", "- Cups\n- Bucket\n## \n- Mint\n"],
      ["an underlined", "- Cup\n- Mint\n", "- Cups\nHerbs\n-----\n- Mint\n- Bucket\n"],
    ])("keeps a line cut on one PC that another moved under %s heading of a note that had none", (_, start, moved) => {
      for (const [cutter, mover] of [[0, 1], [1, 0]] as const) for (const late of [0, 1]) {
        const { all, send, meet, restart } = lives(3, -1);
        const save = (at: number, text: string) => {
          edit(all[at]!, text);
          sync(all[at]!);
        };
        save(cutter, start);
        send(cutter, mover);
        save(2, "- Bucket\n");
        send(2, mover);
        if (!late) save(cutter, "- Cup\n");
        save(mover, moved);
        if (late) save(cutter, "- Cup\n");
        restart();
        const still = meet();
        expect(meet()).toEqual(still);
        for (const pc of all) expect(read(pc)).toContain("- Mint\n");
      }
    });

    it("keeps a line another PC moved within its list when an old text with one new line comes in without it", () => {
      const { all, save, send, meet, restart } = lives(2, -1);
      save(0, "## Kitchen", "- Cup");
      send(0, 1);
      save(1, "## Kitchen", "- Mint", "- Cup");
      send(1, 0);
      save(0, "## Kitchen", "- Cup", "- Plate");
      save(1, "## Kitchen", "- Cups", "- Mint");
      restart();
      const still = meet();
      expect(meet()).toEqual(still);
      for (const pc of all) expect([read(pc), ...parked(pc)].join("\n")).toContain("- Mint\n");
    });

    it.each<[string, string, string, string[]]>([
      ["under a heading another only gave a new name", "Kitchen", "Cooking", ["## Kitchen"]],
      ["under an underlined heading another only gave a new name", "Kitchen", "Cooking", ["Kitchen", "-----"]],
      ["while another reworded one line beside it", "Oil", "Oils", ["## Kitchen"]],
      ["while another cut the list line above a row of dashes", "- Cup", "", ["- Cup", "---"]],
    ])("takes a line out that one PC cut %s", (_, word, other, above) => {
      const { all, save, send, meet } = lives(3, -1);
      save(0, ...above, "- Mint", "- Oil");
      send(0, 1);
      save(0, ...above, "- Oil");
      save(2, "- Bucket");
      send(2, 1);
      save(1, ...nonblankLines(read(all[1]!)!).slice(1).map((line) => line.replace(word, other)));
      meet();
      for (const pc of all) {
        expect(nonblankLines(read(pc)!)).not.toContain("- Mint");
        expect(parked(pc)).toEqual([]);
      }
    });

    it("sets no copy aside for a cut when the other copy's list is full but whole", () => {
      const { all, save, send, meet } = lives(2, -1);
      save(0, "- Keep", "- Mint");
      save(1, "- Lamp");
      send(0, 1);
      const lines = nonblankLines(read(all[1]!)!).slice(1);
      days("Desk", 32).forEach((_, day, desk) => save(1, ...lines, ...desk.slice(0, day + 1)));
      save(0, "- Keep");
      meet();
      for (const pc of all) {
        expect(nonblankLines(read(pc)!)).not.toContain("- Mint");
        expect(parked(pc)).toEqual([]);
      }
    });

    it("still ties two copies that share no text, only such a join before them", () => {
      const { all, save, send, meet } = lives(3, 1);
      save(1, "- Bread");
      save(0, "- Desk");
      send(0, 1);
      save(0, "- Desk", "- Dill");
      send(1, 0);
      save(1, ...nonblankLines(read(all[1]!)!).slice(1), "- Blue");
      save(2, "- Egg");
      send(2, 1);
      save(2, "- Egg", "- Elm");
      send(1, 2);
      send(0, 2);
      meet();
      for (const pc of all) {
        expect(nonblankLines(read(pc)!)).not.toContain("- Dill");
        expect(parked(pc)).toEqual([expect.stringContaining("- Dill\n")]);
      }
    });
  });

  it.each([2, 3])("takes out both copies of a line when one of %i PCs did so in two saves and another took out one", (count) => {
    const all = pcs(count);
    const [one, both] = all;
    seed("# Memory\n- ext 12\n- ext 12\n", ...all);
    edit(one!, "# Memory\n- desk\n- ext 12\n");
    sync(one!);
    for (const text of ["# Memory\n- ext 12\n", "# Memory\n"]) {
      edit(both!, text);
      sync(both!);
    }
    markTalked(one!.ledger, "bot-1", 9_000);
    settle(...all);
    for (const pc of all) expect(read(pc)).toBe("# Memory\n- desk\n");
  });

  it("advances its own version without marking a legacy owner when applying a losing tie cut", () => {
    const [a, b] = pcs();
    seed("pnpm\nincorrect deployment\n", a, b);
    edit(a, "pnpm\n");
    sync(a);
    edit(b, "pnpm\nincorrect deployment\nwork ready\n");
    markTalked(b.ledger, "bot-1", 9_000);
    sync(b);
    const beforeA = JSON.parse(capture(a)).files["MEMORY.md"].vv[a.ledger.device!];
    const beforeB = JSON.parse(capture(b)).files["MEMORY.md"].vv[a.ledger.device!] ?? 0;
    receive(b, a);
    sync(a);
    const published = JSON.parse(capture(a)).files["MEMORY.md"];
    expect(published.text).toBe("pnpm\nwork ready\n");
    expect(published.vv[a.ledger.device!]).toBeGreaterThan(Math.max(beforeA, beforeB));
    expect(published.by).toBeUndefined();
  });

  it.runIf(process.env.MEMORY_344).each([false, true])("converges a one-line concurrent cut with 1.0.344 without a spurious conflict copy (older wins %s)", async (olderWins) => {
    const old: typeof import("./memory-sync.ts") = await import(/* @vite-ignore */ process.env.MEMORY_344!);
    const [older, newer] = pcs();
    const syncOld = (pc: PC) => old.syncBotMemory(pc.folder, "bot-1", pc.workspace, pc.ledger, { host: pc.host });
    edit(older, "pnpm\nincorrect deployment\n");
    syncOld(older);
    receive(older, newer);
    sync(newer);
    if (olderWins) {
      edit(older, "pnpm\nincorrect deployment\nwork ready\n");
      old.markTalked(older.ledger, "bot-1", 9_000);
      edit(newer, "pnpm\n");
    } else {
      edit(older, "pnpm\n");
      edit(newer, "pnpm\nincorrect deployment\nwork ready\n");
      markTalked(newer.ledger, "bot-1", 9_000);
    }
    syncOld(older);
    sync(newer);
    for (let round = 0; round < 3; round++) {
      const snapOld = capture(older);
      const snapNew = capture(newer);
      receive(older, newer, snapOld);
      receive(newer, older, snapNew);
      syncOld(older);
      sync(newer);
    }
    for (const pc of [older, newer]) {
      expect(read(pc)).toBe("pnpm\nwork ready\n");
      expect(parked(pc)).toEqual([]);
    }
  });

  it.runIf(process.env.MEMORY_344).each([false, true])("converges large concurrent cuts with 1.0.344 in two rounds without cascading copies (older wins %s)", async (olderWins) => {
    const old: typeof import("./memory-sync.ts") = await import(/* @vite-ignore */ process.env.MEMORY_344!);
    const [older, newer] = pcs();
    const syncOld = (pc: PC) => old.syncBotMemory(pc.folder, "bot-1", pc.workspace, pc.ledger, { host: pc.host });
    const keep = ["# Memory", "- keep 1", "- keep 2"];
    const cutOld = Array.from({ length: 250 }, (_, i) => `- old cut ${i + 1}`);
    const cutNew = Array.from({ length: 200 }, (_, i) => `- new cut ${i + 1}`);
    const base = `${[...keep, ...cutOld, ...cutNew].join("\n")}\n`;
    const want = `${keep.join("\n")}\n`;
    edit(older, base);
    syncOld(older);
    receive(older, newer);
    sync(newer);
    edit(older, `${[...keep, ...cutNew].join("\n")}\n`);
    edit(newer, `${[...keep, ...cutOld].join("\n")}\n`);
    old.markTalked(older.ledger, "bot-1", olderWins ? 9_000 : 1_000);
    markTalked(newer.ledger, "bot-1", olderWins ? 1_000 : 9_000);
    syncOld(older);
    sync(newer);
    const exchange = () => {
      const snapOld = capture(older);
      const snapNew = capture(newer);
      receive(older, newer, snapOld);
      receive(newer, older, snapNew);
      syncOld(older);
      sync(newer);
    };
    // Initial tie round plus two follow-up rounds at most.
    for (let round = 0; round < 3; round++) exchange();
    for (const pc of [older, newer]) {
      expect(read(pc)).toBe(want);
      const names = existsSync(join(pc.workspace, "memory")) ? readdirSync(join(pc.workspace, "memory")) : [];
      expect(names.filter((name) => /\.conflict-.*\.conflict-/.test(name))).toEqual([]);
    }
    const snapBefore = [read(older), read(newer)];
    exchange();
    expect([read(older), read(newer)]).toEqual(snapBefore);
  });

  it("converges three same-version PCs through simultaneous small and large concurrent cuts", () => {
    for (const large of [false, true]) {
      for (const devices of [["111111111111", "222222222222", "333333333333"], ["222222222222", "333333333333", "111111111111"]] as const) {
        const [a, b, c] = pcs(3);
        [a, b, c].forEach((pc, i) => {
          pc.ledger.device = devices[i];
          pc.ledger.host = pc.host;
        });
        const keep = ["# Memory", "- keep 1", "- keep 2"];
        const cutA = Array.from({ length: large ? 250 : 1 }, (_, i) => `- a cut ${i + 1}`);
        const cutB = Array.from({ length: large ? 200 : 1 }, (_, i) => `- b cut ${i + 1}`);
        const base = `${[...keep, ...cutA, ...cutB].join("\n")}\n`;
        seed(base, a, b, c);
        edit(a, `${[...keep, ...cutB].join("\n")}\n`);
        edit(b, `${[...keep, ...cutA].join("\n")}\n`);
        edit(c, `${[...keep, ...cutA, ...cutB, "- third note"].join("\n")}\n`);
        markTalked(b.ledger, "bot-1", 9_000);
        markTalked(c.ledger, "bot-1", 1_000);
        for (const pc of [a, b, c]) sync(pc);
        for (let round = 0; round < 4; round++) {
          const snaps = [capture(a), capture(b), capture(c)];
          for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (i !== j) receive([a, b, c][i], [a, b, c][j], snaps[i]);
          for (const pc of [a, b, c]) sync(pc);
        }
        const label = `${large} ${devices.join(",")}`;
        expect(read(a), label).toBe(read(b));
        expect(read(c), label).toBe(read(b));
        const list = (pc: PC) => (existsSync(join(pc.workspace, "memory")) ? readdirSync(join(pc.workspace, "memory")).sort() : []);
        expect(list(a), label).toEqual(list(b));
        expect(list(c), label).toEqual(list(b));
        expect(list(b).filter((name) => /\.conflict-.*\.conflict-/.test(name)), label).toEqual([]);
      }
    }
  });

  it("skips a remote topic name too long for this PC without aborting the rest of the bot pass", () => {
    const [a, b] = pcs();
    edit(a, "before\n", "MEMORY.md");
    edit(a, "after\n", "memory/z-after.md");
    sync(a);
    const overlong = `memory/${"a".repeat(300)}.md`;
    const snapshot = JSON.parse(capture(a));
    snapshot.extra = { [overlong]: { vv: { [a.ledger.device!]: 10 }, at: 100, text: "too long\n" } };
    receive(a, b, JSON.stringify(snapshot));
    const results = sync(b);
    expect(results[overlong]).toBe("skipped");
    expect(results["MEMORY.md"]).toBe("pulled");
    expect(results["memory/z-after.md"]).toBe("pulled");
    expect(read(b, "MEMORY.md")).toBe("before\n");
    expect(read(b, "memory/z-after.md")).toBe("after\n");
    expect(capture(b)).not.toContain(overlong);
    const leftovers = existsSync(join(b.workspace, "memory")) ? readdirSync(join(b.workspace, "memory")).filter((name) => name.endsWith(".tmp")) : [];
    expect(leftovers).toEqual([]);
  });
});

describe("memory sync with a 1.0.345 PC", () => {
  const T = 1_800_000_000_000;
  const syncAt = (pc: PC, now: number, old = false) =>
    (old ? syncBotMemory345 : syncBotMemory)(pc.folder, "bot-1", pc.workspace, pc.ledger as never, { legacy: pc.legacy, host: pc.host, now });
  const swap = (a: PC, b: PC) => {
    receive(a, b);
    receive(b, a);
  };

  // which PC edits, and whether the deleting PC is the later one, so the older build's tie-break picks either side
  it.each([
    ["the new PC deletes, the older PC edits, the delete is later", "new", true],
    ["the new PC deletes, the older PC edits, the edit is later", "new", false],
    ["the older PC deletes, the new PC edits, the delete is later", "old", true],
    ["the older PC deletes, the new PC edits, the edit is later", "old", false],
  ] as const)("settles a note %s", (_, deleter, deleteLater) => {
    const [a, b] = pcs();
    const file = "memory/project-x.md";
    edit(a, "# Project X\n- first\n", file, T);
    syncAt(a, T);
    syncAt(b, T, true);
    swap(a, b);
    syncAt(a, T + 1_000);
    syncAt(b, T + 1_000, true);
    swap(a, b);
    syncAt(a, T + 2_000);
    syncAt(b, T + 2_000, true);
    expect(read(b, file)).toBe("# Project X\n- first\n");
    const [del, ed] = deleter === "new" ? [a, b] : [b, a];
    const [delAt, edAt] = deleteLater ? [T + 20_000, T + 10_000] : [T + 10_000, T + 20_000];
    edit(del, null, file);
    edit(ed, "# Project X\n- first\n- second\n", file, edAt);
    syncAt(del, delAt, del === b);
    syncAt(ed, edAt, ed === b);
    for (let round = 0; round < 4; round++) {
      swap(a, b);
      syncAt(a, T + 30_000 + round * 1_000);
      syncAt(b, T + 30_000 + round * 1_000, true);
    }
    expect(read(a, file)).toBe(read(b, file));
  });

  it("still takes an older PC's notes when one of its topics has a name this PC cannot hold", () => {
    const [mac, pc] = pcs();
    edit(mac, "# Plans\n- ship it\n", "memory/plans.md", T);
    syncAt(mac, T, true);
    // a Mac on 1.0.345 can hold and publish memory/aux.md; this PC cannot write it, but should not lose the rest
    const snapshot = JSON.parse(capture(mac));
    for (const name of ["memory/aux.md", "memory/Con.notes.md"]) snapshot.files[name] = { ...snapshot.files["memory/plans.md"], text: "# Aux\n" };
    receive(mac, pc, JSON.stringify(snapshot));
    syncAt(pc, T + 1_000);
    expect(read(pc, "memory/plans.md")).toBe("# Plans\n- ship it\n");
    expect(existsSync(join(pc.workspace, "memory", "aux.md"))).toBe(false);
  });
});

describe("memory sync of the rest list", () => {
  const FILE = "memory/resting.md";
  const line = (n: number): RestLine => ({ back: false, kind: "pick", id: `2026-11-0${n} 10:00`, mark: `0000000${n}`, text: `Color ${n}: blue`, why: "small-unused" });
  const list = (...nights: Array<[string, number, RestLine[], number?]>) => renderResting(nights.map(([runId, day, lines, undone]) => ({ runId, at: Date.UTC(2026, 11, day), lines, ...(undone ? { undoneAt: Date.UTC(2026, 11, undone) } : {}) })));
  const runs = (pc: PC) => parseResting(read(pc, FILE)!)!.map(({ runId, lines }) => [runId, lines.length]);

  it("retires only the note corrected offline when its rest meets the edit", () => {
    const [a, b] = pcs();
    const mint = "- Plate colour is mint";
    const before = `# Memory\n${mint}\n`;
    const after = "# Memory\n";
    const blue = before.replace("mint", "blue");
    seed(before, a, b);
    const note = (text: string): RestLine => ({ ...line(1), kind: "note", id: sha(text).slice(0, 8), text });
    edit(a, list(["first", 1, [note("- Likes tea")]], ["second", 2, [note(mint)]]), FILE);
    markTidied(a.ledger, "bot-1", before, after);
    edit(a, after);
    sync(a);
    edit(b, blue);
    sync(b);
    const stale = capture(a);
    settle(a, b);
    receive(a, b, stale);
    sync(b);
    for (const pc of [a, b]) {
      expect(read(pc)).toBe(blue);
      expect(restingItems(null, blue, parseResting(read(pc, FILE)!)!).map(({ text }) => text)).toEqual(["- Likes tea"]);
    }
  });

  describe("a note a night took out and another PC corrected", () => {
    const mint = "- Plate colour is mint";
    const before = `# Memory\n- Uses pnpm\n${mint}\n`;
    const after = "# Memory\n- Uses pnpm\n";
    const blue = before.replace("mint", "blue");
    const note: RestLine = { ...line(1), kind: "note", id: sha(mint).slice(0, 8), text: mint };
    const rests = (pc: PC) => restingItems(null, "", parseResting(read(pc, FILE)!)!).map(({ text }) => text);
    const night = (pc: PC, tidied = true) => {
      edit(pc, list(["first", 1, [note]]), FILE);
      if (tidied) markTidied(pc.ledger, "bot-1", before, after);
      edit(pc, after);
      sync(pc);
    };

    it("leaves the list when a PC with an older build joined the two first", () => {
      const [a, b] = pcs();
      const sync345 = () => syncBotMemory345(b.folder, "bot-1", b.workspace, b.ledger as never, { legacy: b.legacy, host: b.host });
      edit(a, before);
      sync(a);
      receive(a, b);
      sync345();
      receive(b, a);
      night(a);
      edit(b, blue);
      receive(a, b);
      sync345();
      expect(read(b)).toBe(blue);
      receive(b, a);
      sync(a);
      expect([read(a), rests(a)]).toEqual([blue, []]);
    });

    it("leaves the list when the night also brought a note back", () => {
      const [a, b] = pcs();
      seed(before, a, b);
      night(a, false);
      edit(b, blue);
      sync(b);
      settle(a, b);
      for (const pc of [a, b]) expect(rests(pc)).toEqual([]);
    });

    it("keeps resting when the other PC only changed something else, or tidied the same note", () => {
      const [a, b] = pcs();
      seed(before, a, b);
      night(a);
      settle(a, b);
      edit(a, `${after}- Lives in Lisbon\n`);
      edit(b, after.replace("pnpm", "yarn"));
      settle(a, b);
      for (const pc of [a, b]) expect(rests(pc)).toEqual([mint]);
      const [c, d] = pcs();
      seed(before, c, d);
      night(c);
      night(d);
      settle(c, d);
      for (const pc of [c, d]) expect(rests(pc)).toEqual([mint]);
    });
  });

  describe("a note a night or an Undo brought back while another PC wrote", () => {
    const [tea, desk, paper] = ["- Tea is mint", "- Desk is oak", "- Paper is cotton rag"] as const;
    type Night = [runId: string, day: number, lines: RestLine[], undone?: number];
    const note = (text: string, back = false): RestLine => ({ ...line(1), back, kind: "note", id: sha(text).slice(0, 8), text });
    const memory = (...lines: string[]) => `# Memory\n${lines.join("\n")}\n`;
    const first: Night = ["first", 1, [note(paper)]];
    const undone = ([runId, day, lines]: Night): Night => [runId, day, lines, 3];
    const save = (pc: PC, text: string, ...nights: Night[]) => {
      markTidied(pc.ledger, "bot-1", read(pc)!, text);
      edit(pc, text);
      edit(pc, list(...nights), FILE);
    };
    const start = (count: 2 | 3, order?: number[]) => {
      const all = pcs(count);
      order?.forEach((at, i) => { all[i]!.ledger.device = `0000000${at}-0000-4000-8000-000000000000`; });
      edit(all[0]!, memory(tea, desk));
      edit(all[0]!, list(first), FILE);
      for (const pc of all) sync(pc);
      settle(...all);
      return all;
    };
    const rests = (pc: PC) => restingItems(null, read(pc)!, parseResting(read(pc, FILE)!)!).map(({ text }) => text);
    const notes = (pc: PC) => read(pc)!.trimEnd().split("\n").slice(1).sort();

    it.each([["the PC that wrote", 1], ["the PC with the night", 0]])("is in MEMORY.md on both, beside the correction, when %s talked last", (_, talked) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      markTalked(all[talked]!.ledger, "bot-1", 9_000);
      save(a, memory(paper, desk), first, ["second", 2, [note(tea), note(paper, true)]]);
      edit(b, memory("- Tea is blue", desk, "- Chair is mesh"));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc), parked(pc)]).toEqual([["- Chair is mesh", desk, paper, "- Tea is blue"], [], []]);
    });

    it("moves over also when a PC with an older build settled the two first", () => {
      const [a, b] = pcs();
      const old = () => syncBotMemory345(b.folder, "bot-1", b.workspace, b.ledger as never, { legacy: b.legacy, host: b.host });
      edit(a, memory(tea, desk));
      edit(a, list(first), FILE);
      sync(a);
      receive(a, b);
      old();
      receive(b, a);
      sync(a);
      save(a, memory(tea, paper, desk), first, ["second", 2, [note(paper, true)]]);
      sync(a);
      edit(b, memory("- Tea is blue", desk));
      markTalked(b.ledger, "bot-1", 9_000);
      for (let round = 0; round < 3; round++) {
        receive(a, b);
        old();
        receive(b, a);
        sync(a);
      }
      for (const pc of [a, b]) expect(notes(pc)).toEqual([desk, paper, "- Tea is blue"]);
    });

    it.each([[[0, 1, 2]], [[0, 2, 1]], [[1, 0, 2]], [[1, 2, 0]], [[2, 0, 1]], [[2, 1, 0]]])("loses an Undo on a third PC to a correction, and keeps what else the Undo brought back, with the PCs read in order %j", (order) => {
      const all = start(3, order);
      const [a, b, c] = all as [PC, PC, PC];
      markTalked(c.ledger, "bot-1", 9_000);
      const second: Night = ["second", 2, [note(tea), note(desk)]];
      save(a, memory("- Lamp is brass"), first, second);
      settle(a, c);
      save(c, memory(tea, desk, "- Lamp is brass"), first, undone(second));
      edit(b, memory("- Tea is blue", desk, "- Chair is mesh"));
      settle(...all);
      for (const pc of all) {
        expect(notes(pc)).toEqual(expect.arrayContaining(["- Chair is mesh", desk, "- Tea is blue"]));
        expect(notes(pc)).not.toContain(tea);
        expect(rests(pc)).toEqual([paper]);
      }
    });

    it("counts an Undo as a tidy also before the night itself was synced", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      markTalked(a.ledger, "bot-1", 9_000);
      const second: Night = ["second", 2, [note(tea)]];
      save(a, memory(desk), first, second);
      save(a, memory(tea, desk), first, undone(second));
      edit(b, memory("- Tea is blue", desk));
      settle(a, b);
      for (const pc of all) expect([notes(pc), parked(pc)]).toEqual([[desk, "- Tea is blue"], []]);
    });

    it.each([["the PC with the Undo", 1], ["the PC with the night", 0]])("comes back by an Undo on a PC that has the night's list and not yet its MEMORY.md, when %s talked last", (_, talked) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      markTalked(all[talked]!.ledger, "bot-1", 9_000);
      const second: Night = ["second", 2, [note(tea)]];
      save(a, memory(desk), first, second);
      sync(a);
      edit(a, memory(desk, "- Lamp is brass"));
      edit(b, memory(tea, desk, "- Chair is mesh"));
      edit(b, list(first, undone(second)), FILE);
      settle(a, b);
      for (const pc of all) {
        expect(notes(pc)).toEqual(expect.arrayContaining([desk, tea]));
        expect(rests(pc)).toEqual([paper]);
      }
    });

    it("keeps resting when an older build took over the night's cuts beside its own edit", () => {
      const all = start(3, [2, 1, 0]);
      const [a, b, c] = all as [PC, PC, PC];
      const old = () => syncBotMemory345(b.folder, "bot-1", b.workspace, b.ledger as never, { legacy: b.legacy, host: b.host });
      markTalked(b.ledger, "bot-1", 9_000);
      edit(a, memory(tea, desk, "- Lamp is brass"));
      settle(a, c);
      save(a, memory(desk, "- Lamp is brass"), first, ["second", 2, [note(tea)]]);
      sync(a);
      edit(b, memory(tea, desk, "- Chair is mesh"));
      old();
      receive(a, b);
      old();
      settle(a, c);
      edit(c, memory(desk, "- Lamp is steel"));
      for (let round = 0; round < 4; round++) {
        for (const from of all) for (const to of all) if (from !== to) receive(from, to);
        sync(a);
        old();
        sync(c);
      }
      for (const pc of [a, c]) expect([...notes(pc), ...rests(pc)]).toContain(tea);
    });

    const startOlder = (): [PC, PC, () => void] => {
      const [a, b] = pcs();
      const old = () => syncBotMemory345(b.folder, "bot-1", b.workspace, b.ledger as never, { legacy: b.legacy, host: b.host });
      edit(a, memory(tea, desk));
      edit(a, list(first), FILE);
      sync(a);
      receive(a, b);
      old();
      receive(b, a);
      sync(a);
      return [a, b, old];
    };

    it.each([["an Undo", true, true], ["an Undo", true, false], ["Auto Notes switched off", false, true], ["Auto Notes switched off", false, false]])("loads again by %s beside the edit of a PC with an older build (Undo %s, the older one reads first %s)", (_, undo, olderFirst) => {
      const [a, b, old] = startOlder();
      const second: Night = ["second", 2, [note(tea)]];
      save(a, memory(desk), first, second);
      sync(a);
      receive(a, b);
      old();
      expect(notes(b)).toEqual([desk]);
      edit(b, memory("- Desk is walnut"));
      old();
      save(a, memory(tea, desk), first, ...(undo ? [undone(second)] : [second, ["third", 3, [note(tea, true)]] as Night]));
      if (olderFirst) {
        sync(a);
        receive(a, b);
        old();
      }
      for (let round = 0; round < 4; round++) {
        receive(b, a);
        sync(a);
        receive(a, b);
        old();
      }
      for (const pc of [a, b]) expect(notes(pc)).toEqual(["- Desk is walnut", tea]);
      expect([rests(a)]).toEqual([[paper]]);
    });

    it.each([["an Undo", true], ["Auto Notes switched off", false]])("loads or rests after %s when an older build passed on the night's cuts another PC had taken over", (_, undo) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const second: Night = ["second", 2, [note(tea)]];
      markTalked(b.ledger, "bot-1", 9_000);
      edit(b, memory(tea, "- Desk is walnut"));
      sync(b);
      edit(a, memory(desk));
      edit(a, list(first, second), FILE);
      sync(a);
      receive(a, b);
      sync(b);
      expect(notes(b)).toEqual(["- Desk is walnut"]);
      const passed = JSON.parse(capture(b));
      delete passed.rest;
      expect(passed.files["MEMORY.md"].edits.at(-1).tie).toBe(true);
      for (const each of passed.files["MEMORY.md"].edits) delete each.tie;
      save(a, memory(tea, desk), first, ...(undo ? [undone(second)] : [second, ["third", 3, [note(tea, true)]] as Night]));
      receive(b, a, JSON.stringify(passed));
      sync(a);
      settle(a, b);
      for (const pc of all) {
        expect(notes(pc)).toContain("- Desk is walnut");
        expect([...notes(pc), ...rests(pc)]).toContain(tea);
      }
      expect(notes(a)).toEqual(notes(b));
    });

    it("stays gone when a person takes it out on a PC with an older build after it came back", () => {
      const [a, b, old] = startOlder();
      const second: Night = ["second", 2, [note(tea)]];
      save(a, memory(desk), first, second);
      sync(a);
      receive(a, b);
      old();
      save(a, memory(tea, desk), first, second, ["third", 3, [note(tea, true)]]);
      sync(a);
      receive(a, b);
      old();
      expect(notes(b)).toEqual([desk, tea]);
      edit(b, memory(desk));
      for (let round = 0; round < 3; round++) {
        old();
        receive(b, a);
        sync(a);
        receive(a, b);
      }
      expect([notes(a), notes(b), rests(a)]).toEqual([[desk], [desk], [paper]]);
    });

    it("rests again when it should load and is in neither file, with the same row on both PCs", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const second: Night = ["second", 2, [note(tea)]];
      save(a, memory(desk), first, second);
      settle(a, b);
      edit(a, list(first, second, ["third", 3, [note(tea, true)]]), FILE);
      settle(a, b);
      const healed = read(a, FILE)!;
      for (const pc of all) expect([notes(pc), rests(pc), read(pc, FILE)]).toEqual([[desk], [paper, tea], healed]);
      expect(parseResting(healed)!.filter(isNight).map(({ runId }) => runId)).toEqual(["first", "second", "third"]);
      settle(a, b);
      for (const pc of all) expect(read(pc, FILE)).toBe(healed);
    });

    it.each(["once", "again after an Undo of its first return", "by an Undo of its night after one of its return"])("stays gone when a person takes it out after it came back %s", (how) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const second: Night = ["second", 2, [note(tea)]];
      const third: Night = ["third", 3, [note(tea, true)]];
      save(a, memory(desk), first, second);
      settle(a, b);
      save(a, memory(desk, tea), first, second, third);
      settle(a, b);
      if (how !== "once") {
        save(a, memory(desk), first, second, undone(third));
        settle(a, b);
        if (how.startsWith("again")) save(a, memory(desk, tea), first, second, undone(third), ["fourth", 4, [note(tea, true)]]);
        else save(a, memory(desk, tea), first, undone(second), undone(third));
        settle(a, b);
      }
      edit(b, memory(desk));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([[desk], [paper]]);
    });

    it.each([["for the first time", false], ["again after it came back", true]])("stays corrected when another PC's night took it out %s at the same moment", (_, again) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const earlier: Night[] = again ? [first, ["second", 2, [note(tea)]], ["third", 3, [note(tea, true)]]] : [first];
      if (again) {
        save(a, memory(desk), ...earlier.slice(0, 2));
        settle(a, b);
        save(a, memory(tea, desk), ...earlier);
        settle(a, b);
      }
      save(a, memory(desk), ...earlier, ["fourth", 4, [note(tea)]]);
      sync(a);
      edit(b, memory("- Tea is blue", desk));
      receive(a, b);
      settle(b, a);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([[desk, "- Tea is blue"], [paper]]);
    });

    it.each([["- Travel: train to Willow Park", "it"], ["- Train to Willow Park", "it"], ["- Travel: train to Willow Park", "the overflow file"]])("is in one of the two places after three PCs met, beside %s in %s", (train, place) => {
      const all = start(3);
      const [a, b, c] = all as [PC, PC, PC];
      const ferry = "- Travel: ferry to Pine Island";
      const beside = place === "it" ? train : desk;
      if (beside === desk) edit(a, `${train}\n`, "memory/auto-notes-overflow.md");
      edit(a, memory(ferry, beside));
      settle(...all);
      save(a, memory(beside), first, ["second", 2, [note(ferry)]]);
      sync(a);
      edit(b, memory(ferry, beside, paper));
      markTalked(b.ledger, "bot-1", 9_000);
      receive(a, b);
      sync(b);
      edit(a, memory(beside, "- Chair is mesh"));
      sync(a);
      receive(a, c);
      receive(b, c);
      sync(c);
      receive(b, a);
      receive(a, b);
      settle(...all);
      for (const pc of all) expect([...notes(pc), ...rests(pc)].filter((text) => text === ferry)).toEqual([ferry]);
    });

    it.each([["corrects it", ["- Tea is blue", desk]], ["takes it out", [desk]]])("stays gone when a person %s before its return was synced", (_, written) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const second: Night = ["second", 2, [note(tea)]];
      const third: Night = ["third", 3, [note(tea, true)]];
      save(a, memory(desk), first, second);
      settle(a, b);
      save(a, memory(tea, desk), first, second, third);
      edit(a, memory(...written));
      save(a, memory(...written, paper), first, second, third, ["fourth", 4, [note(paper, true)]]);
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([[...written, paper].sort(), []]);
    });

    it.each([
      ["deletes just it", "takes it out", false, [memory(desk)]],
      ["clears all notes", "takes it out", false, [""]],
      ["clears all notes and writes a new one", "takes it out", false, ["", memory("- Lamp is brass")]],
      ["deletes just it", "took it out and brought it back", true, [memory(desk)]],
      ["clears all notes and writes a new one", "took it out and brought it back", true, ["", memory("- Lamp is brass")]],
    ])("stays gone when a person %s while another PC's night %s", (_, __, again, texts) => {
      for (const readsFirst of ["neither", "the person's PC", "the other PC"]) {
        const all = start(2);
        const [a, b] = all as [PC, PC];
        const second: Night = ["second", 2, [note(tea)]];
        save(a, memory(desk), first, second);
        sync(a);
        if (again) save(a, memory(tea, desk), first, second, ["third", 3, [note(tea, true)]]);
        sync(a);
        edit(b, texts[0]!);
        if (readsFirst === "the person's PC") receive(a, b);
        sync(b);
        for (const text of texts.slice(1)) edit(b, text);
        sync(b);
        if (readsFirst === "the other PC") receive(b, a);
        settle(a, b);
        edit(b, memory("- Chair is mesh"));
        settle(a, b);
        for (const pc of all) expect([readsFirst, notes(pc), rests(pc)]).toEqual([readsFirst, ["- Chair is mesh"], [paper]]);
      }
    });

    it.each([["took it out", false], ["took it out and brought it back", true]])("stays corrected beside a night of the same PC when another PC's night %s", (_, again) => {
      for (const readsFirst of ["neither", "the person's PC", "the other PC"]) {
        const all = start(2);
        const [a, b] = all as [PC, PC];
        const nights: Night[] = [first, ["second", 2, [note(tea)]], ["third", 3, [note(tea, true)]]];
        save(a, memory(desk), ...nights.slice(0, 2));
        sync(a);
        if (again) save(a, memory(tea, desk), ...nights);
        sync(a);
        edit(b, memory(tea, desk, "- Chair is mesh"));
        sync(b);
        edit(b, memory("- Tea is blue", desk, "- Chair is mesh"));
        save(b, memory("- Tea is blue", "- Chair is mesh"), first, ["fourth", 4, [note(desk)]]);
        if (readsFirst === "the person's PC") receive(a, b);
        sync(b);
        if (readsFirst === "the other PC") receive(b, a);
        settle(a, b);
        for (const pc of all) expect([readsFirst, notes(pc), rests(pc).sort()]).toEqual([readsFirst, ["- Chair is mesh", "- Tea is blue"], [desk, paper].sort()]);
      }
    });

    it.each([["one PC", 1], ["both PCs", 2]])("rests on both PCs when a person on %s took it out and wrote it down again before either night", (_, count) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      for (const pc of [b, a].slice(0, count)) {
        for (const lines of [[desk], [desk, tea]]) {
          edit(pc, memory(...lines));
          sync(pc);
        }
      }
      for (const pc of all) {
        save(pc, memory(desk), first, ["second", 2, [note(tea)]]);
        sync(pc);
      }
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc).sort()]).toEqual([[desk], [paper, tea].sort()]);
    });

    it.each([["took it out", memory(desk)], ["cleared all notes", ""]])("stays a note when a person %s and wrote it down again while another PC's night took it out", (_, text) => {
      for (const [last, readsFirst] of [[0, "neither"], [1, "neither"], [0, "the person's PC"], [0, "the other PC"]] as const) {
        const all = start(2);
        const [a, b] = all as [PC, PC];
        save(a, memory(desk), first, ["second", 2, [note(tea)]]);
        sync(a);
        for (const each of [text, memory(tea, desk)]) {
          edit(b, each);
          sync(b);
        }
        edit(a, memory(desk, "- Lamp is brass"));
        markTalked(all[last]!.ledger, "bot-1", 9_000);
        if (readsFirst === "the person's PC") receive(a, b);
        sync(b);
        if (readsFirst === "the other PC") receive(b, a);
        settle(a, b);
        for (const pc of all) expect([...notes(pc), ...rests(pc)].filter((each) => each === tea)).toEqual([tea]);
        expect(notes(a)).toEqual(notes(b));
      }
    });

    it("stays gone when a person clears all notes after it came back", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const nights: Night[] = [first, ["second", 2, [note(tea)]], ["third", 3, [note(tea, true)]]];
      save(a, memory(desk), ...nights.slice(0, 2));
      settle(a, b);
      save(a, memory(tea, desk), ...nights);
      settle(a, b);
      edit(b, "");
      settle(a, b);
      edit(b, memory("- Tea is blue"));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([["- Tea is blue"], [paper]]);
    });

    it.each(["the PC that wrote", "the PC with the night", "both"])("stays corrected by the second edit made while apart, read first by %s", (who) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const nights: Night[] = [first, ["second", 2, [note(tea)]], ["third", 3, [note(tea, true)]]];
      save(a, memory(desk), ...nights.slice(0, 2));
      sync(a);
      save(a, memory(tea, desk), ...nights);
      sync(a);
      edit(b, memory(tea, "- Desk is pine"));
      sync(b);
      edit(b, memory("- Tea is blue", "- Desk is pine"));
      if (who === "the PC that wrote") receive(a, b);
      sync(b);
      if (who === "the PC with the night") {
        receive(b, a);
        sync(a);
      }
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([["- Desk is pine", "- Tea is blue"], [paper]]);
    });

    it.each(["the PC that wrote", "the PC with the return", "both"])("stays corrected by the second edit made while apart, a time in it, read first by %s", (who) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const [early, late] = ["- Ferry:09:15", "- Ferry:09:45"];
      edit(a, memory(early, desk));
      settle(a, b);
      const nights: Night[] = [first, ["second", 2, [note(early)]], ["third", 3, [note(early, true)]]];
      save(a, memory(desk), ...nights.slice(0, 2));
      settle(a, b);
      save(a, memory(early, desk), ...nights);
      settle(a, b);
      save(a, memory(desk), ...nights, ["fourth", 4, [note(early)]]);
      sync(a);
      save(a, memory(early, desk), ...nights, ["fourth", 4, [note(early)]], ["fifth", 5, [note(early, true)]]);
      sync(a);
      edit(b, memory(early, "- Desk is pine"));
      sync(b);
      edit(b, memory(late, "- Desk is pine"));
      if (who === "the PC that wrote") receive(a, b);
      sync(b);
      if (who === "the PC with the return") {
        receive(b, a);
        sync(a);
      }
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([["- Desk is pine", late], [paper]]);
    });

    it.each([["the same words", "", "the PC that wrote it"], ["a date", " (noted 2026-12-20)", "the PC that wrote it"], ["the same words", "", "the other PC"], ["a date", " (noted 2026-12-20)", "the other PC"]])("stays corrected when it was written down again with %s%s while it rested, by %s", (_, stamp, who) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      save(a, memory(desk), first, ["second", 2, [note(tea)]]);
      settle(a, b);
      edit(a, memory(`${tea}${stamp}`, desk));
      settle(a, b);
      for (const pc of all) expect(notes(pc)).toEqual([desk, `${tea}${stamp}`]);
      edit(who === "the other PC" ? b : a, memory("- Tea is blue", desk));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([[desk, "- Tea is blue"], [paper]]);
    });

    it.each([["the PC with the night has edits of its own around it", false], ["a tie carried the correction into a third PC's copy", true]])("stays corrected offline although %s", (_, tie) => {
      const all = start(3);
      const [a, b, c] = all as [PC, PC, PC];
      edit(a, memory(tea, desk, "- Chair is mesh"));
      sync(a);
      save(a, memory(desk, "- Chair is mesh"), first, ["second", 2, [note(tea)]]);
      sync(a);
      edit(a, memory(desk, "- Chair is mesh", "- Lamp is brass"));
      sync(a);
      edit(b, memory("- Tea is blue", desk));
      sync(b);
      if (tie) {
        edit(c, memory(tea, "- Desk is pine"));
        markTalked(c.ledger, "bot-1", 9_000);
        sync(c);
        receive(c, b);
        sync(b);
        expect(notes(b)).toEqual(["- Desk is pine"]);
      }
      settle(a, b);
      settle(...all);
      for (const pc of all) expect(rests(pc)).toEqual([paper]);
    });

    it("rests when a night takes it out beside a person's edit", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      save(a, memory(desk), first, ["second", 2, [note(tea)]]);
      edit(a, memory("- Desk is pine"));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc)]).toEqual([["- Desk is pine"], [paper, tea].sort()]);
    });

    it("still loads when its return was told twice", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const nights: Night[] = [first, ["second", 2, [note(tea)]], ["third", 3, [note(tea, true)]]];
      save(a, memory(desk), ...nights.slice(0, 2));
      settle(a, b);
      save(a, memory(tea, desk), ...nights);
      markTidied(a.ledger, "bot-1", memory(desk), memory(tea, desk));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc), runs(pc).map(([runId]) => runId)]).toEqual([[desk, tea], [paper], ["first", "second", "third"]]);
    });

    it.each(["a later night", "an Undo of its return"])("rests again by %s before its return was synced", (what) => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      const second: Night = ["second", 2, [note(tea)]];
      const third: Night = ["third", 3, [note(tea, true)]];
      save(a, memory(desk), first, second);
      settle(a, b);
      save(a, memory(tea, desk), first, second, third);
      save(a, memory(desk), first, second, ...(what === "a later night" ? [third, ["fourth", 4, [note(tea)]] satisfies Night] : [["third", 3, [note(tea, true)], 4] satisfies Night]));
      settle(a, b);
      for (const pc of all) expect([notes(pc), rests(pc).sort()]).toEqual([[desk], [paper, tea]]);
    });

    it.each([[[0, 1, 2]], [[1, 2, 0]], [[2, 1, 0]]])("no longer rests when another PC's edit kept it in MEMORY.md, with the PCs read in order %j", (order) => {
      const all = start(3, order);
      const [a, b] = all as [PC, PC, PC];
      save(a, memory(desk), first, ["second", 2, [note(tea)]]);
      edit(b, memory(tea, desk, "- Chair is mesh"));
      settle(...all);
      for (const pc of all) {
        expect(notes(pc)).toEqual(["- Chair is mesh", desk, tea]);
        expect(restingItems(null, "", parseResting(read(pc, FILE)!)!).map(({ text }) => text)).toEqual([paper]);
      }
    });

    it("hands over a line the other PC never held when the tidied copy gives way", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      save(a, memory(desk, "- Lamp is brass"), first, ["second", 2, [note(tea)]]);
      edit(b, memory(tea, desk, "- Chair is mesh"));
      settle(a, b);
      for (const pc of all) expect(notes(pc)).toEqual(expect.arrayContaining(["- Chair is mesh", desk, "- Lamp is brass"]));
    });

    it("stays out when the PC that wrote took it out itself", () => {
      const all = start(2);
      const [a, b] = all as [PC, PC];
      save(a, memory(tea, desk, paper), first, ["second", 2, [note(paper, true)]]);
      settle(a, b);
      edit(b, memory(tea, desk));
      save(a, memory(desk, paper), first, ["second", 2, [note(paper, true)]], ["third", 3, [note(tea)]]);
      settle(a, b);
      for (const pc of all) expect(notes(pc)).toEqual([desk, tea]);
    });
  });

  it("carries the list to the other PC and joins two nights written at once", () => {
    const [a, b] = pcs();
    seed("- Uses pnpm\n", a, b);
    edit(a, list(["aaaa1111", 1, [line(1), line(2)]]), FILE);
    settle(a, b);
    expect(read(b, FILE)).toBe(read(a, FILE));
    edit(a, list(["aaaa1111", 1, [line(1), line(2)]], ["bbbb2222", 2, [line(3)]]), FILE);
    edit(b, list(["aaaa1111", 1, [line(1), line(2)]], ["cccc3333", 3, [line(4), line(5)]]), FILE);
    settle(a, b);
    for (const pc of [a, b]) {
      expect(runs(pc)).toEqual([["aaaa1111", 2], ["bbbb2222", 1], ["cccc3333", 2]]);
      expect(parked(pc)).toEqual([]);
    }
  });

  it("keeps the list when one PC deleted it while the other added a night", () => {
    const [a, b] = pcs();
    seed("- Uses pnpm\n", a, b);
    edit(a, list(["aaaa1111", 1, [line(1)]]), FILE);
    settle(a, b);
    edit(a, null, FILE);
    edit(b, list(["aaaa1111", 1, [line(1)]], ["bbbb2222", 2, [line(2)]]), FILE);
    settle(a, b);
    for (const pc of [a, b]) expect(runs(pc)).toEqual([["aaaa1111", 1], ["bbbb2222", 1]]);
  });

  it("never reaches an older build's PC, which still takes every other note", () => {
    const [a, b] = pcs();
    edit(a, "- Uses pnpm\n");
    edit(a, "plan\n", "memory/plan.md");
    edit(a, list(["aaaa1111", 1, [line(1)]]), FILE);
    edit(a, "torn", "memory/resting.conflict-1234abcd.md");
    sync(a);
    const sync345 = () => syncBotMemory345(b.folder, "bot-1", b.workspace, b.ledger as never, { legacy: b.legacy, host: b.host });
    sync345();
    receive(a, b);
    sync345();
    receive(b, a);
    sync(a);
    expect(read(b, "memory/plan.md")).toBe("plan\n");
    expect(readdirSync(join(b.workspace, "memory"))).toEqual(["plan.md"]);
    expect(runs(a)).toEqual([["aaaa1111", 1]]);
  });
});
