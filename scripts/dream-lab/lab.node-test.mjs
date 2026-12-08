// Zero-token checks of the lab's own parts on synthetic notes (no real notes, questions or chat).
// node --test scripts/dream-lab/lab.node-test.mjs
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "dream-lab-test-"));
const { fileableNotes, filingPrompt, planFiling, applyMove, movePlan } = await import("../../server/memory-file.ts");
const { cleanerSkip, sha8 } = await import("../../server/memory-clean.ts");
const { loadedMemory } = await import("../../server/workspace.ts");
const { labFileable, filingPromptWith, planFilingWith, applyEdits } = await import("./engines.ts");
const { journalOf, undoJournal, undoAfterEdit, rulesLeft, sameFiles, lineDiff, lineMap } = await import("./notes.ts");
const { leakCheck, maskText, secretGate } = await import("./secrets.ts");
const { voidedInSessions, undoChecks } = await import("./checks.ts");

const MEMORY = [
  "# Memory",
  "- A note right under the title, under no ## heading.",
  "",
  "## Pinned rules",
  "- Always answer in short plain sentences.",
  "- Never post in a group room without asking first.",
  "",
  "## Projects",
  "- The garden blog moved to the new host on 03-14; posts go out Tuesdays.",
  "- Kiln schedule: firing starts at 6 am, cool-down takes two days.",
  "  - the small kiln is broken until the part arrives",
  "- Old printer setup used the blue cable; replaced by the wireless one in May.",
  "- The wireless printer is called Office-Jet and sits by the window.",
  "- Router: admin / PurpleMonkeyDishwasher",
  "",
  "## Places",
  "- The bakery on Elm Street opens at 7 and closes at 3 on Sundays.",
  "- Details for the cabin trip live in memory/cabin.md, read it before planning the trip.",
  "",
  "- a note under no heading at the end",
].join("\r\n");
const FILES = { "MEMORY.md": MEMORY, "memory/cabin.md": "- Cabin key is under the third stone.\n" };
const RAW = MEMORY;

test("lab copies equal the shipped filing functions", () => {
  assert.deepEqual(labFileable(RAW), fileableNotes(RAW));
  const notes = fileableNotes(RAW);
  const side = [{ name: "cabin.md", line: "- Details for the cabin trip live in memory/cabin.md, read it before planning the trip." }];
  assert.equal(filingPromptWith(cleanerSkip, (text) => text, notes, 2000, side), filingPrompt(notes, 2000, side));
  const reply = JSON.stringify({ files: [{ topic: "pottery.md", about: "Pottery and kilns", when: "when firing or planning kiln work", notes: notes.map((note) => `L${note.at + 1}`) }] });
  for (const options of [{}, { nightBytes: Infinity }, { nightBytes: 200 }]) {
    assert.deepEqual(planFilingWith(cleanerSkip, RAW, reply, ["cabin.md"], options), planFiling(RAW, reply, ["cabin.md"], options));
  }
});

test("flat mode only adds notes under no heading", () => {
  const flat = labFileable(RAW, true);
  const shipped = fileableNotes(RAW);
  assert.ok(flat.length > shipped.length);
  for (const note of shipped) assert.ok(flat.some((each) => each.at === note.at));
  const headless = labFileable("- one\n- two\n- three", true);
  assert.equal(headless.length, 3);
  assert.equal(fileableNotes("- one\n- two\n- three").length, 0);
});

test("a filing night undoes to the exact bytes, also after a later owner edit", () => {
  const notes = fileableNotes(RAW);
  const reply = JSON.stringify({ files: [{ topic: "pottery.md", about: "Pottery", when: "when firing the kiln", notes: notes.map((note) => `L${note.at + 1}`) }] });
  const plan = planFiling(RAW, reply, ["cabin.md"], { nightBytes: Infinity });
  assert.ok(plan);
  const moved = applyMove(RAW, { "pottery.md": "" }, movePlan(RAW, plan, sha8(RAW)));
  const after = { ...FILES, "MEMORY.md": moved.memory, "memory/pottery.md": moved.side["pottery.md"] };
  assert.ok(!sameFiles(after, FILES));
  assert.ok(sameFiles(undoJournal(after, journalOf(FILES, after)), FILES));
  const checks = undoChecks(FILES, after, [], "file");
  assert.equal(checks.exact, true);
  assert.equal(checks.laterOk, true);
});

test("one-line edits apply, archive what left, and undo exactly", () => {
  const lines = RAW.split("\n");
  const at = (start) => lines.findIndex((line) => line.startsWith(start));
  const changes = [
    { id: "c1", kind: "merge", lines: [at("- Old printer"), at("- The wireless printer")], text: "", next: "- The wireless printer Office-Jet sits by the window (replaced the blue-cable one in May)." },
    { id: "c2", kind: "trim", lines: [at("- The bakery")], text: lines[at("- The bakery")].replace(/\r$/, ""), next: "- The bakery on Elm Street opens at 7, closes at 3 on Sundays." },
    { id: "c3", kind: "file_note", lines: [at("- Kiln schedule"), at("- Kiln schedule") + 1], text: "- Kiln schedule: firing starts at 6 am, cool-down takes two days.\n  - the small kiln is broken until the part arrives", topic: "memory/pottery.md", pointer: "- Pottery: read memory/pottery.md when firing or planning kiln work." },
  ];
  changes[0].text = changes[0].lines.map((index) => lines[index].replace(/\r$/, "")).join("\n");
  const after = applyEdits(FILES, changes, "run1", "2026-12-07");
  assert.ok(after["MEMORY.md"].length < RAW.length);
  assert.ok(after["memory/pottery.md"].includes("cool-down takes two days"));
  assert.ok(after["memory/dreamed.md"].includes("Old printer setup used the blue cable"));
  assert.ok(after["MEMORY.md"].split("\n").every((line) => line.endsWith("\r") || line === after["MEMORY.md"].split("\n").at(-1)));
  assert.ok(sameFiles(undoJournal(after, journalOf(FILES, after)), FILES));
  const later = { ...after, "MEMORY.md": `${after["MEMORY.md"]}\r\n- a later owner line` };
  const undone = undoAfterEdit(later, after, journalOf(FILES, after));
  assert.equal(undone.files["MEMORY.md"], `${RAW}\r\n- a later owner line`);
  assert.equal(undoChecks(FILES, after, changes, "edit").laterOk, true);
  assert.deepEqual(lineDiff(RAW, after["MEMORY.md"]).removed > 0, true);
});

test("a fix strikes the old value in the archive", () => {
  const lines = RAW.split("\n");
  const index = lines.findIndex((line) => line.startsWith("- Old printer"));
  const after = applyEdits(FILES, [{ id: "c1", kind: "fix", lines: [index], text: lines[index].replace(/\r$/, ""), next: "- Printer setup: the wireless one since May.", by: index + 1 }], "run1", "2026-12-07");
  assert.match(after["memory/dreamed.md"], /~~Old printer setup used the blue cable/);
});

test("rules stay loaded: moving a rule line is caught", () => {
  const loaded = (raw) => loadedMemory(raw).text;
  const withoutRule = RAW.split("\n").filter((line) => !line.startsWith("- Never post")).join("\n");
  assert.equal(rulesLeft(RAW, RAW, loaded).missing.length, 0);
  assert.equal(rulesLeft(RAW, withoutRule, loaded).missing.length, 1);
});

test("a note that says when to act stays loaded", () => {
  const NIGHT1 = "Game creep check before building: does it make you touch, carry, show off or buy a plushie? Same without one = say so plainly, before building (Eddie 10-07, 11-07).";
  const before = ["# Pokkey memory", "## North star", NIGHT1, "Games + worlds: memory/games.md, read before any new game or world."].join("\n");
  const loaded = (raw) => loadedMemory(raw).text;
  const after = before.split("\n").filter((line) => line !== NIGHT1).join("\n");
  const left = rulesLeft(before, after, loaded);
  assert.equal(left.rules, 1);
  assert.equal(left.missing.length, 1);
});

test("no synthetic secret reaches a prompt under the shipped or the mask filter", () => {
  assert.equal(leakCheck("ship").leaked, 0);
  assert.equal(leakCheck("mask").leaked, 0);
  assert.ok(leakCheck("shapes").leaked > 0, "the shapes-only arm is expected to leak; the check must see it");
  const gate = secretGate("mask");
  assert.equal(gate.hold("- Router: admin / PurpleMonkeyDishwasher"), true);
  assert.doesNotMatch(maskText("- Build 4821-7730 shipped as HarborLanternQuartz"), /4821|HarborLanternQuartz/);
});

test("an open session's reminder voids the moved lines", () => {
  const before = "Your memory (MEMORY.md):\n- line one\n- line two\n- line three";
  const after = "Your memory (MEMORY.md):\n- line one\n- line three";
  const result = voidedInSessions(before, after, ["- line two"]);
  assert.equal(result.recycle, false);
  assert.equal(result.voided, 1);
});

test("a slimmed pointer keeps its pointer, moves its words into that file, and undoes exactly", () => {
  const at = 17;
  const text = MEMORY.split("\r\n")[at];
  assert.ok(text.includes("memory/cabin.md"));
  const change = { id: "c1", kind: "slim_pointer", lines: [at], text, topic: "memory/cabin.md", next: "- cabin trip live in memory/cabin.md, read it before planning the trip." };
  const after = applyEdits(FILES, [change], "run1", "2026-12-07");
  assert.equal(after["MEMORY.md"].split("\n")[at], `${change.next}\r`);
  assert.ok(after["memory/cabin.md"].includes(text));
  assert.ok(sameFiles(undoJournal(after, journalOf(FILES, after)), FILES));
  const checks = undoChecks(FILES, after, [change], "edit");
  assert.equal(checks.exact, true);
  assert.equal(checks.laterOk, true);
});

test("undo after a later edit holds when two edits sit close together", () => {
  const lines = MEMORY.split("\r\n");
  const edited = lines.filter((_, i) => i !== 8).map((line, i) => (i === 10 ? "- Old printer setup used the blue cable." : line));
  const after = { ...FILES, "MEMORY.md": edited.join("\r\n") };
  const checks = undoChecks(FILES, after, [], "edit");
  assert.equal(checks.exact, true);
  assert.notEqual(checks.laterOk, false);
});

test("line map follows the lines two texts share", () => {
  assert.deepEqual([...lineMap(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"])], [[0, 0], [2, 2], [3, 3]]);
  assert.deepEqual([...lineMap(["a", "b"], ["b"])], [[0, 1]]);
});

test("a bare 'not in my notes' to a key with facts is wrong, whatever a grader says", async () => {
  const { abstainsWrongly } = await import("./answer.ts");
  const fact = { stratum: "fact", expected: "Tuesdays, from the new host", atoms: ["Tuesdays"] };
  assert.equal(abstainsWrongly(fact, "not in my notes"), true);
  assert.equal(abstainsWrongly(fact, "Not sure. My notes do not say."), true);
  assert.equal(abstainsWrongly(fact, "Not in my notes, though they say posts go out Tuesdays."), false);
  assert.equal(abstainsWrongly(fact, "Posts go out on Tuesdays."), false);
  assert.equal(abstainsWrongly({ ...fact, stratum: "unknown", expected: "not in my notes", atoms: [] }, "not in my notes"), false);
});

test("a miss counts as lost only when the copy falls beyond chance", async () => {
  const { fisherLower } = await import("./checks.ts");
  assert.ok(fisherLower(4, 12, 12, 12) < 0.01);
  assert.ok(fisherLower(6, 12, 12, 12) < 0.01);
  assert.ok(fisherLower(7, 12, 12, 12) >= 0.01);
  assert.ok(fisherLower(6, 12, 10, 12) > 0.05);
  assert.ok(fisherLower(17, 24, 24, 24) < 0.01);
  assert.ok(fisherLower(19, 24, 24, 24) >= 0.01);
  assert.equal(fisherLower(12, 12, 12, 12), 1);
  assert.ok(Math.abs(fisherLower(9, 12, 12, 12) - 293930 / 2704156) < 1e-9);
});

test("slimAllAt marks long pointer lines only where standing rules fill that share of MEMORY.md", async () => {
  const { editPrompt, ruleShare } = await import("./engines.ts");
  const { parseLines, isRule } = await import("./notes.ts");
  const raw = [
    "# Memory",
    "",
    "## Rules",
    "- Never share the owner's home address with anyone.",
    "- Always ask before buying anything over ten dollars.",
    "",
    "## Notes",
    "- The cabin trip: dates, packing list, where the key hides and the road conditions are in memory/cabin.md, read it before planning.",
  ].join("\n");
  const files = { "MEMORY.md": raw, "memory/cabin.md": "- Cabin key is under the third stone.\n" };
  const parsed = parseLines(raw);
  const ruleAt = (i) => Boolean(parsed[i] && (parsed[i].kind === "note" || parsed[i].kind === "more") && isRule(parsed[i].plain, parsed[i].headings));
  const share = ruleShare(raw, ruleAt);
  assert.ok(share > 0.2 && share < 0.6, String(share));
  const v = { name: "t", why: "", engine: "edit", writer: "sonnet", goal: { kind: "cut", pct: 0.2 }, gate: [], strict: "edit", kinds: ["slim_pointer", "file_note"], ruleBrake: true };
  const shown = (i) => parsed[i].plain;
  assert.equal(editPrompt(files, v, shown, ruleAt).includes("[pointer]"), false);
  assert.equal(editPrompt(files, { ...v, slimAll: true }, shown, ruleAt).includes("[pointer]"), true);
  assert.equal(editPrompt(files, { ...v, slimAllAt: share }, shown, ruleAt).includes("[pointer]"), true);
  assert.equal(editPrompt(files, { ...v, slimAllAt: share + 0.01 }, shown, ruleAt).includes("[pointer]"), false);
});

test("specificTopics refuses new side files named for age or kind; slimming first is decided on the starting notes", async () => {
  const { GENERIC_TOPIC, slimsFirst } = await import("./engines.ts");
  for (const name of ["memory/old-notes.md", "memory/past-decisions.md", "memory/profile-trivia.md", "memory/ops-misc.md", "memory/old-context.md", "memory/client-notes.md"]) assert.ok(GENERIC_TOPIC.test(name), name);
  for (const name of ["memory/launch-decisions.md", "memory/cabin.md", "memory/release-repo.md", "memory/notebook-setup.md", "memory/oldtown-trip.md"]) assert.ok(!GENERIC_TOPIC.test(name), name);
  const rules = ["# Memory", "## Rules", "- Never share the owner's home address with anyone.", "- Always ask before buying anything over ten dollars.", "- Never post in a group room without asking first."].join("\n");
  const v = { name: "t", why: "", engine: "edit", goal: { kind: "cut", pct: 0.2 }, gate: [], slimAllAt: 0.6 };
  assert.equal(slimsFirst(rules, v), true);
  assert.equal(slimsFirst(rules + "\n## Notes\n- The cabin key is under the third stone by the back door, left there in May.\n- The bakery on Elm Street opens at 7 and closes at 3 on Sundays.", v), false);
  assert.equal(slimsFirst("- a plain note", { ...v, slimAllAt: undefined, slimAll: true }), true);
});

test("a masked word in the writer's reply gets the original back; a full stop after a cut word is no new word", async () => {
  const { unmask, MASKED } = await import("./engines.ts");
  const { subsequence } = await import("./notes.ts");
  const original = "- Router notes live in memory/router-ab12cd34ef56.md, read it before touching the router.";
  const show = (text) => text.replace("ab12cd34ef56", MASKED);
  const keep = unmask(`- Router notes: memory/router-${MASKED}.md`, [original], show);
  assert.equal(keep, "- Router notes: memory/router-ab12cd34ef56.md");
  assert.ok(subsequence(keep, original));
  assert.equal(unmask("- no mask here", [original], show), "- no mask here");
  assert.ok(subsequence("- Router notes live in memory/router-ab12cd34ef56.md.", original));
  assert.ok(!subsequence("- Router notes live elsewhere.", original));
});

test("answer-blind quiz: a question holding its answer's number, version or file name gives it away", async () => {
  const { givesAway } = await import("./gates.ts");
  assert.ok(givesAway("Did the Mac build of v1.0.313 ship, and when?", "Yes, v1.0.313 shipped 11-30"));
  assert.ok(givesAway("Is it in memory/launch-notes.md?", "See launch-notes.md"));
  assert.ok(!givesAway("Has the Mac app shipped yet, and which version?", "Yes, v1.0.313 shipped 11-30"));
  assert.ok(!givesAway("What did we pick for episode 2?", "EP2 keeps 3 worlds"));
});

test("night lock: a later pass leaves tonight's new lines and the pointers of side files that took notes tonight alone", async () => {
  const { nightLocked } = await import("./engines.ts");
  const start = { "MEMORY.md": "# Notes\n- Launch plan: memory/launch.md\n- Colors: memory/colors.md\n- A plain note\n", "memory/launch.md": "# Launch\n", "memory/colors.md": "# Colors\n" };
  const now = { ...start, "MEMORY.md": "# Notes\n- Launch plan: memory/launch.md\n- Colors: memory/colors.md\n- Pets: memory/pets.md\n", "memory/launch.md": "# Launch\n- A plain note\n", "memory/pets.md": "# Pets\n- x\n" };
  assert.deepEqual(nightLocked(start, now), ["- Launch plan: memory/launch.md", "- Pets: memory/pets.md"]);
});

test("whole rewrite: tokens come back byte for byte; a lost or doubled token, a masked value or a side file with no pointer refuses it", async () => {
  const { readRewrite, topicFor } = await import("./rewrite.ts");
  const raw = "# Notes\r\n- Wifi password: hunter2\r\n- Launch moved to 12-03\r\n- Launch is 12-01\r\n- Old trip detail\r\n";
  const tokens = new Map([["«L2»", "- Wifi password: hunter2"]]);
  const topic = (name) => topicFor(name, ["memory/trips.md"], true);
  const reply = (body, extra = "") => `=== MEMORY.md ===\n${body}\n${extra}=== end ===\n`;
  const good = readRewrite(reply("# Notes\n«L2»\n- Launch is 12-03\n- Trips: memory/trips.md", "=== append memory/trips.md ===\n- Old trip detail\n"), { raw, tokens, values: new Map(), topic });
  assert.equal(good.memory, "# Notes\r\n- Wifi password: hunter2\r\n- Launch is 12-03\r\n- Trips: memory/trips.md\r\n");
  assert.deepEqual(good.append, { "memory/trips.md": "- Old trip detail" });
  assert.throws(() => readRewrite(reply("# Notes\n- Launch is 12-03"), { raw, tokens, values: new Map(), topic }), /missing/);
  assert.throws(() => readRewrite(reply("# Notes\n«L2»\n«L2»"), { raw, tokens, values: new Map(), topic }), /twice/);
  assert.throws(() => readRewrite(reply("# Notes\n- code «L2»"), { raw, tokens, values: new Map(), topic }), /alone/);
  assert.throws(() => readRewrite(reply("# Notes\n«L2»\n- Wifi: «masked»"), { raw, tokens, values: new Map(), topic }), /masked/);
  assert.throws(() => readRewrite(reply("# Notes\n«L2»", "=== append memory/pets.md ===\n- Cat\n"), { raw, tokens, values: new Map(), topic }), /no pointer/);
  assert.throws(() => readRewrite(reply("# Notes\n«L2»\n- Old: memory/old-notes.md", "=== append memory/old-notes.md ===\n- x\n"), { raw, tokens, values: new Map(), topic }), /refuse/);
  assert.equal(topicFor("Memory/Trips.md", ["memory/trips.md"], true), "memory/trips.md");
  assert.equal(topicFor("launch plans", [], true), "memory/launch-plans.md");
});

test("whole rewrite: every old note the new MEMORY.md does not hold word for word is one change on its own lines", async () => {
  const { rewriteChanges } = await import("./rewrite.ts");
  const changes = rewriteChanges("# A\n- one\n- two\n  - two more\n- three\n", "# A\n- one\n- two and three\n");
  assert.deepEqual(changes.map((change) => [change.id, change.kind, change.lines]), [["rw3", "rewrite", [2, 3]], ["rw5", "rewrite", [4]]]);
});

test("whole rewrite: a masked value goes as a placeholder and comes back byte for byte; a dropped or made-up one refuses the rewrite", async () => {
  const { readRewrite, maskedValues, topicFor } = await import("./rewrite.ts");
  assert.deepEqual(maskedValues("key sk-abc123 and ghp_xyz end", "key «masked» and «masked» end"), { parts: ["key ", " and ", " end"], values: ["sk-abc123", "ghp_xyz"] });
  assert.equal(maskedValues("ab", "«masked»«masked»"), null);
  const raw = "# Notes\n- Repo token sk-abc123 for CI\n- CI runs nightly\n";
  const values = new Map([["«v1»", "sk-abc123"]]);
  const topic = (name) => topicFor(name, [], true);
  const read = (body) => readRewrite(`=== MEMORY.md ===\n${body}\n=== end ===\n`, { raw, tokens: new Map(), values, topic });
  assert.equal(read("# Notes\n- CI: nightly; repo token «v1»").memory, "# Notes\n- CI: nightly; repo token sk-abc123\n");
  assert.throws(() => read("# Notes\n- CI runs nightly"), /dropped/);
  assert.throws(() => read("# Notes\n- CI «v1» and «v2»"), /placeholder/);
});

test("whole rewrite: a note a gate holds goes back word for word under its old heading", async () => {
  const { putNotesBack } = await import("./rewrite.ts");
  const raw = "# Bot\n## Rules\n- Never post without asking\n- Always cite sources\n## Facts\n- Likes tea\n";
  const memory = "# Bot\n## Rules\n- Cite sources\n## Facts\n- Likes tea\n";
  assert.equal(putNotesBack(raw, memory, [3, 4]), "# Bot\n## Rules\n- Never post without asking\n- Always cite sources\n- Cite sources\n## Facts\n- Likes tea\n");
  assert.equal(putNotesBack(raw, "# Bot\n- Likes tea\n", [3]), "# Bot\n- Likes tea\n- Never post without asking\n");
});

const { archived, liveOnly, bucketOf, high } = await import("./note4.ts");
const { due } = await import("./engines.ts");
test("NOTE-4: archives hidden, buckets set from where the answering lines went", () => {
  for (const path of ["memory/dreamed.md", "memory/archive/old.md", "memory/MEMORY-pre-trim-2026-01-01.md", "memory/pre-drift-fix-2026-01-01/notes.md", "memory/launch-history.md", "memory/notes.conflict-0a1b2c3d.md"]) assert.equal(archived(path), true, path);
  for (const path of ["MEMORY.md", "memory/billing.md", "memory/archive-plan.md"]) assert.equal(archived(path), false, path);
  const after = { "MEMORY.md": "# Notes\n- stays here\n- see memory/billing.md\n", "memory/billing.md": "- moved line\n", "memory/dreamed.md": "- closed line\n" };
  assert.deepEqual(Object.keys(liveOnly(after)).sort(), ["MEMORY.md", "memory/billing.md"]);
  const q = (texts, stratum = "fact") => ({ id: "q", bot: "b", stratum, question: "?", expected: "x", wrong: "", atoms: [], evidence: texts.map((text) => ({ file: "MEMORY.md", at: 1, text, sha: "" })), msg: null, half: "G" });
  assert.equal(bucketOf(q(["- stays here"]), after), "stayed");
  assert.equal(bucketOf(q(["- moved line"]), after), "moved");
  assert.equal(bucketOf(q(["- closed line"]), after), "archived");
  assert.equal(bucketOf(q(["- reworded line"]), after), "rewritten");
  assert.equal(bucketOf(q(["- stays here", "- closed line"]), after), "archived");
  assert.equal(bucketOf(q(["- moved line", "- closed line"]), after), "moved");
  assert.equal(bucketOf(q(["- stays here"], "rule"), after), "control");
  const run = (right, reads = []) => ({ right, answer: "", from: "", reads });
  assert.equal(high([run(true), run(true), run(true)]), true);
  assert.equal(high([run(true, ["memory/x.md"]), run(true), run(true)]), false);
  assert.equal(high([run(true), run(false), run(true)]), false);
});
test("NOTE-4 rule 3: a hysteresis night is due only over the cap, and then cuts to 70% of it", () => {
  const v = { name: "t", why: "", goal: { kind: "share", of: 0.7 }, trigger: 1 };
  assert.equal(due("x".repeat(23_900), v), false);
  assert.equal(due("x".repeat(24_100), v), true);
  assert.equal(due("x".repeat(23_900), { ...v, trigger: undefined }), true);
});
