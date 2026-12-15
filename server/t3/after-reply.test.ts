import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { reactionSystemGuidance, reactionToolGuidance } from "../../shared/reactions.ts";
import { peerAgentsSystemPrompt } from "../chief-of-staff.ts";
import { CREDENTIAL_PROMPT } from "../wink-guide.ts";
import { renderSkillInstructions, selectBundledSkills } from "../skill-library.ts";
import { TASK_STATE_GUIDANCE } from "../task-asks.ts";
import { DATA_DIR, detailedRepliesEnabled } from "../config.ts";
import { createMemoryPass } from "../memory-pass.ts";
import { captureReplyPictures } from "../reply-pictures.ts";
import { Store, redactBotAuthored } from "../store.ts";
import { memoryFileRaw, memorySystemPrompt, workspaceDir } from "../workspace.ts";
import { createVerifyAuto } from "../verify-auto.ts";
import { turnRegistry } from "../turn-registry.ts";
import { history } from "./history.ts";
import { chatGuidance } from "./guidance.ts";
import { chatLifecycle } from "./lifecycle.ts";

type Starts = { emit(frame: unknown): void; send(...args: unknown[]): Promise<unknown> };
const { threadStarts } = await vi.importActual<{ threadStarts: (...args: unknown[]) => Starts }>("./starts.mjs");

// Execute the actual server bindings without starting listeners or opening accounts.
const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
const functions = parsed.statements.filter(ts.isFunctionDeclaration);
const body = (name: string) => functions.find(fn => fn.name?.text === name)?.getText(parsed) ?? "";
const app = source.slice(source.indexOf(".createApp({", source.indexOf("const t3:")));
const context = app.slice(app.indexOf("context({"), app.indexOf("pin: ("));
function fixture() {
  const store = new Store(() => ({ instanceId: "codex", model: "current" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { id, threadId } = bot;
  const folder = workspaceDir(id);
  mkdirSync(folder, { recursive: true });
  const attachments = join(DATA_DIR, "attachments");
  const memorySleep = { onTurn: vi.fn(), onSettled: vi.fn() };
  const memoryPass = { onTurn: vi.fn(), onSettled: vi.fn() };
  const boardCalls = { turnEnded: vi.fn() };
  const verifyAuto = { event: vi.fn(), settled: vi.fn() };
  const scope = {
    store, memoryPass, memorySleep, boardCalls, verifyAuto, captureReplyPictures, redactBotAuthored,
    ATTACHMENTS_DIR: attachments, botOutputRoots: () => [folder], ownNoteEngine: () => true,
    readOnlyRoomTurn: () => false, onRoomLane: () => false,
    renderSkillInstructions, selectBundledSkills, chatGuidance, registry: { get: () => ({ driverKind: "codex" }) }, notOwnerChats: () => new Set(), turnRegistry,
    terminalIntegration: () => ({}), agentsIntegration: () => ({}), teamReports: { prompt: () => " reports hint" },
    projectFolderPrompt: () => " folder hint", projectNotesPrompt: () => " notes hint", aboutYouPrompt: () => " about hint",
    ensureWorkspace: () => folder, memorySystemPrompt: () => " memory hint", memoryNotesEnabled: () => true, cfg: {},
    keepGoing: { rules: () => " agentic hint" }, detailedRepliesEnabled, CREDENTIAL_PROMPT,
    ROUTINE_GUIDANCE: "routine hint", TASK_STATE_GUIDANCE, SHOW_IMAGE_GUIDANCE: "picture hint",
    ALWAYS_REPLY_INSTRUCTIONS: " short reply", DETAILED_REPLY_INSTRUCTIONS: " long reply", DEFAULT_RULES: " default rules",
    setImmediate: (fn: () => void) => fn(),
  };
  const bindings = (overrides = {}) => {
    const deps = { ...scope, ...overrides };
    const code = ["replyStarted", "replySettled", "replyPictures"].map(body).join("\n") +
      "\nreturn { " + context + " replyStarted, replySettled, replyPictures };";
    return new Function(...Object.keys(deps), ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText)(...Object.values(deps));
  };
  function connect(overrides = {}) {
    const noop = () => {};
    const hooks = chatLifecycle({
      ...bindings(overrides), store, workerTurns: { capture: noop, settled: noop }, keepGoing: { turnStarted: noop },
      limitWaits: { held: () => false, cancel: noop, track: noop, bind: noop, settled: noop }, routines: { handleRuntimeEvent: noop },
      usageBoard: { turnStarted: noop, turnSettled: noop }, usageStats: { capturing: () => false, runtime: noop },
      accountGeneration: () => 0, clearUnattended: noop, resumePaneWakes: noop, markUnattended: noop,
      drain: noop, notify: noop, tool: verifyAuto.event, routineSourceThread: () => null, ...overrides,
    });
    const visible = vi.fn();
    return { ...threadStarts(bot, hooks, { emit: visible, connected: () => true }), visible };
  }
  return { ...scope, bindings, connect, bot, folder, attachments, id, threadId };
}

it("puts the classic guidance in order with one task rule and the project skill directory", () => {
  const { bot, bindings } = fixture();
  const dir = join(workspaceDir(bot.id), "skills");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "skills.json"), JSON.stringify({ "sample-skill": { description: "Test", enabled: true } }));
  const prompt = bindings().context(bot);
  const parts = [reactionSystemGuidance(true), "folder hint", "notes hint", CREDENTIAL_PROMPT,
    "routine hint", "call wake_me", TASK_STATE_GUIDANCE, reactionToolGuidance(), "picture hint",
    "short reply", "default rules", "What you can do here", "terminals; other bots and tasks", "agentic hint", "about hint", "memory hint",
    "Imported skills", "sample-skill", "<harness_playbook>"];
  let index = -1;
  for (const part of parts) {
    index = prompt.indexOf(part, index + 1);
    expect(index, part).toBeGreaterThanOrEqual(0);
  }
  expect(prompt.split(TASK_STATE_GUIDANCE)).toHaveLength(2);
  expect(prompt).not.toMatch(/reports hint|report_issue|에디에게 보내|Eddie|send a report/i);
  expect(prompt).toBe(bindings({ teamReports: { prompt: () => "" } }).context(bot));
  expect(prompt).toContain(JSON.stringify(join(workspaceDir(bot.id), "skills")));
});

it("picks enabled skills per message and keeps the root with the instructions", () => {
  const skill = (requiredCapabilities: string[]) => ({
    directory: "test-folder", instructions: requiredCapabilities.length ? "restricted" : "read the atlas",
    manifest: { id: "atlas", version: "1", defaultEnabled: true, requiredCapabilities, triggerTerms: ["map"] },
  });
  const { skills } = fixture().bindings({ availableSkills: () => [skill([]), skill(["phoneMcp"])] });
  expect(skills("Draw a MAP")).toContain('root="test-folder"');
  expect(skills("Draw a MAP")).toContain("read the atlas");
  expect(skills("Draw a MAP")).not.toContain("restricted");
  expect(skills("Hello")).toBe("");
});

it("reads Longer Replies again for the next message", () => {
  const { bindings, bot } = fixture();
  const cfg = { features: { detailedReplies: false } };
  const { context } = bindings({ cfg });
  expect(context(bot)).toContain("short reply");
  cfg.features.detailedReplies = true;
  expect(context(bot)).toContain("long reply");
  expect(context(bot)).not.toContain("short reply");
});

it("follows the bot's visible team, terminal, approval and Agentic Mode", () => {
  const { bindings, bot, store } = fixture();
  bot.section = bot.id;
  const peer = store.createBot({ name: "Robin" }, { seedMessages: false });
  peer.section = bot.id;
  const { context } = bindings();
  bot.autoApprove = true;
  expect(context(bot)).toContain(peerAgentsSystemPrompt(false, true));
  expect(context(bot)).toContain("without asking");
  bot.chiefOfStaff = true;
  expect(context(bot)).toContain(peer.name);
  peer.hidden = true;
  bot.chiefOfStaff = false;
  expect(context(bot)).toContain("create_bot");
  bot.autoApprove = false;
  bot.shareTerminalWithChat = false;
  const text = bindings({ keepGoing: { rules: () => "" } }).context(bot);
  expect(text).toContain("once the user approves");
  expect(text).not.toContain(peerAgentsSystemPrompt());
  expect(text).not.toMatch(/Robin|<harness_playbook>|agentic hint/);
});

it("keeps teammate tools available on a delegated turn without exposing the owner roster", () => {
  const { bindings, bot, store } = fixture();
  bot.chiefOfStaff = true;
  store.createBot({ name: "Robin" }, { seedMessages: false });
  const text = bindings({ turnRegistry: { current: () => ({ depth: 1 }) } }).context(bot);
  expect(text).toContain(peerAgentsSystemPrompt());
  expect(text).not.toMatch(/Robin|can't message bots/);
});

it("allows owner memory edits and keeps read-only turns read-only", () => {
  const { bindings, bot, id } = fixture();
  expect(bindings({ memorySystemPrompt }).context(bot)).toContain(memorySystemPrompt(id, false));
  expect(bindings({ memorySystemPrompt, readOnlyRoomTurn: () => true }).context(bot)).toContain(memorySystemPrompt(id, true));
  expect(bindings({ memorySystemPrompt, onRoomLane: () => true }).context(bot)).toContain(memorySystemPrompt(id, true));
});

it("shares the start, end, tool and picture services with the original chat", () => {
  const old = source.slice(source.indexOf("const capturePictures ="), source.indexOf("// A delegated turn's terminal state"));
  for (const [fn, names] of [
    ["replyStarted", ["memoryPass.onTurn", "memorySleep.onTurn"]],
    ["replySettled", ["boardCalls.turnEnded", "memoryPass.onSettled", "memorySleep.onSettled", "verifyAuto.settled"]],
    ["replyPictures", ["captureReplyPictures"]],
  ] as const) {
    expect(old.includes(fn + "("), fn + " in the original handler").toBe(true);
    expect(app.includes(fn), fn + " in the chat service bindings").toBe(true);
    for (const name of names) expect(body(fn)).toContain(name + "(");
  }
  expect(old).toContain("replySettled({ ...completion, notesFor: bot.id, flushNotes })");
  expect(source.includes("verifyAuto.event(event)")).toBe(true);
  expect(app).toContain("tool: verifyAuto.event");
  expect(app).toContain("memoryPass.onMessage");
});

const runtime = (type: string, turnId = "input", extra = {}) => ({
  kind: "runtime", model: { instanceId: "codex", model: "current" },
  event: { type, turnId, provider: "codex", ...extra },
});

it("saves a lasting fact from a recorded private message once after a retry", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const generate = vi.fn(async () => JSON.stringify([{ fact: "Prefers pnpm", quote: "I prefer pnpm" }]));
  const pass = createMemoryPass({ store: f.store, dataDir: DATA_DIR, generate: () => generate, enabled: () => true, busy: () => !!f.bot.busy });
  const onTurn = vi.spyOn(pass, "onTurn");
  const log = history(f.folder, { store: f.store, threadId: f.threadId, onMessage: pass.onMessage });
  try {
    const { emit } = f.connect({ memoryPass: pass });
    log.record({ kind: "message", message: { role: "user", kind: "text", id: "input", at: Date.now(), text: "I prefer pnpm" } });
    emit(runtime("turn.started"));
    emit({ ...runtime("turn.completed", "input", { ok: false }), retrying: true });
    emit(runtime("turn.started", "retry"));
    const answer = { kind: "message", message: { id: "reply", at: Date.now(), role: "bot", kind: "text", text: "Understood" } } as const;
    log.record(answer);
    emit(answer);
    emit(runtime("turn.completed", "retry", { ok: true }));
    emit(runtime("turn.completed", "retry", { ok: true }));
    await vi.advanceTimersByTimeAsync(180_000);
    await pass.idle();
    expect(generate).toHaveBeenCalledOnce();
    expect(memoryFileRaw(f.id).match(/^- Prefers pnpm/gm)).toHaveLength(1);
    expect(onTurn).toHaveBeenCalledExactlyOnceWith(f.id);
    expect(f.boardCalls.turnEnded).toHaveBeenCalledExactlyOnceWith(f.threadId, true);
    expect(f.verifyAuto.settled).toHaveBeenCalledOnce();
    expect(f.memorySleep.onTurn).toHaveBeenCalledOnce();
    expect(f.memorySleep.onSettled).toHaveBeenCalledOnce();
  } finally { pass.dispose(); log.close(); vi.useRealTimers(); }
});

it("captures reply pictures in both saved copies before sync", () => {
  const f = fixture();
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=", "base64");
  writeFileSync(join(f.folder, "chart.png"), bytes);
  f.store.pinTaskCwd(f.id, f.threadId, f.folder);
  const log = history(f.folder, { store: f.store, threadId: f.threadId, pictures: f.bindings().replyPictures });
  try {
    log.record({ kind: "message", message: { id: "answer", role: "bot", kind: "text", at: 1, text: "![chart](chart.png)" } });
    const saved = log.message("answer")?.pictures?.["chart.png"];
    expect(saved).toMatch(/\.png$/);
    expect(f.store.row(f.threadId, "answer")?.pictures?.["chart.png"]).toBe(saved);
    expect(readFileSync(join(f.attachments, saved!))).toEqual(bytes);
  } finally { log.close(); }
});

it.each([
  ["ordinary", {}, true, false, 0, false],
  ["failed", {}, false, false, 0, false],
  ["stopped", {}, false, true, 0, false],
  ["peer", { commsDepth: 2 }, true, false, 2, false],
  ["routine", { automationSource: "manual", cardContinuation: true }, true, false, 0, true],
  ["wake", { keepGoingWake: true, cardContinuation: true }, true, false, 0, false],
] as const)("settles %s once and only after queue pickup", async (_, source, ok, stopped, depth, routine) => {
  const f = fixture();
  const { emit, send } = f.connect({ ownNoteEngine: () => false });
  await send({ snapshot: () => ({ bots: [f.bot] }), send: async () => ({ queued: true }) }, { sendId: "input", text: "Hello" }, "page", source);
  expect(f.memorySleep.onTurn).not.toHaveBeenCalled();
  emit(runtime("turn.started"));
  if (stopped) emit({ kind: "message", message: { role: "bot", kind: "text", stopped } });
  emit(runtime("turn.completed", "input", { ok }));
  expect(f.memoryPass.onTurn).not.toHaveBeenCalled();
  expect(f.memorySleep.onTurn).toHaveBeenCalledExactlyOnceWith(f.id);
  expect(f.memorySleep.onSettled).toHaveBeenCalledExactlyOnceWith(f.id);
  expect(f.memoryPass.onSettled).toHaveBeenCalledExactlyOnceWith(f.id, f.threadId, false);
  expect(f.boardCalls.turnEnded).toHaveBeenCalledExactlyOnceWith(f.threadId, ok && !stopped);
  expect(f.verifyAuto.settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ depth, routine, ok, interrupted: stopped }));
});

it("ignores a reply replaced by another turn on the same chat", () => {
  const f = fixture();
  const { emit } = f.connect();
  emit(runtime("turn.started"));
  turnRegistry.start("replacement", { botId: f.id, threadId: f.threadId, owner: "user", depth: 0 });
  try {
    emit(runtime("turn.completed", "input", { ok: true }));
    expect(f.boardCalls.turnEnded).not.toHaveBeenCalled();
    expect(f.memorySleep.onSettled).not.toHaveBeenCalled();
    expect(f.memoryPass.onSettled).not.toHaveBeenCalled();
    expect(f.verifyAuto.settled).toHaveBeenCalledWith(expect.objectContaining({ superseded: true }));
  } finally { turnRegistry.settle("replacement"); }
});

it.each(["paths", "folder scan"])("starts one page check using %s and the original question", async mode => {
  const f = fixture();
  const entry = join(f.folder, "index.html");
  writeFileSync(entry, "<main>Page</main>");
  f.store.appendMessage(f.threadId, { role: "user", kind: "text", text: "Build a page" });
  const startAuto = vi.fn(async () => true);
  const auto = createVerifyAuto({ enabled: () => true, freeMemory: () => Infinity, startAuto, log: vi.fn() });
  const settled = vi.fn(auto.settled);
  const { emit, visible } = f.connect({ verifyAuto: { ...auto, settled }, tool: auto.event });
  emit(runtime("turn.started"));
  const writes = mode === "paths" ? [entry] : undefined;
  emit(runtime("item.started", "input", { itemType: "tool", itemId: "edit", verb: writes ? "Edit" : "Bash" }));
  emit(runtime("item.completed", "input", { itemType: "tool", itemId: "edit", ok: true, writes }));
  emit(runtime("turn.completed", "input", { ok: true }));
  await settled.mock.results[0]?.value;
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ humanText: "Build a page" }));
  expect(JSON.stringify(visible.mock.calls)).not.toContain("writes");
  expect(startAuto).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entry }));
});
