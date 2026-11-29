import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { DREAMED_HEAD, dreamedEntry } from "./dream-archive.ts";
import { claimFlags, copiesNotice, replacedLines } from "./memory-claims.ts";
import { createMemoryHealthCheck } from "./memory-health.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { readMemorySnapshots, syncBotMemory, type LegacyMemoryLedger, type MemorySyncLedger } from "./memory-sync.ts";
import { ensureWorkspace, memoryHealth, workspaceDir } from "./workspace.ts";

// The memory check's edge cases: profile facts, quoted examples, clause scope, sync pulls, recurrence. Synthetic text only.
const NOW = new Date(2026, 10, 29, 9).getTime();
const S1 = { sessionId: "s1" };

const flagged = (line: string) => claimFlags(`- ${line}`).length > 0;

describe("claim check", () => {
  const QUIET = [
    "Prefers live jazz recordings over studio albums.",
    "Owner prefers privacy when a meeting is live.",
    "An early riser, she is up before sunrise most weekdays.",
    "The owner's apartment was built in 1984.",
    "His parents were married before the two towns were merged in 1978.",
    "Her first novel was published when she was nineteen.",
    "Last winter she merged two playlists for the commute.",
    "Workshop quote: “the lighthouse page is live” was the example sentence.",
    "Copy sample: 'The portal is up' is the placeholder for the translator.",
    "Keep the literal label “Release exists” for the glossary.",
    "좋아하는 공연은 라이브 재즈이고 좌석은 통로 쪽이다.",
    "메모: 그는 ‘the newsletter is live’라는 문장을 번역 연습에 사용한다.",
    "Only tell support after verifying whether the kiosk is up.",
    "Any notes about the draft folders belong in memory/drafts.md.",
    "The rough wireframe exists under drafts/wireframe/index.html.",
    "The kiosk is live at https://kiosk.example.org/pilot.",
    "Both diagrams are published at https://draw.example.org/overview.",
    "The theme change was merged in PR #482.",
    "The profile template exists in config/profile.json.",
    "The sample room is public; unchecked.",
    "User says the lighthouse site is up.",
    "The release checklist lives in memory/runbook.md; read before cutting a version.",
    "Her notebook was built by hand during art school.",
    "The paint is up to the owner's standard.",
  ];

  it.each(QUIET)("stays quiet on %s", (line) => {
    expect(flagged(line)).toBe(false);
  });

  const CONTROLS: Array<[string, boolean]> = [
    ["The pilot site is live; the old site's FAQ is at https://old.example.org/faq.", true],
    ["The pilot site is live, but the old site's FAQ is at https://old.example.org/faq.", true],
    ["The pilot site is live at https://pilot.example.org.", false],
    ["The sailboat diagram exists in memory/diagram.md.", true],
    ["The sailboat diagram exists in memory/maps/diagram.md.", true],
    ["The pilot site is public in drafts/pilot/index.html.", true],
    ["User says the trial may slip; the pilot site is live.", true],
    ["The pilot site is live; open https://pilot.example.org for the pilot.", true],
  ];

  it.each(CONTROLS)("counts where and who-said only in the claim's own clause: %s", (line, expected) => {
    expect(flagged(line)).toBe(expected);
  });

  it("names the clause that has no where, not the one that has it", () => {
    expect(claimFlags("- User says the trial may slip; the pilot site is live.").map((flag) => flag.claim)).toEqual(["the pilot site is live."]);
  });

  it("still flags a bare claim next to a profile fact or a quoted example", () => {
    expect(flagged("She is up early; the docs page is live.")).toBe(true);
    expect(flagged("Sample 'the page is up' aside, the signup form is deployed.")).toBe(true);
  });
});

const BEFORE = "- Harbor lantern battery: use amber packs for overnight shifts.";
const AFTER = "- Harbor lantern battery: use violet packs for overnight shifts.";
const COPY = "# Workshop\n- For overnight shifts the harbor lantern battery takes amber packs.\n";
const KEEP = "- Read memory/workshop.md before choosing harbor equipment.";
const OTHER = "- The crew prefers tea at breakfast.";
const ADDED = "- Harbor lantern inspection: photograph cracked lenses during overnight shifts.";
const GATE = "- Ferry boarding gate: use the north entrance on weekdays.";
const FERRY = "# Ferry\n- On weekdays the ferry boarding gate uses the north entrance.\n";
const CLAIM = "- The compass catalog is live.";

let bots = 0;
function bot(memory: string[], side: Record<string, string> = {}) {
  const botId = `gate-${++bots}`;
  ensureWorkspace(botId);
  const fixture = {
    botId,
    write: (lines: string[]) => writeFileSync(join(workspaceDir(botId), "MEMORY.md"), `${lines.join("\n")}\n`),
    side: (name: string, text: string) => {
      const file = join(workspaceDir(botId), "memory", ...name.split("/"));
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, text);
    },
    lookup: createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, now: () => NOW }),
  };
  fixture.write(memory);
  for (const [name, text] of Object.entries(side)) fixture.side(name, text);
  rmSync(join(DATA_DIR, "lookup-bots.json"), { force: true });
  const check = createMemoryHealthCheck({ health: memoryHealth, dropped: () => undefined, copies: (id, replaced) => fixture.lookup.copies(id, replaced), now: () => NOW });
  return { ...fixture, check };
}
type Bot = ReturnType<typeof bot>;

function hashes(botId: string) {
  const out = new Map<string, string>();
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else out.set(`${prefix}${entry.name}`, createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(workspaceDir(botId), "");
  return out;
}

// every check reads only: each file is byte-equal before and after
async function checked<T>(botId: string, run: () => T | Promise<T>): Promise<T> {
  const before = hashes(botId);
  const result = await run();
  expect(hashes(botId)).toEqual(before);
  return result;
}

async function boot(fixture: Bot) {
  await checked(fixture.botId, () => fixture.lookup.refresh(fixture.botId));
  await checked(fixture.botId, () => fixture.check.refresh(fixture.botId));
  return fixture;
}

// the server's settle order: lookup rebuild first, then the memory check, neither awaited by dispatch
async function settle(fixture: Bot) {
  await checked(fixture.botId, async () => {
    const index = fixture.lookup.settled(fixture.botId, "t1", S1);
    await fixture.check.settled(fixture.botId, "t1", S1);
    await index;
  });
}

// what dispatch does: wait out a build the lookup still owes, then take
async function take(fixture: Bot) {
  return checked(fixture.botId, async () => {
    const owed = fixture.lookup.ready(fixture.botId);
    if (owed) await owed;
    return fixture.check.take(fixture.botId, "t1", S1);
  });
}

const refs = (notice: string) => [...notice.matchAll(/memory\/[^\s(]+\.md:\d+/g)].map((match) => match[0]);

async function edit(start: string[], finish: string[], side: Record<string, string>, extra?: (fixture: Bot) => void) {
  const fixture = await boot(bot(start, side));
  await take(fixture);
  extra?.(fixture);
  fixture.write(finish);
  await settle(fixture);
  return take(fixture);
}

const archived = DREAMED_HEAD + "\n" + dreamedEntry("synthetic-run", [{ at: 1, text: BEFORE, by: "dreaming", why: "expired" }], NOW);

describe("copy check", () => {
  it("names the copy a replaced line left behind", async () => {
    expect(refs(await edit([KEEP, BEFORE, OTHER], [KEEP, AFTER, OTHER], { "workshop.md": COPY }))).toEqual(["memory/workshop.md:2"]);
  });

  it("names the copy when a sync pull brings both the fixed line and the old side file", async () => {
    const shared = join(DATA_DIR, `gate-drive-${bots}`);
    mkdirSync(shared, { recursive: true });
    const syncId = `gate-pair-${bots}`;
    const clean = { "workshop.md": "# Workshop\n- Use a cotton cloth for the lenses.\n" };
    const peer = (fixture: Bot) => {
      const ledger: MemorySyncLedger = { bots: {} };
      const legacy: LegacyMemoryLedger = {};
      return { fixture, ledger, legacy };
    };
    type Peer = ReturnType<typeof peer>;
    const sync = async ({ fixture, ledger, legacy }: Peer) =>
      syncBotMemory(shared, syncId, workspaceDir(fixture.botId), ledger, { host: fixture.botId, legacy, snapshots: await readMemorySnapshots(shared, syncId) });
    const sender = peer(bot([KEEP, BEFORE, OTHER], clean));
    const receiver = peer(bot([KEEP, BEFORE, OTHER], clean));
    await sync(sender);
    await sync(receiver);
    await sync(sender);
    const pulling = await boot(receiver.fixture);
    expect(await take(pulling)).toBe("");
    sender.fixture.side("workshop.md", COPY);
    sender.fixture.write([KEEP, AFTER, OTHER]);
    await sync(sender);
    const pulled = await sync(receiver);
    expect(pulled["MEMORY.md"]).toBe("pulled");
    expect(pulled["memory/workshop.md"]).toBe("pulled");
    // the server refreshes only the memory check after a pull
    await checked(pulling.botId, () => pulling.check.refresh(pulling.botId));
    expect(refs(await take(pulling))).toEqual(["memory/workshop.md:2"]);
  });

  it("keeps the replaced line watched while the index has not read the change", async () => {
    const fixture = await boot(bot([KEEP, BEFORE, OTHER], { "workshop.md": "# Workshop\n- Use a cotton cloth for the lenses.\n" }));
    await take(fixture);
    fixture.side("workshop.md", COPY);
    fixture.write([KEEP, AFTER, OTHER]);
    await checked(fixture.botId, () => fixture.check.refresh(fixture.botId));
    expect(refs(await take(fixture))).toEqual(["memory/workshop.md:2"]);
  });

  it("does not read a removal plus an unrelated addition under another heading as a replacement", async () => {
    const start = ["# Battery policy", BEFORE, KEEP, "# Inspection", OTHER];
    const finish = ["# Battery policy", KEEP, "# Inspection", OTHER, ADDED];
    expect(replacedLines(start.join("\n"), finish.join("\n"))).toEqual([]);
    expect(await edit(start, finish, { "workshop.md": COPY })).not.toContain("may still say");
    expect(await edit(start, finish, { "workshop.md": COPY }, (fixture) => fixture.side("dreamed.md", archived))).not.toContain("may still say");
  });

  it("does not read a line Dreaming archived as a replacement", async () => {
    const start = [KEEP, BEFORE, OTHER];
    const finish = [KEEP, ADDED, OTHER];
    expect(await edit(start, finish, { "workshop.md": COPY }, (fixture) => fixture.side("dreamed.md", archived))).not.toContain("may still say");
  });

  it.each(["archives/lantern.md", "backups/lantern.md", "lantern.backup.md", "history/lantern.md", "lantern-archive.md"])("never names %s as a copy", async (name) => {
    expect(await edit([KEEP, BEFORE, OTHER], [KEEP, AFTER, OTHER], { [name]: COPY })).not.toContain("may still say");
  });

  it("shows each copy with its own old line", async () => {
    const notice = await edit([KEEP, BEFORE, OTHER, GATE], [KEEP, AFTER, OTHER, GATE.replace("north", "south")], { "workshop.md": COPY, "ferries.md": FERRY });
    expect(refs(notice).sort()).toEqual(["memory/ferries.md:2", "memory/workshop.md:2"]);
    const battery = notice.indexOf("Harbor lantern battery");
    const gate = notice.indexOf("Ferry boarding gate");
    expect(battery).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(-1);
    const [first, second] = battery < gate ? ["workshop.md", "ferries.md"] : ["ferries.md", "workshop.md"];
    const cut = Math.max(battery, gate);
    expect(notice.slice(0, cut)).toContain(first);
    expect(notice.slice(0, cut)).not.toContain(second);
    expect(notice.slice(cut)).toContain(second);
  });

  it("lists 3 copies across replaced lines and counts the rest", () => {
    const copy = (name: string, before: string) => ({ ref: `memory/${name}.md:1`, text: before, before });
    const notice = copiesNotice([copy("a", "Lantern battery: amber"), copy("b", "Lantern battery: amber"), copy("c", "Lantern battery: amber"), copy("d", "Ferry gate: north")]);
    expect(refs(notice)).toHaveLength(3);
    expect(notice).toContain("Ferry gate: north");
    expect(notice).toContain("1 more");
    expect(notice).toContain("Update it or mark it old, never delete it.");
  });
});

describe("notice pace", () => {
  it("shows a claim again when it comes back after a clean turn", async () => {
    const fixture = await boot(bot([OTHER]));
    fixture.write([OTHER, CLAIM]);
    await settle(fixture);
    expect(await take(fixture)).toContain("MEMORY.md:2");
    expect(await take(fixture)).toBe("");
    fixture.write([OTHER]);
    await settle(fixture);
    expect(await take(fixture)).toBe("");
    fixture.write([OTHER, CLAIM]);
    await settle(fixture);
    expect(await take(fixture)).toContain("MEMORY.md:2");
  });

  it("shows a stale copy again when the same fix comes back", async () => {
    const fixture = await boot(bot([KEEP, BEFORE, OTHER], { "workshop.md": COPY }));
    await take(fixture);
    for (const [lines, expected] of [[[KEEP, AFTER, OTHER], true], [[KEEP, BEFORE, OTHER], false], [[KEEP, AFTER, OTHER], true]] as const) {
      fixture.write([...lines]);
      await settle(fixture);
      expect(refs(await take(fixture))).toEqual(expected ? ["memory/workshop.md:2"] : []);
    }
  });

  it("gives the next take the copy notice when dispatch comes before the copy search lands", async () => {
    const fixture = await boot(bot([KEEP, BEFORE, OTHER], { "workshop.md": COPY }));
    await take(fixture);
    fixture.write([KEEP, AFTER, OTHER]);
    const notice = await checked(fixture.botId, async () => {
      const index = fixture.lookup.settled(fixture.botId, "t1", S1);
      const check = fixture.check.settled(fixture.botId, "t1", S1);
      const owed = fixture.lookup.ready(fixture.botId);
      if (owed) await owed;
      const taken = fixture.check.take(fixture.botId, "t1", S1);
      await Promise.all([index, check]);
      return taken;
    });
    expect(refs(notice)).toEqual(["memory/workshop.md:2"]);
  });

  it("adds no wait to a clean dispatch", async () => {
    const fixture = await boot(bot([KEEP, OTHER], { "workshop.md": COPY }));
    await take(fixture);
    const index = fixture.lookup.settled(fixture.botId, "t1", S1);
    const check = fixture.check.settled(fixture.botId, "t1", S1);
    expect(fixture.lookup.ready(fixture.botId)).toBeUndefined();
    expect(fixture.check.take(fixture.botId, "t1", S1)).toBe("");
    await Promise.all([index, check]);
  });
});
