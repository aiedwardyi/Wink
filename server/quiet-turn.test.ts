import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { createQuietTurns, createWordlessReplies } from "./quiet-turn.ts";
import { stoppedReplies } from "./stopped-reply.ts";
import { Store } from "./store.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = source.indexOf("  // a stopped, disowned or settled turn's late output is nobody's reply");
const gate = source.slice(start, source.indexOf("\n  event = stripStrayUserTags(event);", start));
const ownership = source.match(/function staleTurnEvent\([\s\S]+?\n}/)![0];
const shownByIndex = new Function(ts.transpileModule(`return function run(scope) { with (scope) { ${ownership}\n ${gate}\n return true; } }`, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
}).outputText)() as (scope: { event: RuntimeEvent }) => boolean | undefined;
const dispatchLine = /^\s*(wordlessReply\.dispatched\(threadId, turnStartedByUser\(opts\)[^\n]*);\n\s*return live\.adapter\.sendTurn\(input\);/m.exec(source)?.[1] ?? "";
const dispatchedByIndex = new Function("scope", `with (scope) { ${dispatchLine}; }`) as (scope: { threadId: string; opts: { automationSource: string }; folded: readonly string[]; late: readonly string[]; turnStartedByUser: () => boolean; wordlessReply: ReturnType<typeof createWordlessReplies> }) => void;

describe("quiet turns", () => {
  let store: Store;
  let threadId: string;
  let quietTurnText: ReturnType<typeof createQuietTurns>;
  let wordlessReply: ReturnType<typeof createWordlessReplies>;
  let chat: string[];
  const interruptedTurnIds = new Set<string>();
  const disownedTurnIds = new Set<string>();
  const settledTurnIdByThread = new Map<string, string>();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    threadId = store.createBot().threadId;
    quietTurnText = createQuietTurns((id) => store.messagesFor(id));
    wordlessReply = createWordlessReplies((id) => store.messagesFor(id));
    chat = [];
    interruptedTurnIds.clear();
    disownedTurnIds.clear();
    settledTurnIdByThread.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const publish = (patch: Record<string, unknown>, turnId = "t1") => {
    vi.advanceTimersByTime(1);
    const scope = {
      event: { provider: "claude", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId, turnId, ...patch } as RuntimeEvent,
      interruptedTurnIds, settledTurnIdByThread, liveTurnIdByThread: new Map(), disownedTurnIds, quietTurnText, wordlessReply,
    };
    if (!shownByIndex(scope)) return;
    const { event } = scope;
    if (event.type === "content.delta") chat.push(`delta:${event.delta}`);
    if (event.type === "runtime.error") chat.push(`error: ${event.message}`);
    if (event.type === "item.completed" && event.itemType === "assistant_text") chat.push(event.text);
    return event;
  };
  const tool = (title: string, turnId?: string) => publish({ type: "item.started", itemType: "tool", itemId: crypto.randomUUID(), title }, turnId);
  const text = (value: string, turnId?: string) => {
    publish({ type: "content.delta", streamKind: "assistant_text", delta: value }, turnId);
    publish({ type: "item.completed", itemType: "assistant_text", text: value }, turnId);
  };
  const wake = () => {
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "Live Verify checked SIDE-PANEL.md: 1 problem." });
    wordlessReply.dispatched(threadId, false);
    publish({ type: "turn.started" });
  };

  it.each(["1:1", "group"])("drops late errors after Stop in a %s chat", (kind) => {
    if (kind === "group") threadId = store.createGroup("Room", [store.createBot().id], false).threadId;
    publish({ type: "turn.started" });
    interruptedTurnIds.add("t1");
    publish({ type: "runtime.error", message: "write EOF" });
    publish({ type: "turn.completed", ok: false, stopReason: "interrupted" });
    interruptedTurnIds.delete("t1");
    settledTurnIdByThread.set(threadId, "t1");
    publish({ type: "runtime.error", message: "write EPIPE" });
    expect(chat).toEqual([]);
    publish({ type: "turn.started" }, "t2");
    publish({ type: "runtime.error", message: "live failure" }, "t2");
    expect(chat).toEqual(["error: live failure"]);
  });

  it("keeps the result of a background command that lands while the next message starts, and drops it after Stop", () => {
    disownedTurnIds.add("t1").add("t2");
    publish({ type: "turn.started" });
    publish({ type: "item.completed", itemType: "assistant_text", text: "The tests passed." });
    interruptedTurnIds.add("t2");
    publish({ type: "item.completed", itemType: "assistant_text", text: "Too late." }, "t2");
    expect(chat).toEqual(["The tests passed."]);
  });

  it("hides text a woken turn writes after no_reply_needed", () => {
    wake();
    tool("mcp__agents__no_reply_needed");
    text("Already answered: `no_reply_needed` was called.");
    publish({ type: "turn.completed", ok: true });
    expect(chat).toEqual([]);
  });

  it("keeps the text when the user wrote during the turn", () => {
    wake();
    tool("mcp__agents__no_reply_needed");
    store.appendMessage(threadId, { role: "user", kind: "text", text: "are you there?", steered: true });
    text("Yes, here.");
    expect(chat).toEqual(["delta:Yes, here.", "Yes, here."]);
  });

  it("keeps the reply to the message that started the turn", () => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: "status?" });
    publish({ type: "turn.started" });
    tool("no_reply_needed");
    text("All green.");
    expect(chat).toEqual(["delta:All green.", "All green."]);
  });

  it("keeps the reply when a note lands between the send and the turn start", () => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: "status?" });
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "Live Verify checked notes.md: 0 problems." });
    publish({ type: "turn.started" });
    tool("no_reply_needed");
    text("All green.");
    expect(chat).toEqual(["delta:All green.", "All green."]);
  });

  it("a line said on a call neither shows a woken turn's leftover nor hides the reply to a typed line", () => {
    const say = (role: "user" | "bot") => store.appendMessage(threadId, { role, kind: "text", text: "Hm", call: { id: "c-0123456789ab" } });
    wake();
    tool("mcp__agents__no_reply_needed");
    say("user");
    text("Already answered.");
    expect(chat).toEqual([]);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "status?" });
    say("bot");
    publish({ type: "turn.started" }, "t2");
    tool("no_reply_needed", "t2");
    text("All green.", "t2");
    expect(chat).toEqual(["delta:All green.", "All green."]);
  });

  it("keeps text written before the call and in the next turn", () => {
    wake();
    text("Merged.");
    tool("no_reply_needed");
    text("Nothing else.");
    publish({ type: "turn.completed", ok: true });
    wake();
    text("CI failed.");
    expect(chat).toEqual(["delta:Merged.", "Merged.", "delta:CI failed.", "CI failed."]);
  });

  it("keeps assistant text after a subsequent non-quiet tool once no_reply_needed finishes, while muting parallel siblings and immediate text", () => {
    wake();
    publish({ type: "item.started", itemType: "tool", itemId: "q1", title: "no_reply_needed" });
    publish({ type: "item.started", itemType: "tool", itemId: "r1", title: "mcp__agents__react" });
    publish({ type: "item.completed", itemType: "tool", itemId: "q1", ok: true });
    publish({ type: "item.completed", itemType: "tool", itemId: "r1", ok: true });
    text("ok");
    publish({ type: "item.started", itemType: "tool", itemId: "c1", title: "view_file" });
    publish({ type: "item.completed", itemType: "tool", itemId: "c1", ok: true });
    text("Build failed.");
    publish({ type: "item.started", itemType: "tool", itemId: "q2", title: "no_reply_needed" });
    publish({ type: "item.completed", itemType: "tool", itemId: "q2", ok: true });
    text("ok");
    expect(chat).toEqual(["delta:Build failed.", "Build failed."]);
  });

  it("keeps assistant text after a system stage following no_reply_needed", () => {
    wake();
    publish({ type: "item.started", itemType: "tool", itemId: "q1", title: "no_reply_needed" });
    publish({ type: "item.completed", itemType: "tool", itemId: "q1", ok: true });
    text("ok");
    publish({ type: "turn.stage", stage: "system" });
    text("Background command exited 0.");
    expect(chat).toEqual(["delta:Background command exited 0.", "Background command exited 0."]);
  });

  it("matches only the agents tool, not a command quoting it", () => {
    wake();
    tool('grep -n "no_reply_needed" server/index.ts');
    text("Found it.");
    tool("agents/no_reply_needed");
    text("Slip.");
    expect(chat).toEqual(["delta:Found it.", "Found it."]);
  });

  it("posts no wordless reply on a woken turn", () => {
    for (const slip of ["∅", ".", "⏳", "…", "k", "ø"]) {
      wake();
      text(slip);
      publish({ type: "turn.completed", ok: true });
    }
    expect(chat).toEqual([]);
  });

  it("keeps a wordless reply to a send folded into a woken turn before it started", () => {
    for (const [folded, late, reply] of [[["thumbs up?"], [], "👍"], [[], ["still there?"], "."], [["ok?"], [], "k"]] as const) {
      store.appendMessage(threadId, { role: "bot", kind: "note", text: "Live Verify checked SIDE-PANEL.md: 1 problem." });
      store.appendMessage(threadId, { role: "user", kind: "text", text: [...folded, ...late].join("") });
      dispatchedByIndex({ threadId, opts: { automationSource: "pane-note" }, folded, late, turnStartedByUser: () => false, wordlessReply });
      publish({ type: "turn.started" });
      text(reply);
      publish({ type: "turn.completed", ok: true });
    }
    expect(chat).toEqual(["delta:👍", "👍", "delta:.", ".", "delta:k", "k"]);
  });

  it("keeps short worded reports on a woken turn", () => {
    wake();
    text("CI red.");
    text("3/3");
    text("OK");
    expect(chat).toEqual(["delta:CI red.", "CI red.", "delta:3/3", "3/3", "delta:OK", "OK"]);
  });

  it("keeps one-character words and digits on a woken turn", () => {
    const words = ["네", "예", "응", "끝", "好", "是", "完", "は", "ア", "0", "5"];
    for (const word of words) {
      wake();
      text(word);
      publish({ type: "turn.completed", ok: true });
    }
    expect(chat).toEqual(words.flatMap((word) => [`delta:${word}`, word]));
  });

  it("keeps each room responder's wordless reply to a typed message", () => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: "@BotA @BotB thumbs up if ready" });
    wordlessReply.dispatched(threadId, true);
    publish({ type: "turn.started" }, "a");
    text("Ready.", "a");
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "Ready.", from: { botId: "bot-a", name: "BotA", color: "blue" } });
    publish({ type: "turn.completed", ok: true }, "a");
    wordlessReply.dispatched(threadId, true);
    publish({ type: "turn.started" }, "b");
    text("👍", "b");
    publish({ type: "turn.completed", ok: true }, "b");
    wake();
    text("∅");
    expect(chat).toEqual(["delta:Ready.", "Ready.", "delta:👍", "👍"]);
  });

  it("keeps a held prefix when an earlier turn's late end arrives", () => {
    wake();
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "**" });
    publish({ type: "turn.completed", ok: true }, "t0");
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "Build" });
    expect(chat).toEqual(["delta:**Build"]);
  });

  it("streams held symbols with the first word", () => {
    wake();
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "**" });
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "Build" });
    publish({ type: "content.delta", streamKind: "assistant_text", delta: " failed**" });
    publish({ type: "item.completed", itemType: "assistant_text", text: "**Build failed**" });
    expect(chat).toEqual(["delta:**Build", "delta: failed**", "**Build failed**"]);
  });

  it.each([
    ["Result: **OK", "**", "failed"],
    ["Choice: ", "A", "cancelled"],
  ] as const)("saves %s%s intact when the turn ends early (%s)", (prefix, suffix, cut) => {
    const saved: string[] = [];
    const stoppedReply = stoppedReplies((_threadId, row) => saved.push(row.text ?? ""));
    wake();
    for (const delta of [prefix, suffix]) {
      const event = publish({ type: "content.delta", streamKind: "assistant_text", delta });
      if (event) stoppedReply.observe(event, () => cut);
    }
    const end = publish({ type: "turn.completed", ok: false });
    if (end) stoppedReply.observe(end, () => cut);
    expect(saved).toEqual([prefix + suffix]);
    expect(chat).toEqual([`delta:${prefix}`, `delta:${suffix}`]);
  });

  it("keeps the end of a streamed reply across a tool start and filters a later wordless item", () => {
    wake();
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "Choice: " });
    tool("Bash");
    publish({ type: "content.delta", streamKind: "assistant_text", delta: "A" });
    publish({ type: "item.completed", itemType: "assistant_text", text: "Choice: A" });
    text(".");
    expect(chat).toEqual(["delta:Choice: ", "delta:A", "Choice: A"]);
  });

  it("keeps a wordless reply on a typed turn", () => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: "thumbs up if green" });
    publish({ type: "turn.started" });
    text("👍");
    wake();
    store.appendMessage(threadId, { role: "user", kind: "text", text: "still there?", steered: true });
    text(".");
    expect(chat).toEqual(["delta:👍", "👍", "delta:.", "."]);
  });
});
