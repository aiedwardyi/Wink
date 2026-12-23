import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DREAMED_FILE, DREAMED_HEAD, dreamedEntry, markUndone } from "./dream-archive.ts";
import { ensureMemorySyncDevice, isSyncedFile, markTalked, markTidied, memorySyncDir, pinMemoryJobOwner, syncBotMemory, tidiesHere, type LegacyMemoryLedger, type MemorySyncLedger } from "./memory-sync.ts";
import { listMemoryTopics, MEMORY_SEED, memoryHealth, memorySystemPrompt, readMemoryTopic, workspaceDir } from "./workspace.ts";
import { applyPicks, currentPicks, parseTimeline } from "./picks.ts";
import { syncBotMemory as syncBotMemory345 } from "./testing/memory-sync-1.0.345.ts";

const roots: string[] = [];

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

  it.each(["its own run", "an undo", "a hand edit"])("keeps a line one PC dreamed into the archive when the other PC's copy has %s", (variant) => {
    const [a, b] = pcs();
    const at = new Date(2026, 10, 19, 12).getTime();
    const before = "# Memory\n\n- Keeps tea in the blue tin\n- Dentist on 11-02 at 3pm\n";
    const after = "# Memory\n\n- Keeps tea in the blue tin\n";
    const archive = `${DREAMED_HEAD}\n${dreamedEntry("old", [{ at: 3, text: "- Lives in Busan", by: "", why: "replaced" }], at)}\n`;
    edit(a, before);
    edit(a, archive, DREAMED_FILE);
    settle(a, b);
    edit(a, after);
    markTidied(a.ledger, "bot-1", before, after);
    edit(a, `${archive}\n${dreamedEntry("night", [{ at: 3, text: "- Dentist on 11-02 at 3pm", by: "", why: "expired" }], at)}\n`, DREAMED_FILE);
    sync(a);
    const theirs = variant === "its own run"
      ? `${archive}\n${dreamedEntry("other", [{ at: 2, text: "- Likes green tea", by: "", why: "duplicate" }], at)}\n`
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

  it.each([["deletes", null], ["empties", ""]] as const)("keeps a line one PC dreamed when the PC the user last messaged %s its older archive", (_, gone) => {
    const [a, b] = pcs();
    const at = new Date(2026, 10, 19, 12).getTime();
    const archive = `${DREAMED_HEAD}\n${dreamedEntry("old", [{ at: 3, text: "- Lives in Busan", by: "", why: "replaced" }], at)}\n`;
    edit(a, "# Memory\n\n- Keeps tea in the blue tin\n");
    edit(a, archive, DREAMED_FILE);
    settle(a, b);
    edit(a, `${archive}\n${dreamedEntry("night", [{ at: 3, text: "- Opaline kestrel parcels go to Alverton", by: "", why: "expired" }], at)}\n`, DREAMED_FILE);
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
