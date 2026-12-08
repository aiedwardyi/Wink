import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "dream-checks-c-test-"));
const { runGates } = await import("./gates.ts");
const { applyEdits } = await import("./engines.ts");
const { backUp, land } = await import("./live.ts");
const { armOf } = await import("./answer.ts");
const { readTree, writeTree } = await import("./notes.ts");
const { zero } = await import("./cli.ts");

// Byte-exact night-3 lines: before/MEMORY.md 0-based lines 19 (152 B), 22 (152 B), 131 (202 B).
const TEAM = "Team (Eddie 11-09): 5 people, four over 60, Eddie burnt out: every ops flow = nothing per unit, at most one admin-page press; software absorbs the work.";
const TEAM_POINTER = "- Team makeup (5 people, four over 60, Eddie burnt out) and the ops-flow rule: read memory/team-ops.md when designing any ops or admin flow.";
const NORTH = "NORTH STAR: POKKEY = a plushie + NFC card that magically opens a unique pet linked to its owner; everything serves that (Eddie 10-07, the team's worry).";
const NORTH_POINTER = "- Product north star, no-install browser-first, no fake metrics, one pet per plushie, magic moment: read memory/product-principles.md when deciding what a feature or copy should do.";
const LIVE = "Live app https://app.pokkey.com (Render pokkey-app, Singapore) since the 11-10 move; old nfc-plushie only redirects; live checks need BASE=https://app.pokkey.com; repo github.com/aiedwardyi/NFC-plushie.";
const MACHINES_FIXED = "Home repo Desktop\\projects\\NFC-plushie (worktrees off origin/main); PCs, SSH, night jobs, time zone gotcha, old-chat search: memory/machines.md, read before PC, SSH, live checks or live-DB work.";
const bot = "61902933-8564-4a3a-9128-fe3a125fea68";
const topic = "memory/router.md";
const router = "- Router serial 123456 is printed inside the battery cover and on the original box.";
const pointer = "- Router serial: read memory/router.md before checking router serial.";
const checkingPointer = "- Router: memory/router.md before checking router serial.";

function move(line, text, pointer = null) {
  return { id: `L${line + 1}`, kind: "file_note", lines: [line], text, topic, pointer };
}

async function gateMoves(before, changes, tag, expected = changes.map((change) => change.id)) {
  const v = { engine: "edit", gate: [], strict: "edit", goal: { kind: "ship" } };
  const apply = (keep) => applyEdits(before, changes.filter((change) => keep.has(change.id)), tag, "2026-12-08");
  const prop = { changes, apply, reasons: {}, usage: zero(), due: true };
  const arm = armOf(bot, "Wink", `checks__${tag}`);
  const result = await runGates({ v, before, prop, arm, beforeArm: arm, owner: [], tag });
  assert.deepEqual([...result.keep], expected, JSON.stringify(result.held));
  return apply(result.keep);
}

function landCopy(before, after) {
  const dir = mkdtempSync(join(tmpdir(), "dream-checks-land-"));
  const root = join(dir, "data");
  const ws = join(root, "workspaces", bot);
  writeTree(ws, before);
  const backup = backUp(join(dir, "backup"), { root, bot, files: before });
  const result = land({ root, bot, read: before, after, backup });
  assert.deepEqual(result.changed, []);
  return readTree(ws);
}

test("night 3: growth and rule loss are held and the corrected Live app move lands", async () => {
  const machines = "memory/machines.md";
  const before = { "MEMORY.md": [TEAM, NORTH, MACHINES_FIXED, LIVE, ""].join("\r\n"), [machines]: "- PC notes.\r\n" };
  const changes = [
    { ...move(0, TEAM, TEAM_POINTER), topic: "memory/team-ops.md" },
    { ...move(1, NORTH, NORTH_POINTER), topic: "memory/product-principles.md" },
    { ...move(3, LIVE), topic: machines },
  ];
  const after = await gateMoves(before, changes, "night3", ["L4"]);
  assert.deepEqual(landCopy(before, after), {
    "MEMORY.md": [TEAM, NORTH, MACHINES_FIXED, ""].join("\r\n"),
    [machines]: before[machines] + LIVE + "\r\n",
  });
});

test("r1: the prescribed read syntax keeps an accurate subject pointer", async () => {
  const after = await gateMoves({ "MEMORY.md": router + "\n" }, [move(0, router, pointer)], "r1");
  assert.equal(after["MEMORY.md"], pointer + "\n");
});

test("r2: a standing rule can stay loaded in its shorter wording", async () => {
  const rule = "Every router reboot = log the date in the maintenance book.";
  const duplicate = "Every router reboot = record the date in the maintenance book, including the old router.";
  const before = { "MEMORY.md": `${checkingPointer}\n${rule}\n${duplicate}\n` };
  const after = await gateMoves(before, [move(2, duplicate)], "r2");
  assert.equal(after["MEMORY.md"], `${checkingPointer}\n${rule}\n`);
});

test("r3: an existing trigger can precede the file path", async () => {
  const existing = "- When checking router serial, read memory/router.md.";
  const after = await gateMoves({ "MEMORY.md": `${existing}\n${router}\n` }, [move(1, router)], "r3");
  assert.equal(after[topic], router + "\n");
});

test("r4: a pointer may name one precise subject", async () => {
  const existing = "- memory/router.md before calibration";
  const note = "- Calibration uses the white reference card from the equipment cabinet.";
  const after = await gateMoves({ "MEMORY.md": `${existing}\n${note}\n` }, [move(1, note)], "r4");
  assert.equal(after[topic], note + "\n");
});

test("r5: a second proposal can use the first proposal's new pointer", async () => {
  const first = "- Router serial: read the label inside the battery cover or on the original shipping box.";
  const second = "- The router serial appears in inventory under the equipment cabinet's original name.";
  const after = await gateMoves({ "MEMORY.md": `${first}\n${second}\n` }, [move(0, first, pointer), move(1, second)], "r5");
  assert.equal(after["MEMORY.md"], pointer + "\n");
  assert.equal(after[topic], `${first}\n${second}\n`);
});

test("r6: two notes in one proposal pay for their pointer once", async () => {
  const first = "- Router serial: read the label inside the battery cover or on the original shipping box.";
  const second = "- Router serial is 1234.";
  const changes = [move(0, first, pointer), move(1, second, pointer)];
  const after = await gateMoves({ "MEMORY.md": `${first}\n${second}\n` }, changes, "r6");
  assert.equal(after["MEMORY.md"], pointer + "\n");
  assert.equal(after[topic], `${first}\n${second}\n`);
});

test("a shared pointer can save just the second note's separator", async () => {
  const [first, second] = ["- Router stored in cabinet.", "- Serial stored on box."];
  const shared = "- Router: read memory/router.md before stock count";
  const before = { "MEMORY.md": `${first}\r\n${second}\r\n` };
  const after = await gateMoves(before, [move(0, first, shared), move(1, second, shared)], "shared-bytes");
  assert.equal(after["MEMORY.md"], shared + "\r\n");
});

test("holding a move rechecks rules that depended on its pointer", async () => {
  const first = "Every badge pickup = log the box serial in the maintenance book before leaving the warehouse, including spare badges delivered to the rear entrance.";
  const before = { "MEMORY.md": `${first}\n${TEAM}\n` };
  const carrying = "- Badge pickups: memory/badges.md; every ops flow = nothing per unit, at most one admin-page press.";
  const changes = [{ ...move(0, first, carrying), topic: "memory/badges.md" }, { ...move(1, TEAM, TEAM_POINTER), topic: "memory/team-ops.md" }];
  assert.deepEqual(await gateMoves(before, changes, "held-pointer", []), before);
});

test("ordinary prose with equals can be filed", async () => {
  const note = "- In every inventory photo the sticker reads SKU = R204 and the router is blue.";
  const before = { "MEMORY.md": `${checkingPointer}\n${note}\n` };
  assert.equal((await gateMoves(before, [move(1, note)], "prose"))[topic], note + "\n");
});

test("r7: appending uses the destination's dominant separator", () => {
  const side = "# Router\r\n- First item\n- Second item\n";
  const before = { "MEMORY.md": `${checkingPointer}\n${router}\n`, [topic]: side };
  const after = applyEdits(before, [move(1, router)], "r7", "2026-12-08");
  assert.equal(landCopy(before, after)[topic], side.replaceAll("\r\n", "\n") + router + "\n");
});

test("landing rejects a change in the dominant separator", () => {
  const before = { [topic]: "# Router\r\n- First item\n- Second item\n" };
  const after = { [topic]: before[topic].replaceAll(/(?<!\r)\n/g, "\r\n") };
  assert.throws(() => landCopy(before, after), /line endings changed/);
});

test("r8: deleting the first line can remove the only separator", async () => {
  const before = { "MEMORY.md": `${router}\r\n${checkingPointer}` };
  const after = await gateMoves(before, [move(0, router)], "r8");
  assert.equal(landCopy(before, after)["MEMORY.md"], checkingPointer);
});
