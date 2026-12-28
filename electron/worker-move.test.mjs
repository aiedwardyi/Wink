import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountService } from "../server/accounts.ts";
import { createPlaybookGate, PLAYBOOK_HOLD } from "../server/harness-playbook.ts";
import { permitted } from "../server/limit-rotation.ts";
import { createPaneOwners, paneOrigin } from "../server/pane-owners.ts";
import { testHome } from "../server/testing/test-home.ts";
import { createWorkerLaunch } from "../server/worker-launch.ts";
import { createWorkerMove } from "../server/worker-move.ts";
import { workerLaunchResponse } from "../server/worker-panes.ts";
import { createResumeAccount } from "../server/worker-resume.ts";
import { createWorkerTurns } from "../server/worker-turn.ts";
import { createPaneRuns } from "./pane-runs.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { recoverWorkers } from "./worker-resume.mjs";

const CARD = "Read the card and do it.";
const COMMAND = {
  claude: `claude --model opus --effort high --dangerously-skip-permissions '${CARD}'`,
  codex: `codex --model gpt-6.2-sol -c model_reasoning_effort='high' '${CARD}'`,
  antigravity: `agy --model gemini-4-hydrogen-medium --effort high --dangerously-skip-permissions -i '${CARD}'`,
  grok: `grok -m grok-4.7 --effort high --always-approve --trust '${CARD}'`,
};
const NAME = { claude: "Claude", codex: "Codex", grok: "Grok", gemini: "Gemini" };
const LIMIT = {
  antigravity: "You've reached your quota limit. Resets 3:00 PM.\r\n",
  claude: "  ⎿  You've hit your session limit · resets 3am (Asia/Seoul)\r\n\r\n  What do you want to do?\r\n  ❯ 1. Stop and wait for limit to reset\r\n    2. Upgrade your plan\r\n",
  codex: "■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/\r\ncodex/settings/usage to purchase more credits or try again at 10:14 PM.\r\n\r\n\r\n  Approaching rate limits\r\n  Switch to gpt-6-luna for lower credit usage?\r\n\r\n\r\n› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.\r\n  2. Keep current model\r\n",
  // A real Grok pane at its weekly limit, 120 columns wide.
  grok: "  Help improve Grok                                                                                 [Opt out] [Opt in]\r\n  Off by default. Opt-in to allow SpaceXSI to retain coding data, e.g., prompts, traces, & metrics,\r\n  for training and debugging purposes. Change anytime via settings.\r\n  Read Terms and Privacy Policy.\r\n  │\r\n  │  You hit your weekly limit.\r\n  │\r\n  │\r\n  │  1 (○) Upgrade tier      Upgrade to a higher tier for more usage\r\n  │  2 (○) Buy more credits  Purchase credits to keep using Grok Build\r\n  │  3 (○) Try Again         Resubmit the last prompt once you have usage again\r\n  │\r\n  │  ↑/↓ navigate · y copy                                                                            Enter:submit\r\n  │\r\n  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss  │  Ctrl+e:expand thinking\r\n",
};
const CONTINUE = "Your last step may not have finished. Check the real state first (git status, git log, remote branch, test output) and skip anything already done. Never redo a push, merge or release unless you confirm it did not happen; if unsure, report BLOCKED with what you found. Then continue the card.";
const sha = (text, as = "hex") => createHash("sha256").update(text).digest(as);
const until = (check) => vi.waitFor(check, { timeout: 6_000, interval: 5 });

const open = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const f of open.splice(0)) {
    f.release();
    await f.host.dispose();
  }
});

// Opens a conversation the way the installed programs do, one that began on another sign-in included.
function conversation(engine, home, args) {
  const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
  const from = engine === "claude" ? value("-r") : args[0] === "resume" ? args[1] : null;
  const id = engine === "claude" ? value("--session-id") ?? from : from ?? randomUUID();
  const file = (name) => engine === "claude" ? path.join(home, "projects", "C--work", `${name}.jsonl`)
    : path.join(home, "sessions", "2020", "01", "01", `rollout-2020-01-01T00-00-00-${name}.jsonl`);
  if (from && !fs.existsSync(file(from))) return { refused: engine === "claude" ? `No conversation found with session ID: ${from}` : `Error: No saved session found with ID ${from}. Run \`codex resume\` without an ID to choose from existing sessions.` };
  const old = from ? JSON.parse(fs.readFileSync(file(from), "utf8")) : { home, said: [] };
  if (old.home !== home && old.kept) return { refused: engine === "claude" ? "Nothing was sent: this session has held a conversation from an organization whose policy disables using it outside that organization."
    : "This thread was created with a different ChatGPT account or workspace. Sign in with the original account to resume it." };
  if (old.home !== home && engine === "claude" && !args.includes("--fork-session")) return { refused: "Nothing was sent: this session can't continue on your current sign-in." };
  return { id, from, file: file(id), said: old.said };
}

async function fixture(engine = "claude", { added = 2, auto = true, processes = null } = {}) {
  const root = fs.mkdtempSync(path.join(testHome(), "worker-move-"));
  fs.mkdirSync(path.join(root, "PowerShell", "7"), { recursive: true });
  fs.writeFileSync(path.join(root, "PowerShell", "7", "pwsh.exe"), "");
  const bases = {
    claude: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: path.join(root, "claude") } },
    codex: { driver: "codex", environment: { CODEX_HOME: path.join(root, "codex") } },
    antigravity: { driver: "antigravityAgent", environment: { HOME: root, USERPROFILE: root } },
    grok: { driver: "grokAgent", environment: { GROK_HOME: path.join(root, "grok") } },
  };
  const accounts = new AccountService(root, () => bases);
  const logins = { claude: ["claude"], codex: ["codex"], grok: ["grok"] };
  if (engine === "antigravity") logins.antigravity = ["antigravity"];
  for (const base of Object.keys(logins)) for (let i = 0; i < added; i++) logins[base].push((await accounts.identify((await accounts.add(base)).id, `${base}${i}`)).id);
  const number = (base, id) => logins[base].indexOf(id) + 1;
  const slots = Object.keys(logins).flatMap((base) => logins[base].map((id) => ({ id, base, engine: base === "antigravity" ? "gemini" : base, generation: accounts.get(id)?.generation ?? 0,
    identity: sha(`${base}${number(base, id)}@example.test`), loginKey: id })));
  const f = { root, logins, auto, clock: Date.UTC(2026, 9, 4), used: {}, taken: [], shells: [], programs: [], log: [], notes: [], events: [], quiet: false, held: null };
  open.push(f);
  f.home = (base, n) => n === 1 ? path.join(root, base) : accounts.get(logins[base][n - 1]).home;
  f.usage = vi.fn(async ({ selection }) => ({ retryAt: 0, report: { observedAt: new Date(f.clock).toISOString(),
    windows: ["five_hour", "seven_day"].map((id) => ({ id, usedPercent: f.used[selection.instanceId] ?? 10, resetsAt: null })) } }));
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: engine, driverKind: bases[engine].driver }, { approval: auto ? "auto" : "ask" }, () => f.auto);
  const resumeAccount = createResumeAccount({ accountAvailable: () => true,
    describeCached: async () => slots.map(({ id }) => ({ instanceId: id, snapshot: { state: "available", authenticated: true } })),
    get: (id) => ({ enabled: true, driverKind: bases[accounts.get(id)?.of ?? id].driver, account: accounts.get(id) }) }, accounts, () => bases);
  const launch = createWorkerLaunch({ enabled: () => added > 0, bases: () => bases, available: () => true, botAuto: () => f.auto,
    usage: async (_command, account) => { f.taken.push(account?.id); return {}; },
    resolveWorkerTurn: turns.resolveWorkerTurn, resumeAccount, accounts: () => accounts.snapshot });
  const prepare = createWorkerMove(launch, { account: resumeAccount, usage: f.usage, models: () => undefined, now: () => f.clock, rotation: {
    snapshot: () => structuredClone(slots), login: (id) => slots.find((slot) => slot.id === id), allowed: (slot) => permitted(root, slot), verify: async () => true,
    main: (base) => base, stored: () => undefined, label: (slot) => `${NAME[slot.engine]} ${number(slot.base, slot.id)}` } });
  const ledger = path.join(root, "pane-runs.json");
  f.ledger = () => JSON.parse(fs.readFileSync(ledger, "utf8"));

  const run = (child, line) => setImmediate(() => {
    const { ORBIT_PANE: pane, ORBIT_SESSION_AUTH: auth, ORBIT_SESSION_GENERATION: launchGeneration, CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME } = child.options.env;
    const [program, ...args] = [...line.replace(/^& /, "").matchAll(/'((?:[^']|'')*)'|(\S+)/g)].map(([, quoted, bare]) => bare ?? quoted.replaceAll("''", "'"));
    const home = program === "agy" && args[0] === "--gemini_dir" ? path.dirname(args[1]) : (program === "claude" ? CLAUDE_CONFIG_DIR : program === "grok" ? GROK_HOME : CODEX_HOME) ?? path.join(root, program);
    const prompt = args.find((arg) => arg.includes("card"));
    const entry = { engine: program, args, home, pane, child, cwd: child.options.cwd, prompt };
    f.log.push(`run ${f.programs.push(entry) - 1}`);
    child.entry = f.programs.length - 1;
    child.data(`\x1b]133;D;${pane};0\x07\x1b]133;C;${pane};${sha(line, "base64")}\x07${line}\r\n`);
    if (!NAME[program]) return;
    // Grok keeps no conversation another sign-in could open.
    if (program === "grok") return void Object.assign(entry, { said: [prompt] });
    const talk = conversation(program, home, args);
    if (talk.refused) return child.data(`${talk.refused}\r\n\x1b]133;D;${pane};1\x07`);
    Object.assign(entry, { id: talk.id, from: talk.from, file: talk.file, said: [...talk.said, prompt] });
    if (f.quiet === "unwritten") return;
    fs.mkdirSync(path.dirname(talk.file), { recursive: true });
    fs.writeFileSync(talk.file, JSON.stringify({ home, said: entry.said }));
    if (!f.quiet) expect(f.host.captureWorkerSession(`Bearer ${auth}`, { pane, launchGeneration, session_id: talk.id, cwd: child.options.cwd, transcript_path: talk.file, source: talk.from ? "resume" : "startup" })).toBe(true);
  });
  const spawn = (_shell, _args, options) => {
    let gone;
    const child = { pid: 1000 + f.log.length, options, writes: [], entry: "shell", exited: new Promise((resolve) => { gone = resolve; }), released: () => f.lost === true,
      onData(fn) { child.data = fn; }, onExit(fn) { child.exit = fn; }, resize() {},
      write(text) { child.writes.push(text); if (/^(?:&|claude|codex|grok) /.test(text)) run(child, text.trim()); },
      kill() {
        if (child.stopping) return;
        child.stopping = true;
        f.log.push(`stop ${child.entry}`);
        const end = () => { child.ended = true; f.log.push(`ended ${child.entry}`); child.exit?.({ exitCode: 1 }); gone(); };
        if (f.held) f.held.push(end);
        else setTimeout(end, 0);
      } };
    f.shells.push(child);
    return child;
  };
  f.hold = () => { f.held = []; };
  f.release = () => { for (const end of f.held?.splice(0) ?? []) end(); f.held = null; };
  f.alive = () => f.programs.filter((program) => !program.child.ended);

  const owner = { id: 1, isDestroyed: () => false, send: (channel, value) => f.events.push([channel, value]) };
  const mailbox = async () => { f.starting?.(); return { url: "http://127.0.0.1:9", token: "fixture", binDir: "C:/bin" }; };
  const notePane = async (_mail, scope, text) => { f.notes.push({ pane: scope.pane, text }); };
  const boot = () => {
    const runs = createPaneRuns(ledger);
    const owners = createPaneOwners({ caller: () => ({ botId: "bot", threadId: "thread" }), resolve: turns.resolveWorkerTurn, room: thread => thread });
    f.settled = () => owners.settled("thread");
    f.host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => root, platform: "win32", env: { ProgramFiles: root, SystemRoot: root, PATH: root },
      freeMemory: () => 8 * 1024 ** 3, setPriority() {}, stallCheckMs: 5, now: () => f.clock, paneRuns: runs, workerAccountsEnabled: added > 0, processes, mailbox, notePane,
      remote: { owner: async () => null, open: async () => ({ line: "& 'ssh' 'pc'" }) }, loadPty: () => ({ spawn }),
      workerLaunch: async (input) => {
        const { status, body } = await workerLaunchResponse({ url: "http://127.0.0.1:9", token: "fixture" }, "fixture", JSON.parse(JSON.stringify(input)), prepare, owners.claim, owners.started, f.check);
        f.answered?.(input);
        if (status !== 200) throw new Error(body.error);
        return body.launch;
      } });
    return runs;
  };
  boot();
  f.restart = async () => {
    f.clock += 5_000;
    await recoverWorkers({ runs: boot(), host: f.host, mailbox, notePane, wait: () => new Promise((resolve) => setImmediate(resolve)), polls: 200, settleMs: 0, retryMs: 0 });
  };
  f.open = async (label, command = COMMAND[engine], input = {}) => {
    const pane = await f.host.openForBot("bot", { label, cwd: root, command, caller: "turn", ...input });
    if (command) await until(() => expect(f.programs.some((program) => program.pane === pane.sessionId)).toBe(true));
    return pane;
  };
  f.listed = () => f.host.readBot("bot", { panesOnly: true }).panes;
  f.show = async (pane, text) => {
    const at = f.clock += 1_000;
    f.programs.findLast((program) => program.pane === pane.sessionId).child.data(`\x1b[2J\x1b[H${text}`);
    await until(() => expect(f.listed().find((row) => row.sessionId === pane.sessionId).changedAt).toBe(at));
  };
  f.limit = async (...panes) => {
    for (const pane of panes) await f.show(pane, LIMIT[engine]);
    f.clock += 121_000;
  };
  f.starts = async (count) => { await until(() => expect(f.programs).toHaveLength(count)); return f.programs[count - 1]; };
  return f;
}

describe.each(["claude", "codex"])("a %s helper at its usage limit", (engine) => {
  it("moves only the refused pane and names the account that took over", async () => {
    const f = await fixture(engine);
    const pane = await f.open("ONE");
    const model = engine === "claude" ? "opus" : "gpt-6.2-sol";
    await f.show(pane, engine === "claude" ? "  ⎿  This model is not available on your current plan."
      : "■ The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.");
    f.clock += 121_000;
    const next = await f.starts(2);
    await until(() => expect(next.said).toEqual([CARD, `Continuing with the ${NAME[engine]} 2 account. ${CONTINUE}`]));
    expect(next).toMatchObject({ engine, pane: pane.sessionId, home: f.home(engine, 2) });
    expect(f.notes.map(note => note.text)).toEqual([expect.stringContaining(`Switched to ${NAME[engine]} 2 in the same pane.`)]);
    expect(next.args).toContain(model);
    const other = await f.open("TWO");
    const fresh = await f.starts(3);
    expect(fresh).toMatchObject({ engine, pane: other.sessionId, home: f.home(engine, 1) });
    expect(fresh.args).toContain(model);
  });

  it("goes on with the next sign-in in the same pane, conversation and settings", async () => {
    const f = await fixture(engine);
    await f.open("BEFORE");
    const pane = await f.open("ONE");
    await f.open("AFTER");
    const rows = () => f.listed().map(({ sessionId, generation, label, cwd }) => ({ sessionId, generation, label, cwd }));
    const before = rows();
    const old = f.programs[1];
    const frames = [];
    f.host.watchBot("bot", pane.sessionId, { send: (frame) => { frames.push(frame); return 0; }, end: () => frames.push("ended"), drop() {} });
    f.events.length = 0;
    await f.limit(pane);
    const next = await f.starts(4);
    await until(() => expect(next.said).toEqual([CARD, `Continuing with the ${NAME[engine]} 2 account. ${CONTINUE}`]));
    expect(next).toMatchObject({ engine, pane: pane.sessionId, home: f.home(engine, 2), cwd: f.root });
    expect(next.args.join(" ")).toContain(engine === "claude" ? "--model opus --effort high --dangerously-skip-permissions" : "--model gpt-6.2-sol -c model_reasoning_effort=high");
    if (engine === "codex") expect(next.args).toContain("sandbox_mode='danger-full-access'");
    else expect(JSON.parse(fs.readFileSync(old.file, "utf8"))).toEqual({ home: f.home(engine, 1), said: [CARD] });
    expect(f.log.slice(-3)).toEqual(["stop 1", "ended 1", "run 3"]);
    expect(rows()).toEqual(before);
    expect(frames.slice(frames.findIndex(({ data }) => data === "\x1bc")).map(({ data }) => data).join("")).toContain(`Continuing with the ${NAME[engine]} 2 account.`);
    expect(frames.map(({ seq }) => seq)).toEqual(frames.map((_frame, index) => frames[0].seq + index));
    expect(f.events.filter(([channel]) => channel !== "terminal:data" && channel !== "terminal:activity")).toEqual([]);
    expect(f.notes).toEqual([]);
    const record = f.ledger().filter((row) => row.id === pane.sessionId);
    expect(record).toHaveLength(1);
    expect(record[0]).toMatchObject({ label: "ONE", state: "running", account: { id: f.logins[engine][1] }, session: { nativeId: next.id, accountId: f.logins[engine][1] } });
    await f.host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "go on\r" });
    expect(next.child.writes.at(-1)).toBe(engine === "claude" ? "go on\r" : "go on\x1b[1;2F\r");
  });

  it("a person typed in stays theirs on the next sign-in, one nobody typed in is finished with its report", async () => {
    const f = await fixture(engine);
    const theirs = await f.open("THEIRS");
    const twin = await f.open("TWIN");
    await f.host.inputBot("bot", { sessionId: theirs.sessionId, generation: theirs.generation, data: "Try this too\r" });
    await f.limit(theirs, twin);
    await f.starts(4);
    for (const pane of [theirs, twin]) {
      await f.show(pane, "● All done\r\n\r\n❯ \r\n");
      f.host.attendBot("bot", pane.sessionId, "report", "DONE All good");
    }
    expect(f.listed().filter((row) => row.finished).map((row) => row.label)).toEqual(["TWIN"]);
  });

  it("starts again on its card when the conversation may not open on the other sign-in", async () => {
    const f = await fixture(engine);
    const pane = await f.open("ONE");
    await until(() => expect(f.programs[0].file && fs.existsSync(f.programs[0].file)).toBe(true));
    fs.writeFileSync(f.programs[0].file, JSON.stringify({ home: f.home(engine, 1), said: [CARD], kept: true }));
    await f.limit(pane);
    const next = await f.starts(3);
    await until(() => expect(next.said).toHaveLength(1));
    expect(next).toMatchObject({ pane: pane.sessionId, home: f.home(engine, 2) });
    expect(next.said[0]).toBe(`${CARD} Continuing with the ${NAME[engine]} 2 account. The earlier conversation did not carry over, so read the card's progress file first. ${CONTINUE}`);
    expect(f.alive()).toEqual([next]);
    expect(f.notes).toEqual([]);
  });
});

for (const engine of ["antigravity", "grok"]) {
  it(`leaves a person's ${engine} helper in place at its limit`, async () => {
    const f = await fixture(engine);
    const pane = await f.open("THEIRS", undefined, { cols: 120, rows: 30 });
    await f.host.inputBot("bot", { ...pane, data: "Keep my work\r" });
    await f.limit(pane);
    await until(() => expect(f.notes).toHaveLength(1));
    expect(f.notes[0].text).toMatch(/^LIMIT:/);
    expect(f.programs).toHaveLength(1);
    expect(f.alive()).toEqual([f.programs[0]]);
  });
}

it("restarts a Gemini card on the next Google login in the same pane at quota", async () => {
  const f = await fixture("antigravity");
  const pane = await f.open("ONE");
  await f.limit(pane);
  const next = await f.starts(2);
  expect(next).toMatchObject({ engine: "agy", pane: pane.sessionId, home: f.home("antigravity", 2), cwd: f.root });
  expect(next.args.slice(2)).toEqual(["--model", "gemini-4-hydrogen-medium", "--effort", "high", "--dangerously-skip-permissions", "-i",
    `${CARD} Continuing with the Gemini 2 account. The earlier conversation did not carry over, so read the card's progress file first. ${CONTINUE}`]);
  expect(f.listed().map(row => row.label)).toEqual(["ONE"]);
  expect(f.log.slice(-3)).toEqual(["stop 0", "ended 0", "run 1"]);
  expect(f.notes[0].text).toContain("Gemini hit its usage limit and started again on Gemini 2");
});

const AHEAD = "The user asks: fix the header. Only read for now. Your card comes next.";

async function reading(engine = "codex", opening) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await fixture(engine);
  if (opening) f.answered = (input) => { if (input.command) f.settled(); };
  const pane = await f.open("ONE", COMMAND[engine].replace(CARD, AHEAD));
  const { child } = f.programs[0];
  const draw = (line) => child.data(`\x1b[2J\x1b[H${line}\r\n› `);
  draw("Reading the files.");
  f.checkNotes = () => vi.advanceTimersByTimeAsync(5);
  await f.checkNotes();
  const send = (text, enter) => f.host.sendBot("bot", { ...pane, text, caller: "turn", enter });
  const press = (data) => f.host.inputBot("bot", { ...pane, data });
  const note = (text) => f.host.attendBot("bot", pane.sessionId, "auto", text, { messageId: randomUUID(), sentAt: f.clock });
  const run = () => f.ledger().find((row) => row.id === pane.sessionId);
  return { f, pane, child, draw, send, press, note, run };
}

it.each(["draft", "cleared", "refused", "failed write"])("never starts a %s instruction on another sign-in", async (kind) => {
  const { f, pane, child, draw, send, run } = await reading("antigravity");
  const draft = "Read DRAFT.md and do it.";
  if (kind !== "failed write") await send(draft, false);
  if (kind === "cleared") {
    await send("\x15");
    await send("Check the other file.\r");
    draw("Check the other file.");
  } else if (kind !== "draft") {
    const write = child.write;
    child.write = () => { throw new Error("refused"); };
    await expect(send(kind === "refused" ? "\r" : draft)).rejects.toThrow("refused");
    child.write = write;
  }
  expect.soft(run().waits).toBe(kind !== "cleared");
  await f.show(pane, LIMIT.antigravity);
  await f.checkNotes();
  f.clock += 121_000;
  await f.checkNotes();
  const next = await f.starts(2);
  expect(next.prompt).not.toContain(draft);
  expect(next.prompt).toContain(kind === "cleared" ? "Check the other file." : AHEAD);
});

it.each(["in the box", "under a menu"])("keeps waiting while the program leaves the line %s after Enter", async (where) => {
  const { child, run, send } = await reading();
  const line = "Read DRAFT.md and do it.";
  child.write = (data) => child.data("\x1b[2J\x1b[H" + (where === "under a menu" && data.endsWith("\r") ? "❯ 1. Yes\r\n  2. No\r\nEnter to confirm" : `› ${line}${data.endsWith("\r") ? "\r\n" : ""}`));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = send(line, true);
  await vi.advanceTimersByTimeAsync(3000);
  expect((await result).undrawn).toBe(true);
  expect(run().session.template.args).toContain(AHEAD);
  expect(run().waits).toBe(true);
});

it("does not announce a line when the pane refuses the Enter after drawing", async () => {
  const { child, run, send, draw } = await reading();
  const line = "Read DRAFT.md and do it.";
  child.write = async (data) => {
    if (!data.endsWith("\r")) return child.data(`\x1b[2J\x1b[H› ${line}`);
    draw(line);
    throw new Error("refused");
  };
  await expect(send(line, true)).rejects.toThrow("refused");
  expect(run().session.template.args).toContain(AHEAD);
});

it("keeps Enter behind a write the pane echoes before acknowledging", async () => {
  const { child, run, send, draw } = await reading();
  const line = "Read JOB.md and do it.";
  child.write = async (data) => {
    if (data.endsWith("\r")) return draw(line);
    child.data(`\x1b[2J\x1b[H› ${line}`);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await send(line, true);
  expect(run().session.template.args).toContain(line);
});

it.each(["bot", "keys", "mixed"])("keeps the complete instruction from %s and delivers its answer", async (how) => {
  const { f, send, press, draw, note, run } = await reading();
  const line = "Read 작업 1.md and do it.";
  await (how === "bot" ? send("Read ") : press("Read "));
  await (how === "keys" ? press("작업 1.md and do it.") : send("작업 1.md and do it."));
  await (how === "bot" ? send("\r") : press("\r"));
  draw(line);
  await f.checkNotes();
  note("The header is fixed.");
  f.settled();
  f.clock += 5 * 60 * 60_000;
  await f.checkNotes();
  expect(f.notes.map(({ text }) => text)).toEqual(["The header is fixed."]);
  expect(run().session.template.args).toContain(line);
});

it.each(["keys", "bot"])("keeps pieces written by %s before the first acknowledgement", async (how) => {
  const { child, draw, send, press, run, f } = await reading();
  child.write = () => new Promise((resolve) => setImmediate(resolve));
  f.check = vi.fn(async () => ({}));
  const write = how === "bot" ? send : press;
  const line = "Read JOB.md and do it.";
  await Promise.all([write("Read "), write("JOB.md and do it."), write("\r")]);
  draw(line);
  if (how === "bot") expect(f.check.mock.calls.at(-1)[2]).toBe(line);
  expect(run().session.template.args).toContain(line);
});

it.each(["opening", "claim", "lost notice"])("asks about the opening turn before the reminder after a late %s", async (when) => {
  const { f, pane, send } = await reading("claude", when === "opening");
  if (when === "claim") {
    f.answered = (input) => { if (input.caller) f.settled(); };
    await send("Still typing", false);
  }
  if (when === "lost notice") f.settled();
  await f.show(pane, "Ready.\r\n");
  await f.checkNotes();
  f.clock += 5 * 60 * 60_000;
  await f.checkNotes();
  expect(f.notes.map(({ text }) => text)).toEqual([expect.stringContaining("It waits for its card")]);
});

it.each(["Resume", "a move"])("keeps the reminder across a redraw and %s", async (how) => {
  const { f, pane } = await reading("claude", true);
  await f.show(pane, "Ready.\r\n");
  await f.checkNotes();
  f.clock += 121_000;
  await f.checkNotes();
  expect(f.notes).toHaveLength(1);
  await f.show(pane, "New version available.\r\n");
  await f.checkNotes();
  f.clock += 121_000;
  await f.checkNotes();
  expect.soft(f.notes).toHaveLength(1);
  if (how === "Resume") {
    await f.host.dispose();
    await f.restart();
  } else {
    await f.show(pane, LIMIT.claude);
    await f.checkNotes();
    f.clock += 121_000;
    await f.checkNotes();
  }
  const next = await f.starts(2);
  await f.show({ sessionId: next.pane }, "Ready again.\r\n");
  await f.checkNotes();
  f.clock += 121_000;
  await f.checkNotes();
  if (how === "Resume") await until(() => expect(f.notes.some(({ text }) => text.startsWith("RESUMED:"))).toBe(true));
  expect(f.notes.filter(({ text }) => text.includes("It waits for its card"))).toHaveLength(1);
});

it("keeps a person's confirmed send out of the bot's launch check", async () => {
  const { f, child, pane, run, draw } = await reading();
  const line = "Read JOB.md and do it.";
  f.check = vi.fn(async () => ({ hold: PLAYBOOK_HOLD }));
  await f.host.sendBot("bot", { ...pane, text: line + "\r" }, { typed: true });
  expect(child.writes.at(-1)).toContain(line);
  draw(line);
  expect(f.check).not.toHaveBeenCalled();
  expect(run().session.template.args).toContain(line);
});

it.each(["on time", "late"])("only delivers the card's answer when the reading reply arrives %s", async (timing) => {
  const { f, pane, send, note, draw, run } = await reading();
  const { file } = f.programs[0];
  fs.writeFileSync(file, "");
  const record = async (type) => {
    const timestamp = new Date(f.clock += 1000).toISOString();
    fs.appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp, payload: { type } }) + "\n");
    await f.host.readTurns();
  };
  await record("task_started");
  f.clock += 1000;
  await send("Read FINAL.md and do it.\r");
  draw("Read FINAL.md and do it.");
  await record("task_complete");
  const sentAt = f.clock;
  if (timing === "on time") note("Finished reading.");
  await record("task_started");
  if (timing === "late") f.host.attendBot("bot", pane.sessionId, "auto", "Finished reading.", { messageId: randomUUID(), sentAt });
  f.clock += 90_001;
  await f.checkNotes();
  await record("task_complete");
  expect.soft(run().state).toBe("running");
  note("Fixed the header.");
  f.clock += 90_001;
  await f.checkNotes();
  expect(f.notes.map(({ text }) => text)).toEqual(["Fixed the header."]);
});

it.each(["", "## Purpose: Fix the header.\n", "## Purpose\nFix the header.\n"])("holds the whole line before typing the last part of a card with %j", async (heading) => {
  const { f, child, send, press } = await reading();
  const revert = { sha: "6cf938e74", at: 0, subject: "revert: header (#1595)", pr: 1595, files: ["a.ts"], undid: { prs: [1587], shas: [] } };
  const gate = createPlaybookGate("BODY", (file) => file === path.join(f.root, "FIX.md") ? `# FIX\n${heading}## Files\na.ts` : undefined, { reverts: { hit: async () => ({ file: "a.ts", revert }) }, enforce: true }, () => false);
  f.check = (bot, thread, line, cwd) => gate.check(thread, line, cwd, true);
  await press("Read FI");
  const before = [...child.writes];
  const last = "X.md and do it.\r";
  expect((await send(last)).hold).toBe(PLAYBOOK_HOLD);
  gate.read("thread");
  const answer = await send(last);
  expect(answer.hold).toContain("1595");
  expect(child.writes).toEqual(before);
});

describe.each(["claude", "codex", "antigravity", "grok"])("a %s helper opened ahead of its card", (engine) => {
  const LATER = "Read D:/cards/ONE.md and do it.";
  const NONE = "You have no card yet: only read, change nothing. Your card comes next.";
  // Gemini and Grok start again on the next sign-in; Claude and Codex open their conversation again after a restart.
  const again = async (typed) => {
    const f = await fixture(engine);
    const pane = await f.open("ONE", COMMAND[engine].replace(CARD, AHEAD), { cols: 120, rows: 30 });
    if (typed) {
      for (const text of [`\x1b[200~${LATER}\x1b[201~`, "\r"]) await f.host.sendBot("bot", { ...pane, text, caller: "turn" });
      f.programs[0].child.data(`${LATER}\r\n› `);
    }
    if (engine === "grok" || engine === "antigravity") await f.limit(pane);
    else {
      await until(() => expect(f.programs[0].file && fs.existsSync(f.programs[0].file)).toBe(true));
      await f.host.dispose();
      await f.restart();
    }
    const next = await f.starts(2);
    await until(() => expect(f.notes).toHaveLength(1));
    return { f, next, template: f.ledger().find((run) => run.id === next.pane).session.template.args };
  };

  it("goes on with the card that was typed later", async () => {
    const { f, next, template } = await again(true);
    expect(template).toContain(LATER);
    expect(template.join(" ")).not.toContain("Your card comes next");
    expect(next.prompt).toMatch(/Then continue the card\.$/);
    expect(next.prompt.startsWith(LATER)).toBe(engine === "grok" || engine === "antigravity");
    expect(f.listed().map((row) => row.label)).toEqual(["ONE"]);
  });

  it("still only reads when none was typed, and its bot is told", async () => {
    const { f, next, template } = await again(false);
    expect(template).toContain(AHEAD);
    expect(next.prompt.endsWith(NONE)).toBe(true);
    expect(next.prompt).not.toContain("the card");
    f.settled();
    await f.show({ sessionId: next.pane }, "I have read the header.\r\n");
    f.clock += 121_000;
    await until(() => expect(f.notes).toHaveLength(2));
    expect(f.notes[1].text).toMatch(/^STALLED: [^]*It waits for its card/);
  });
});

describe("a grok helper at its usage limit", () => {
  const FREE = "    ♦ Create TASK.progress.md +5/-3\r\n    ♦ Thought for 1.1s\r\n    ♦ Ran fetch Langfuse, Phoenix, Opik, MLflow, Weave, TruLens\r\n [Click here to Upgrade] or use Ctrl+O\r\n │\r\n │  You hit your free usage limit.\r\n │\r\n │\r\n │  1 (○) Upgrade to SuperGrok        For everyday coding and productivity tasks\r\n │  2 (○) Upgrade to SuperGrok Plus   Significantly higher usage and rate limits\r\n │  3 (○) Upgrade to SuperGrok Heavy  Get the most out of Grok Build. Highest usage limits.\r\n │\r\n │  ↑/↓ navigate · y copy                                                                              Enter:submit\r\n │\r\n Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss  │  Ctrl+e:expand thinking\r\n";
  const WIDE = { cols: 120, rows: 30 };
  it.each([["weekly", LIMIT.grok], ["free usage", FREE]])("ends the program at its %s limit, then starts its task again on the next sign-in in the same pane", async (_name, screen) => {
    const f = await fixture("grok");
    const pane = await f.open("ONE", undefined, WIDE);
    await f.show(pane, screen);
    f.clock += 121_000;
    const next = await f.starts(2);
    expect(next).toMatchObject({ engine: "grok", pane: pane.sessionId, home: f.home("grok", 2), cwd: f.root });
    expect(next.said).toEqual([`${CARD} Continuing with the Grok 2 account. The earlier conversation did not carry over, so read the card's progress file first. ${CONTINUE}`]);
    expect(next.args.join(" ")).toContain("-m grok-4.7 --effort high --always-approve --trust");
    expect(f.log.slice(-3)).toEqual(["stop 0", "ended 0", "run 1"]);
    expect(f.alive()).toEqual([next]);
    expect(f.listed().map((row) => row.label)).toEqual(["ONE"]);
    await until(() => expect(f.notes).toEqual([{ pane: pane.sessionId,
      text: `LIMIT: Grok hit its usage limit and started again on Grok 2 in the same pane. Its conversation did not carry over, so it reads its task again and goes on from the work in ${f.root}.` }]));
  });

  it("with no Grok sign-in left gets a LIMIT note and stays as it is", async () => {
    const f = await fixture("grok");
    for (const id of f.logins.grok) f.used[id] = 100;
    await f.limit(await f.open("ONE", undefined, WIDE));
    await until(() => expect(f.notes).toHaveLength(1));
    expect(f.notes[0].text).toMatch(/^LIMIT: Grok hit its usage limit\. Its work so far stays in .+\. Send "continue" after the reset, or move the job to another engine\./);
    expect(f.programs).toHaveLength(1);
    expect(f.log.filter((line) => line.startsWith("stop"))).toEqual([]);
  });

  it("without a saved run gets a LIMIT note and stays as it is", async () => {
    const f = await fixture("grok", { added: 0 });
    await f.limit(await f.open("ONE", undefined, WIDE));
    await until(() => expect(f.notes).toHaveLength(1));
    expect(f.notes[0].text).toMatch(/^LIMIT: Grok hit its usage limit\. Its work so far stays in .+\. Send "continue" after the reset, or move the job to another engine\.$/);
    expect(f.programs).toHaveLength(1);
  });
});

it("with no sign-in of that AI left the bot gets one note that names the next AI with room", async () => {
  const f = await fixture();
  for (const id of [...f.logins.claude, f.logins.codex[0]]) f.used[id] = 100;
  const pane = await f.open("ONE");
  await f.limit(pane);
  await until(() => expect(f.notes).toHaveLength(1));
  expect(f.notes[0].text).toBe(`LIMIT: Claude hit its usage limit (resets 3am (Asia/Seoul)). Its work so far stays in ${f.root}. Send "continue" after the reset, or move the job to another engine. Next in the Usage order with room: Codex 2.`);
  await f.limit(await f.open("TWO"));
  await until(() => expect(f.notes).toHaveLength(2));
  expect(f.notes.map((note) => note.pane)).toEqual(f.listed().map((row) => row.sessionId));
  expect(f.programs).toHaveLength(2);
});

it("with one sign-in per AI the note names the next AI too", async () => {
  const f = await fixture("claude", { added: 0 });
  await f.limit(await f.open("ONE"));
  await until(() => expect(f.notes).toHaveLength(1));
  expect(f.notes[0].text).toMatch(/move the job to another engine\. Next in the Usage order with room: Codex 1\.$/);
  expect(f.programs).toHaveLength(1);
});

it("skips a reserved sign-in", async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.root, "reserved-logins.json"), JSON.stringify(["claude:claude2@example.test"]));
  await f.limit(await f.open("ONE"));
  expect((await f.starts(2)).home).toBe(f.home("claude", 3));
  expect(f.usage.mock.calls.map(([{ selection }]) => selection.instanceId)).toEqual([f.logins.claude[2]]);
});

it("tries each sign-in once when the limits follow each other", async () => {
  const f = await fixture();
  const pane = await f.open("ONE");
  for (const n of [2, 3]) {
    await f.limit(pane);
    const next = await f.starts(n);
    expect(next.home).toBe(f.home("claude", n));
    await until(() => expect(next.said).toHaveLength(n));
  }
  await f.limit(pane);
  await until(() => expect(f.notes).toHaveLength(1));
  expect(f.programs).toHaveLength(3);
});

it("moves three helpers once each and not onto a sign-in the fresh check calls full", async () => {
  const f = await fixture();
  const second = f.logins.claude[1];
  f.used = { get [second]() { return f.taken.includes(second) ? 100 : 10; } };
  const panes = [await f.open("ONE"), await f.open("TWO"), await f.open("THREE")];
  await f.limit(...panes);
  await f.starts(6);
  const moved = f.programs.slice(3);
  expect(moved.map((program) => program.pane).toSorted()).toEqual(panes.map((pane) => pane.sessionId).toSorted());
  expect(moved.map((program) => program.home).toSorted()).toEqual([f.home("claude", 2), f.home("claude", 3), f.home("claude", 3)].toSorted());
  expect(f.alive()).toHaveLength(3);
  expect(f.listed().map((row) => row.label)).toEqual(["ONE", "TWO", "THREE"]);
  expect(f.notes).toEqual([]);
});

it.each([
  ["codex", COMMAND.codex, "sandbox_mode='read-only'", "danger-full-access"],
  ["claude", `claude --permission-mode plan '${CARD}'`, "--permission-mode plan", "--dangerously-skip-permissions"],
])("keeps a read-only %s helper read-only", async (engine, command, kept, never) => {
  const f = await fixture(engine, { auto: false });
  const pane = await f.open("ONE", command);
  f.auto = true;
  await f.limit(pane);
  const next = await f.starts(2);
  expect(next.home).toBe(f.home(engine, 2));
  expect(next.args.join(" ")).toContain(kept);
  expect(next.args.join(" ")).not.toContain(never);
});

describe("a restart in the middle leaves one helper", () => {
  it("while the limited program is ending", async () => {
    const f = await fixture();
    const pane = await f.open("ONE");
    f.hold();
    await f.limit(pane);
    await until(() => expect(f.log).toContain("stop 0"));
    const quit = f.host.dispose();
    f.release();
    await quit;
    await f.restart();
    expect(f.programs).toHaveLength(2);
    expect(f.alive()).toEqual([f.programs[1]]);
    expect(paneOrigin("bot", f.programs[1].pane)).toBe("thread");
    expect(f.programs[1]).toMatchObject({ home: f.home("claude", 1), from: f.programs[0].id });
    expect(f.notes.map((note) => note.text)).toEqual(["RESUMED: ONE (claude)."]);
  });

  it.each([["had not written its copy", "unwritten", 0], ["had not confirmed its start", "unconfirmed", 1]])("after the new program started but %s", async (_name, quiet, from) => {
    const f = await fixture();
    const pane = await f.open("ONE");
    f.quiet = quiet;
    await f.limit(pane);
    const next = await f.starts(2);
    await until(() => expect(next.id).toBeTruthy());
    await f.host.dispose();
    f.quiet = false;
    await f.restart();
    expect(f.programs).toHaveLength(3);
    expect(f.alive()).toEqual([f.programs[2]]);
    expect(paneOrigin("bot", f.programs[2].pane)).toBe("thread");
    expect(f.programs[2]).toMatchObject({ home: f.home("claude", 2), from: f.programs[from].id });
    expect(f.programs[2].said[0]).toBe(CARD);
    expect(f.notes.map((note) => note.text)).toEqual(["RESUMED: ONE (claude)."]);
    expect(f.ledger().filter((row) => row.state === "running")).toHaveLength(1);
  });
});

it.each(["its program ends", "the next one starts"])("a pane closed while %s starts nothing", async (when) => {
  const f = await fixture();
  const [closed, moves] = [await f.open("CLOSED"), await f.open("MOVES")];
  let closing;
  const close = () => { f.starting = null; closing = f.host.closeForBot("bot", closed.sessionId); };
  if (when === "its program ends") f.hold();
  else f.starting = close;
  await f.limit(closed);
  await until(() => expect(f.log).toContain("stop 0"));
  if (f.held) close();
  f.release();
  await until(() => expect(closing).toBeTruthy());
  await closing;
  await f.limit(moves);
  expect((await f.starts(3)).pane).toBe(moves.sessionId);
  expect(f.shells.filter((shell) => !shell.ended)).toHaveLength(1);
  expect(f.listed().map((row) => row.label)).toEqual(["MOVES"]);
  expect(f.notes).toEqual([]);
});

it("what a person types while the programs change places reaches the new one", async () => {
  const f = await fixture();
  const pane = await f.open("ONE");
  f.hold();
  await f.limit(pane);
  await until(() => expect(f.log).toContain("stop 0"));
  const sent = f.host.inputBot("bot", { ...pane, data: "note this" });
  f.release();
  const next = await f.starts(2);
  await sent;
  expect(next.child.writes.at(-1)).toBe("note this");
  expect(f.programs[0].child.writes).not.toContain("note this");
});

it("a line sent while the programs change places is typed into the new one", async () => {
  const f = await fixture();
  const pane = await f.open("ONE");
  f.hold();
  await f.limit(pane);
  await until(() => expect(f.log).toContain("stop 0"));
  const sent = f.host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "note this", enter: true });
  f.release();
  const next = await f.starts(2);
  await until(() => expect(next.child.writes.at(-1)).toBe("note this"));
  next.child.data("\x1b[2J\x1b[H❯ note this");
  await until(() => expect(next.child.writes.at(-1)).toBe("\r"));
  next.child.data("\x1b[2J\x1b[H❯ note this\r\n\r\n❯ ");
  expect(await sent).toMatchObject({ sessionId: pane.sessionId });
  expect((await sent).undrawn).toBeUndefined();
  expect(f.programs[0].child.writes.join("")).not.toContain("note this");
});

it.each([["1", { enter: true }], ["\r", {}]])("the key %j for the question of the old program goes into no other one", async (text, line) => {
  const f = await fixture();
  const pane = await f.open("ONE");
  f.hold();
  await f.limit(pane);
  await until(() => expect(f.log).toContain("stop 0"));
  const sent = expect((async () => f.host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text, ...line }))()).rejects.toThrow(/stale/);
  f.release();
  await sent;
  expect((await f.starts(2)).child.writes).not.toContain(text);
});

// The next sign-in is being looked for until the answer is called.
async function choosing(f, pane, screen) {
  const usage = f.usage.getMockImplementation();
  let choose;
  const chosen = new Promise((resolve) => { choose = resolve; });
  f.usage.mockImplementation(async (asked) => { await chosen; return usage(asked); });
  await f.show(pane, screen);
  f.clock += 121_000;
  await until(() => expect(f.usage).toHaveBeenCalled());
  return choose;
}
const sender = (f, { sessionId, generation }) => (text) => f.host.sendBot("bot", { sessionId, generation, text, enter: true }).then(() => "sent", (cause) => cause.message);

it.each([
  ["claude", "goes on in the new one with its conversation", LIMIT.claude.split("\r\n\r\n")[0]],
  ["grok", "is not sent when that starts again on its card", LIMIT.grok],
])("a line that waits while the next sign-in of %s is chosen %s", async (engine, _name, screen) => {
  const f = await fixture(engine);
  const pane = await f.open("ONE", undefined, { cols: 120, rows: 30 });
  const choose = await choosing(f, pane, screen);
  const send = sender(f, pane);
  const [first, second] = [send("the first line"), send("the second line")];
  choose();
  const next = await f.starts(2);
  expect(await first).toMatch(/stale/);
  if (engine === "claude") {
    await until(() => expect(next.child.writes.at(-1)).toBe("the second line"));
    next.child.data("\x1b[2J\x1b[H❯ the second line");
    await until(() => expect(next.child.writes.at(-1)).toBe("\r"));
    next.child.data("\x1b[2J\x1b[H❯ the second line\r\n\r\n❯ ");
    expect(await second).toBe("sent");
  } else {
    expect(await second).toMatch(/stale/);
    expect(next.child.writes.join("")).not.toContain("line");
  }
  expect(f.programs[0].child.writes.join("")).not.toContain("the second line");
});

it("an answer that the change of sign-in cut off does not hide the next limit", async () => {
  const f = await fixture();
  const pane = await f.open("ONE");
  const choose = await choosing(f, pane, LIMIT.claude);
  const { setTimeout: later } = globalThis;
  const looks = [];
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...rest) => ms === 100 ? looks.push(run) : later(run, ms, ...rest));
  const answer = sender(f, pane)("1");
  choose();
  await f.starts(2);
  timer.mockRestore();
  for (const look of looks) look();
  expect(await answer).toMatch(/stale/);
  await f.limit(pane);
  await f.starts(3);
});

it.each([
  ["its process list fails", { list: async () => { throw new Error("no process list"); }, stop() {} }, false],
  ["its worker host is lost", null, true],
])("starts nothing when the limited program may still run: %s", async (_name, processes, lost) => {
  const f = await fixture("claude", { processes });
  f.hold();
  await f.limit(await f.open("ONE"));
  await until(() => expect(f.log).toContain("stop 0"));
  f.lost = lost;
  f.release();
  await until(() => expect(f.notes).toHaveLength(1));
  expect(f.notes[0].text).toMatch(/^EXITED/);
  expect(f.programs).toHaveLength(1);
});

describe("leaves alone", () => {
  const AUTO = "  ⎿  You've hit your session limit · resets 9:20pm (Asia/Seoul)\r\n\r\n● Usage limit reached · continuing automatically at 9:20pm · esc to cancel\r\n";
  const CAP = "  ⎿  You've reached your Fable limit. Switch to another model, or manage usage credits at\r\n     https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.\r\n";
  const act = {
    reported: (f, pane) => f.host.attendBot("bot", pane.sessionId, "report", "DONE fixture"),
    typed: (f, pane) => f.host.inputBot("bot", { ...pane, data: "x" }),
    sent: (f, pane) => f.host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "continue\r" }),
    closed: (f, pane) => f.host.closeForBot("bot", pane.sessionId),
  };
  it.each([
    ["a helper that already reported", "claude", LIMIT.claude, { after: act.reported }, null],
    ["a helper a person typed into after the limit showed", "claude", LIMIT.claude, { after: act.typed }, /^LIMIT: Claude hit its usage limit .* another engine\.$/],
    ["a helper the bot wrote to after the limit showed", "claude", LIMIT.claude, { after: act.sent }, /^LIMIT: Claude hit its usage limit .* another engine\.$/],
    ["a helper that was closed", "claude", LIMIT.claude, { after: act.closed }, null],
    ["a model cap", "claude", CAP, {}, /^LIMIT: Claude hit its Fable limit\. .* another engine\.$/],
    ["a pane Claude continues by itself", "claude", AUTO, {}, /^LIMIT: .* It resumes by itself at 9:20pm\.$/],
    ["a helper launched on a named account", "claude", LIMIT.claude, { command: (f) => `$env:CLAUDE_CONFIG_DIR='${f.home("claude", 2)}'; ${COMMAND.claude}` }, /^LIMIT: Claude hit its usage limit .* another engine\.$/],
    ["a helper on another PC", "claude", LIMIT.claude, { input: { host: "pc" } }, /^LIMIT: Claude hit its usage limit .* another engine\.$/],
    ["a limit quoted in a diff", "claude", "  Update(tests/limits.ts)\r\n+// Claude example: You've hit your session limit · resets 3pm (Asia/Seoul)\r\n", {}, /^STALLED/],
    ["a limit quoted in a log", "codex", "tests/limits.ts:12: ■ You've hit your usage limit. Upgrade your plan or try again at 5:49 AM.\r\n", {}, /^STALLED/],
  ])("%s", async (_name, engine, screen, { after, command, input }, note) => {
    const f = await fixture(engine);
    const alone = await f.open("ALONE", command?.(f), input);
    const moves = await f.open("MOVES");
    await f.show(alone, screen);
    f.clock += 1_000;
    await after?.(f, alone);
    await f.limit(moves);
    expect((await f.starts(3)).pane).toBe(moves.sessionId);
    if (note) await until(() => expect(f.notes).toEqual([{ pane: alone.sessionId, text: expect.stringMatching(note) }]));
    else expect(f.notes).toEqual([]);
    f.clock += 30_000;
    expect(f.log.filter((line) => line.startsWith("stop"))).toEqual(after === act.closed ? ["stop 0", "stop 1"] : ["stop 1"]);
  });

  it("a plain shell", async () => {
    const f = await fixture();
    const shell = await f.host.openForBot("bot", { label: "SHELL", cwd: f.root });
    await f.host.sendBot("bot", { ...shell, text: "type notes.txt\r" });
    const moves = await f.open("MOVES");
    await f.limit(moves);
    expect((await f.starts(2)).pane).toBe(moves.sessionId);
    expect(f.notes).toEqual([]);
  });
});
