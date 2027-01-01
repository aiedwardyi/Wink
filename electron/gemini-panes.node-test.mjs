import assert from "node:assert/strict";
import test from "node:test";
import { paneMailbox, terminalFakes } from "../server/testing/terminal-fakes.ts";
import { createTerminalHost } from "./terminal-host.mjs";

const MINUTE = 60_000;
const CHECK = 10_000;
const CLEAR = "\x1b[2J\x1b[H";
const AUTO = "agy --dangerously-skip-permissions -i 'check files'";
const MODE = "auto · Gemini Neon · high";
const INPUT = "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const COMMAND = "  ● [11:31:28] node scripts/verify.mjs --batch blue running";
const TIMER = "  ● [12:43:37] 4m timer running";
const AGENT = "  ● Agent(self: Check samples) · Gemini Neon  Waiting for 1 background task · 11m0s";
const BUSY = "  ⣽  Reading file...";
const lines = (...rows) => rows.join("\r\n");
const TRUST = lines("Accessing workspace:", "C:\\samples\\blue", "Do you trust the contents of this project?",
  "Antigravity CLI requires permission to read, edit, and execute files here.",
  "> Yes, I trust this folder", "  No, exit", "  ↑/↓ navigate · enter confirm", MODE.padStart(120));
const OLD_TRUST = TRUST.split("  ↑/↓")[0] + lines("  ↑/↓ Navigate · enter Confirm", "◆ Gemini 3.8 Flash │ blue", "▰▰▰▰▰ 100%");

async function fixture(t, command = AUTO) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 24) });
  const { defaults, owner, event, children } = terminalFakes();
  const { notes, ...mail } = paneMailbox();
  const host = createTerminalHost({ ...defaults, ...mail, authorize() {}, owner: () => owner, now: () => Date.now(), stallCheckMs: CHECK });
  t.after(() => host.dispose());
  const { sessionId } = await host.openForBot("bot-1", { label: "Sample", command });
  const child = children[0];
  child.data(command + "\r\n");
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const show = (screen) => child.data(CLEAR + screen);
  const sample = async (screen) => { show(screen); await advance(CHECK); };
  const resize = (cols) => host.resize(event, sessionId, cols, 30);
  const attend = (kind, text) => host.attendBot("bot-1", sessionId, kind, text);
  const finished = () => host.readBot("bot-1", { panesOnly: true }).panes[0].finished === true;
  return { child, notes, advance, show, sample, resize, attend, finished };
}

function screen(body, jobs = [], cols = 120, prompt = INPUT) {
  const rule = "─".repeat(cols);
  const count = jobs[0] === AGENT ? "1 subagent · /agents" : `${jobs.length} task(s) · /tasks`;
  const status = jobs.length ? `${MODE} · ${count}` : MODE;
  return lines(body, rule, prompt, rule, ...jobs, ...(jobs.length ? [rule] : []), "? for shortcuts" + status.padStart(cols - 15));
}

function limitMenu(running) {
  const rule = "─".repeat(120);
  return lines(rule, INPUT, rule, "Antigravity CLI  quota limit reached", "Quota limit reached  (Google AI Pro)",
    "> Upgrade to AI Ultra", "  You can upgrade to a Google AI Ultra plan to receive higher rate limits.",
    "  Add AI credits", "  Purchase top-up credits in your browser", "  Switch model",
    "  Continue with another available model (/model)", "  Not now", "  Wait until quota resets 10:22 AM",
    "Keyboard: ↑/↓ Navigate  enter Select  esc Close", (MODE + (running ? " · 1 task(s) · /tasks" : "")).padStart(120));
}

const LIMIT = lines("⚠ You've reached your Google AI Pro quota limit. Resets 6:18 PM.",
  "You can upgrade to a Google AI Ultra plan to receive higher rate limits.", "Upgrade to AI Ultra:",
  "https://example.org/upgrade", "Error ID: 00000000-aaaa-bbbb-cccc-000000000000-123");
const IDLE = screen("  All checks passed. Zero tasks running.", [], 120, ">");
const RUNNING = screen("  Waiting for the batch to finish.", [COMMAND]);

async function expectNote(f, minutes, pattern = new RegExp(`^STALLED: no screen change for ${minutes} min`)) {
  if (minutes > 2) {
    await f.advance(2 * MINUTE);
    assert.deepEqual(f.notes, []);
  }
  await f.advance((minutes > 2 ? minutes - 2 : minutes) * MINUTE - CHECK);
  assert.deepEqual(f.notes, []);
  await f.advance(CHECK);
  assert.equal(f.notes.length, 1);
  assert.equal(f.notes[0].scope.bot, "bot-1");
  assert.match(f.notes[0].text, pattern);
}

for (const [version, menu] of [["1.5", OLD_TRUST], ["1.6.7", TRUST]]) {
  test(`Gemini ${version} Auto confirms folder trust once and starts without a note`, async (t) => {
    const f = await fixture(t);
    f.show(menu);
    await f.advance(500);
    assert.deepEqual(f.child.writes, [AUTO + "\r", "\r"]);
    f.show(menu);
    await f.advance(1_000);
    assert.equal(f.child.writes.length, 2);
    for (const file of ["blue", "green", "red"]) {
      f.show(`  ⣽  Reading ${file}...`);
      await f.advance(MINUTE);
    }
    assert.deepEqual(f.notes, []);
  });

  test(`Gemini ${version} Ask leaves folder trust to the person`, async (t) => {
    const command = "agy -i 'check files'";
    const f = await fixture(t, command);
    await f.sample(menu);
    await expectNote(f, 2);
    assert.deepEqual(f.child.writes, [command + "\r"]);
  });
}

test("Gemini Auto waits for both pieces of the trust question at 80 columns", async (t) => {
  const f = await fixture(t);
  await f.resize(80);
  const menu = TRUST.replace(MODE.padStart(120), MODE.padStart(80));
  const split = menu.indexOf("  No, exit");
  f.show(menu.slice(0, split));
  await f.advance(1_000);
  assert.equal(f.child.writes.length, 1);
  f.child.data(menu.slice(split));
  await f.advance(500);
  assert.deepEqual(f.child.writes, [AUTO + "\r", "\r"]);
});

test("Gemini Auto drops a pending Enter if trust redraws with No selected", async (t) => {
  const f = await fixture(t);
  f.show(TRUST);
  await f.advance(400);
  f.show(TRUST.replace("> Yes", "  Yes").replace("  No,", "> No,"));
  await f.advance(1_000);
  assert.deepEqual(f.child.writes, [AUTO + "\r"]);
});

for (const [name, menu] of [
  ["No selected", TRUST.replace("> Yes", "  Yes").replace("  No,", "> No,")],
  ["different permission", TRUST.replace("read, edit", "delete, edit")],
  ["output below the menu", lines(TRUST, "  Here is what that means.")],
]) {
  test(`Gemini Auto ignores folder trust with ${name}`, async (t) => {
    const f = await fixture(t);
    f.show(menu);
    await f.advance(1_000);
    assert.deepEqual(f.child.writes, [AUTO + "\r"]);
  });
}

for (const [before, after] of [[120, 80], [80, 160]]) {
  test(`Gemini keeps waiting across a resize from ${before} to ${after} columns`, async (t) => {
    const f = await fixture(t);
    if (before !== 120) {
      await f.resize(before);
      await f.advance(CHECK);
    }
    const draw = (cols) => screen("  Waiting for the batch to finish.", [COMMAND], cols);
    await f.sample(draw(before));
    await f.advance(MINUTE);
    await f.resize(after);
    await f.sample(draw(after));
    await f.advance(2 * MINUTE);
    assert.deepEqual(f.notes, []);
  });
}

for (const resume of [true, false]) {
  test(`Gemini command ends and the helper ${resume ? "continues" : "stands still"}`, async (t) => {
    const f = await fixture(t);
    await f.sample(RUNNING);
    await f.advance(MINUTE);
    await f.sample(IDLE);
    if (resume) {
      for (const file of ["blue", "green", "red"]) {
        await f.advance(MINUTE);
        await f.sample(`  ⣽  Reading ${file}...`);
      }
      assert.deepEqual(f.notes, []);
    } else await expectNote(f, 2);
  });
}

for (const running of [false, true]) {
  const jobs = running ? [COMMAND] : [];
  for (const [name, text, pattern] of [
    ["quota menu", limitMenu(running), /^(?:LIMIT: Gemini|STALLED: .*quota limit)/s],
    ["quota line", screen(LIMIT, jobs), /^(?:LIMIT: Gemini|STALLED: .*quota limit)/s],
    ["error", screen("Error: Could not load the configuration.", jobs)],
    ["question", screen("  Which folder should I check next?", jobs)],
    ["menu", screen(lines("Choose an action", "> Retry", "  Cancel", "Keyboard: ↑/↓ Navigate  enter Select  esc Close"), jobs)],
  ]) {
    test(`Gemini ${name} wakes its bot in two minutes ${running ? "with" : "without"} a running command`, async (t) => {
      const f = await fixture(t);
      await f.sample(text);
      await expectNote(f, 2, pattern);
      assert.deepEqual(f.child.writes, [AUTO + "\r"]);
    });
  }
}

test("Gemini finished without a report wakes its bot in two minutes", async (t) => {
  const f = await fixture(t);
  await f.sample(IDLE);
  await expectNote(f, 2);
});

test("Gemini quota menu replaces a running command and starts its own two-minute clock", async (t) => {
  const f = await fixture(t);
  await f.sample(RUNNING);
  await f.advance(MINUTE);
  await f.sample(limitMenu(true));
  await expectNote(f, 2, /^(?:LIMIT: Gemini|STALLED: .*quota limit)/s);
});

test("Gemini's older quota line still sends LIMIT", async (t) => {
  const f = await fixture(t);
  await f.sample("You've reached your quota limit. Resets 3:00 PM.");
  await expectNote(f, 2, /^LIMIT: Gemini .*3:00 PM/);
});

for (const [engine, text, rest] of [
  ["agy", RUNNING, IDLE],
  ["claude", "⏵⏵ bypass permissions on · 1 shell · ← for agents", "⏵⏵ bypass permissions on"],
  ["codex", "1 background terminal running · /ps to view", "› "],
]) {
  test(`${engine} with DONE stays off the finished list until the command ends`, async (t) => {
    const f = await fixture(t, engine + " go");
    await f.sample(text);
    f.attend("report", "DONE Checks passed");
    assert.equal(f.finished(), false);
    await f.advance(31 * MINUTE);
    assert.equal(f.finished(), false);
    assert.deepEqual(f.notes, []);
    await f.sample(rest);
    assert.equal(f.finished(), true);
  });
}

for (const engine of ["claude", "codex", "grok", "muse"]) {
  test(`${engine} showing the Gemini task screen still stalls in two minutes`, async (t) => {
    const f = await fixture(t, engine + " go");
    await f.sample(RUNNING);
    await expectNote(f, 2);
    f.attend("report", "DONE Checked the example");
    assert.equal(f.finished(), true);
  });
}

for (const [name, quote] of [["trust menu", TRUST], ["task list", RUNNING], ["quota line", LIMIT], ["quota menu", limitMenu(true)]]) {
  test(`Gemini chat quoting a ${name} remains ordinary idle chat`, async (t) => {
    const f = await fixture(t);
    await f.sample(BUSY);
    await f.sample(screen(lines("  The example reads:", quote, "  That was the whole example.")));
    await expectNote(f, 2);
    assert.deepEqual(f.child.writes, [AUTO + "\r"]);
    f.attend("report", "DONE Read example");
    assert.equal(f.finished(), true);
  });
}

const HISTORY = "● Ran (node scripts/verify.mjs)";
const withJob = (body) => screen(lines(HISTORY, body), [COMMAND]);
const question = "  Which file should I check next?";
for (const [label, text, expected] of [
  ["question beside a command", withJob(question), 2],
  ["indented chooser beside a command", withJob(lines("  Choose a file", "  > blue", "    green", "  ↑/↓ navigate · enter confirm")), 2],
  ["idle over an old task row in chat", screen(lines(HISTORY, COMMAND, "  The task ended.")), 2],
]) {
  test(`review: ${label}`, async (t) => {
    const f = await fixture(t);
    await f.sample(text);
    let previous = 0;
    for (const minutes of [2, 30, 125]) {
      await f.advance((minutes - previous) * MINUTE);
      previous = minutes;
      if (f.notes.length) break;
    }
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, new RegExp(`^STALLED: no screen change for ${expected} min`));
  });
}

test("review: two jobs drop to one then none", async (t) => {
  const f = await fixture(t);
  await f.sample(screen("  Waiting.", [COMMAND, TIMER]));
  await f.advance(MINUTE);
  await f.sample(RUNNING);
  await f.advance(3 * MINUTE);
  assert.deepEqual(f.notes, []);
  await f.sample(IDLE);
  await expectNote(f, 2);
});

test("review: quoted task count on the last line of tool output after DONE", async (t) => {
  const f = await fixture(t);
  await f.sample(lines("● Read one file", "  Example status follows.", "  Example · 1 task(s) · /tasks"));
  f.attend("report", "DONE Checked the example");
  await f.advance(31 * MINUTE);
  assert.equal(f.finished(), true);
});

test("review: task ends while the worker is answering, then asks a question", async (t) => {
  const f = await fixture(t);
  await f.sample(RUNNING);
  await f.advance(MINUTE);
  await f.sample(BUSY);
  await f.sample(screen(question));
  await expectNote(f, 2);
});

test("review: idle chat quoting a current trust prompt during startup", async (t) => {
  const f = await fixture(t);
  await f.sample(screen(lines("  Example startup menu:", TRUST)));
  assert.deepEqual(f.child.writes, [AUTO + "\r"]);
});

test("review: the quoted menu is the last part of an answer before the input box appears", async (t) => {
  const f = await fixture(t);
  await f.sample(lines("● Ran (cat example.txt)", "  Here is the prompt you asked me to reproduce:", TRUST));
  assert.deepEqual(f.child.writes, [AUTO + "\r"]);
});

test("review: a single stalled quota menu during a sub-helper wait", async (t) => {
  const f = await fixture(t);
  await f.sample(screen("  Waiting for the review.", [AGENT]));
  await f.advance(MINUTE);
  await f.sample(limitMenu(true).replace("1 task(s) · /tasks", "1 subagent · /agents"));
  await expectNote(f, 2, /^(?:LIMIT: Gemini|STALLED: .*quota limit)/s);
});

test("review: reported command stays open under the quota menu", async (t) => {
  const f = await fixture(t);
  await f.sample(limitMenu(true));
  f.attend("report", "DONE Checked the files");
  await f.advance(31 * MINUTE);
  assert.equal(f.finished(), false);
  assert.deepEqual(f.notes, []);
});

test("review: a completed report clears after the last of two jobs", async (t) => {
  const f = await fixture(t);
  await f.sample(screen("  Waiting for both batches.", [COMMAND, TIMER]));
  f.attend("report", "DONE Checked the files");
  const both = f.finished();
  await f.sample(RUNNING);
  const one = f.finished();
  await f.sample(IDLE);
  assert.deepEqual([both, one, f.finished()], [false, false, true]);
});
