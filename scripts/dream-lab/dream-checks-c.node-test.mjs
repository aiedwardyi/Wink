// DREAM-CHECKS-C: Pokkey's night-3 review as lab gate checks, from the real case
// backup-pokkey-20261208-2119 (before) vs NIGHT-3.log (after). Zero tokens.
// node --test scripts/dream-lab/dream-checks-c.node-test.mjs
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "dream-checks-c-test-"));
const { pointerGrows, statesRule, ruleKeptIn, topicsMissing, triggerCovers, pointerTrigger, runGates } = await import("./gates.ts");
const { applyEdits } = await import("./engines.ts");
const { land } = await import("./live.ts");
const { armOf } = await import("./answer.ts");

// Byte-exact night-3 lines: before/MEMORY.md 0-based lines 19 (152 B), 22 (152 B), 131 (202 B).
const TEAM = "Team (Eddie 11-09): 5 people, four over 60, Eddie burnt out: every ops flow = nothing per unit, at most one admin-page press; software absorbs the work.";
const TEAM_POINTER = "- Team makeup (5 people, four over 60, Eddie burnt out) and the ops-flow rule: read memory/team-ops.md when designing any ops or admin flow.";
const NORTH = "NORTH STAR: POKKEY = a plushie + NFC card that magically opens a unique pet linked to its owner; everything serves that (Eddie 10-07, the team's worry).";
const NORTH_POINTER = "- Product north star, no-install browser-first, no fake metrics, one pet per plushie, magic moment: read memory/product-principles.md when deciding what a feature or copy should do.";
const LIVE = "Live app https://app.pokkey.com (Render pokkey-app, Singapore) since the 11-10 move; old nfc-plushie only redirects; live checks need BASE=https://app.pokkey.com; repo github.com/aiedwardyi/NFC-plushie.";
const MACHINES_POINTER = "Home repo Desktop\\projects\\NFC-plushie (worktrees off origin/main); PCs, SSH, night jobs, time zone gotcha, old-chat search: memory/machines.md, read before PC, SSH or live-DB work.";
const MACHINES_FIXED = "Home repo Desktop\\projects\\NFC-plushie (worktrees off origin/main); PCs, SSH, night jobs, time zone gotcha, old-chat search: memory/machines.md, read before PC, SSH, live checks or live-DB work.";

test("c1: a pointer longer than the line it replaces is refused", () => {
  assert.equal(Buffer.byteLength(TEAM, "utf8"), 152);
  assert.equal(Buffer.byteLength(NORTH, "utf8"), 152);
  assert.equal(Buffer.byteLength(NORTH_POINTER, "utf8"), 181);
  assert.equal(pointerGrows(NORTH_POINTER, NORTH), true);
  assert.equal(pointerGrows(TEAM_POINTER, TEAM), false);
});

test("c2: a moved every-rule must keep its rule text in MEMORY.md", () => {
  assert.equal(statesRule(TEAM, ["## Eddie"]), true);
  assert.equal(statesRule(LIVE, ["## Machines"]), false);
  assert.equal(statesRule(NORTH, ["## North star"]), false);
  const kept = ["# Memory", "## Eddie", TEAM_POINTER].join("\n");
  assert.equal(ruleKeptIn(TEAM, kept), false);
  assert.equal(ruleKeptIn(TEAM, ["# Memory", "## Eddie", TEAM].join("\n")), true);
});

test("c3: a pointer may name only topics its side file actually holds", () => {
  const missing = topicsMissing(NORTH_POINTER, `${NORTH}\n`);
  assert.equal(missing.length, 4);
  assert.ok(missing.some((item) => item.includes("no-install")));
  // the team pointer also mislabels: "makeup" and "rule" are pointer words the file never holds (c2 holds it first)
  assert.equal(topicsMissing(TEAM_POINTER, `${TEAM}\n`).length, 2);
});

test("c4: a pointer trigger must cover every line moved into its side file", () => {
  assert.equal(triggerCovers(pointerTrigger(MACHINES_POINTER), LIVE), false);
  assert.equal(triggerCovers(pointerTrigger(MACHINES_FIXED), LIVE), true);
});

test("c5: side files keep their line endings", async () => {
  const memory = ["# Memory", "", "## Machines", MACHINES_POINTER, LIVE].join("\r\n");
  const machines = ["- PC notes.", "- SSH notes."].join("\r\n") + "\r\n";
  const files = { "MEMORY.md": memory, "memory/machines.md": machines };
  const lines = memory.split("\n");
  const at = lines.findIndex((line) => line.startsWith("Live app"));
  const after = applyEdits(files, [{ id: "c1", kind: "file_note", lines: [at], text: lines[at].replace(/\r$/, ""), topic: "memory/machines.md", pointer: null }], "run1", "2026-12-08");
  assert.ok(after["memory/machines.md"].includes("\r\n"));
  assert.equal(after["memory/machines.md"].includes("Live app"), true);
  const parts = after["memory/machines.md"].split("\n");
  assert.ok(parts.slice(0, -1).every((line) => line.endsWith("\r")) && parts.at(-1) === "");
  const flipped = { ...files, "memory/machines.md": machines.replaceAll("\r\n", "\n") };
  assert.throws(() => land({
    root: "x", bot: "61902933-8564-4a3a-9128-fe3a125fea68",
    read: files, after: flipped,
    backup: { dir: "y", bot: "61902933-8564-4a3a-9128-fe3a125fea68", root: "x", at: 0, files: [] },
  }), /line endings/);
});

test("gates hold night-3's two bad moves and keep the good one once its trigger is fixed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-checks-c-gates-"));
  process.env.LAB_DIR = dir;
  const memory = (pointer) => ["# Memory", "", "## Eddie", TEAM, "## North star", NORTH, "## Machines", pointer, LIVE].join("\r\n");
  const before = { "MEMORY.md": memory(MACHINES_POINTER), "memory/machines.md": "- PC notes.\r\n" };
  const mkArm = (tag) => armOf("61902933-8564-4a3a-9128-fe3a125fea68", "Wink", `checks-c__${tag}`);
  const mkProp = (memPointer) => {
    const mem = memory(memPointer);
    const lines = mem.split("\n");
    const at = (start) => lines.findIndex((line) => line.startsWith(start));
    const changes = [
      { id: "L4", kind: "file_note", lines: [at("Team (Eddie")], text: TEAM, topic: "memory/team-ops.md", pointer: TEAM_POINTER },
      { id: "L6", kind: "file_note", lines: [at("NORTH STAR")], text: NORTH, topic: "memory/product-principles.md", pointer: NORTH_POINTER },
      { id: "L9", kind: "file_note", lines: [at("Live app")], text: LIVE, topic: "memory/machines.md", pointer: null },
    ];
    return {
      changes,
      apply: (keep) => {
        const out = { ...before };
        const kept = changes.filter((change) => keep.has(change.id));
        out["MEMORY.md"] = mem.split("\n").filter((_, i) => !kept.some((c) => c.lines.includes(i))).join("\n");
        return out;
      },
      reasons: {}, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, calls: 0, ms: 0 }, due: true,
    };
  };
  const v = { engine: "edit", gate: [], strict: "edit", goal: { kind: "ship" } };
  const bad = await runGates({ v, before, prop: mkProp(MACHINES_POINTER), arm: mkArm("bad"), beforeArm: mkArm("bad-before"), owner: [], tag: "checks-c-bad" });
  assert.ok(!bad.keep.has("L4"), "team move held");
  assert.ok(!bad.keep.has("L6"), "north-star move held");
  assert.ok(!bad.keep.has("L9"), "live move held while its trigger misses live checks");
  const fixedBefore = { ...before, "MEMORY.md": memory(MACHINES_FIXED) };
  const good = await runGates({ v, before: fixedBefore, prop: mkProp(MACHINES_FIXED), arm: mkArm("good"), beforeArm: mkArm("good-before"), owner: [], tag: "checks-c-good" });
  assert.ok(good.keep.has("L9"), "live move passes once its trigger is fixed");
});
