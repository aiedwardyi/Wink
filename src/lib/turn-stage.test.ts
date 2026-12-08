import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { busyRetryLabel } from "./activity-runs";
import { liveActivityLabel } from "./live-activity";
import {
  applyStreamDelta,
  buffersForTurn,
  currentTurnId,
  hydrationTurnThread,
  isCurrentTurnCompletion,
  isCurrentTurnEvent,
  isReplacementTurnStart,
  liveTurnIdAfter,
  liveTurnIdAfterDispatch,
  nextStreamState,
  nextTurnSignals,
  streamResetFor,
  threadTurn,
  turnPhase,
  turnStageLabel,
  writeStreamDelta,
  type TurnStreamState,
  type TurnSignals,
} from "./turn-stage";
import type { Message } from "@/state/store";

const here = dirname(fileURLToPath(import.meta.url));
const chatView = ["ChatView.tsx", "ChatBubble.tsx"]
  .map((file) => readFileSync(join(here, "../components", file), "utf8"))
  .join("\n");
const groupView = readFileSync(join(here, "../components/GroupView.tsx"), "utf8");
const composerView = readFileSync(join(here, "../components/Composer.tsx"), "utf8");

const phaseAfter = (events: Parameters<typeof nextTurnSignals>[2][], lastMessage = user) => {
  const signals = events.reduce<TurnSignals>((acc, event) => nextTurnSignals(acc, "t1", event), {});
  return turnPhase({ signal: signals["t1"], lastMessage });
};

const user: Message = { id: "u1", at: 1, role: "user", kind: "text", text: "hi" };
const runningTool: Message = { id: "a1", at: 2, role: "bot", kind: "activity", tool: { name: "Bash: pnpm test" } };
const doneTool: Message = { ...runningTool, tool: { name: "Bash: pnpm test", ok: true } };
const retryRow: Message = { id: "r1", at: 3, role: "bot", kind: "activity", tool: { name: "retrying \u2014 attempt 3/6 in 0s \u2014 responseStreamDisconnected", ok: true } };
const busyRow: Message = { ...retryRow, tool: { name: "Gemini is busy. Retrying in 30 sec.", ok: true } };
const reply: Message = { id: "b1", at: 4, role: "bot", kind: "text", text: "Back." };
const paneNote: Message = { id: "n1", at: 4, role: "bot", kind: "note", text: "[pane abcdef12] Done." };
const userLine: Message = { ...user, id: "u2", at: 5, steered: true };

const label = (phase: ReturnType<typeof turnPhase>, message?: Message, showToolCalls = false) =>
  turnStageLabel(phase, liveActivityLabel(message, showToolCalls));

describe("turnPhase", () => {
  it("is preparing until the server confirms the turn started", () => {
    expect(turnPhase({ lastMessage: user })).toBe("preparing");
  });

  it("is waiting once turn.started arrives with no output yet", () => {
    expect(turnPhase({ signal: "started", lastMessage: user })).toBe("waiting");
  });

  it("is retrying while a relaunch is announced", () => {
    expect(turnPhase({ signal: "retrying", lastMessage: retryRow })).toBe("retrying");
    expect(turnPhase({ signal: "retrying", lastMessage: busyRow })).toBe("retrying");
  });

  it.each<[string, Message]>([
    ["a pane note", paneNote],
    ["a user line", userLine],
  ])("stays retrying after %s", (_name, lastMessage) => {
    const phase = turnPhase({ signal: "retrying", lastMessage, messages: [user, retryRow, lastMessage] });
    expect(phase).toBe("retrying");
    expect(label(phase, lastMessage)).toBe("Reconnecting");
  });

  it.each<[Message, ReturnType<typeof turnPhase>]>([
    [reply, "waiting"],
    [doneTool, "waiting"],
    [runningTool, "tool"],
    [{ ...retryRow, id: "r2", at: 5 }, "retrying"],
  ])("uses the newest turn row $id after a retry", (lastMessage, phase) => {
    expect(turnPhase({ signal: "retrying", lastMessage, messages: [user, retryRow, paneNote, lastMessage] })).toBe(phase);
  });

  it("reads like a turn that never retried once anything lands after the retry row", () => {
    expect(turnPhase({ signal: "retrying", lastMessage: reply })).toBe("waiting");
    expect(turnPhase({ signal: "retrying", lastMessage: doneTool })).toBe("waiting");
    expect(turnPhase({ signal: "retrying", lastMessage: runningTool })).toBe("tool");
    expect(label(turnPhase({ signal: "retrying", lastMessage: reply }), reply)).toBe("Waiting for the model");
  });

  it("is tool while a tool call is unsettled, and not after it settles", () => {
    expect(turnPhase({ signal: "started", lastMessage: runningTool })).toBe("tool");
    expect(turnPhase({ signal: "started", lastMessage: doneTool })).toBe("waiting");
  });

  it("separates reasoning tokens from answer tokens", () => {
    expect(turnPhase({ signal: "started", lastMessage: user, reasoning: "hmm" })).toBe("reasoning");
    expect(turnPhase({ signal: "started", lastMessage: user, streaming: "The" })).toBe("responding");
  });

  it("lets real output supersede a stale retry announcement", () => {
    expect(turnPhase({ signal: "retrying", reasoning: "hmm" })).toBe("reasoning");
    expect(turnPhase({ signal: "retrying", streaming: "The" })).toBe("responding");
    expect(turnPhase({ signal: "retrying", lastMessage: runningTool })).toBe("tool");
  });

  it("treats a received stream as progress even when the redacted payload is empty", () => {
    // StreamSecretMasker holds the last 96 chars and emits "" until the tail
    // flushes at a turn boundary, which is after the settled bubble hid the label.
    expect(turnPhase({ signal: "started", lastMessage: user, streaming: "" })).toBe("responding");
    expect(turnPhase({ signal: "started", lastMessage: user, reasoning: "" })).toBe("reasoning");
    expect(turnPhase({ signal: "started", lastMessage: user, reasoning: "", streaming: "" })).toBe("responding");
  });
});

describe("turnStageLabel", () => {
  it("gives the whole time-to-first-token a distinct label per phase", () => {
    const timeline = [
      turnPhase({ lastMessage: user }),
      turnPhase({ signal: "started", lastMessage: user }),
      turnPhase({ signal: "retrying", lastMessage: retryRow }),
      turnPhase({ signal: "started", lastMessage: user, reasoning: "hmm" }),
      turnPhase({ signal: "started", lastMessage: user, streaming: "The" }),
    ];
    const labels = timeline.map((phase) => label(phase, user));
    expect(labels).toEqual(["Preparing", "Waiting for the model", "Reconnecting", "Thinking", "Responding"]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("keeps tool verbs behind Show tool calls", () => {
    expect(label("tool", runningTool, true)).toBe("Running a command");
    expect(label("tool", runningTool, false)).toBe("Thinking");
  });

  it("keeps the busy-provider label while its row is the newest message", () => {
    expect(turnStageLabel(turnPhase({ signal: "retrying", lastMessage: busyRow }), "", busyRetryLabel(busyRow))).toBe("Gemini is busy. Retrying in 30 sec.");
  });
});

describe("nextTurnSignals", () => {
  it("holds the signal through a settled preamble mid-turn", () => {
    expect(phaseAfter(["started", "settled-message"])).toBe("waiting");
    expect(phaseAfter(["retrying", "settled-message"], reply)).toBe("waiting");
  });

  it("drops the signal at the turn boundary and on a rewind", () => {
    expect(phaseAfter(["started", "completed"])).toBe("preparing");
    expect(phaseAfter(["started", "rewound"])).toBe("preparing");
  });

  it("carries the next turn's signal after the previous one ended", () => {
    expect(phaseAfter(["started", "completed", "started"])).toBe("waiting");
    expect(phaseAfter(["started", "retrying"], retryRow)).toBe("retrying");
  });

  it("drops a signal left by a turn that died without turn.completed", () => {
    // The stall watchdog and a provider reload both settle killed turns
    // silently; the next send is the only boundary that always arrives.
    expect(phaseAfter(["started", "sent"])).toBe("preparing");
    expect(phaseAfter(["retrying", "sent"])).toBe("preparing");
    expect(phaseAfter(["started", "sent", "started"])).toBe("waiting");
  });

  it("keeps one thread's turn out of another's", () => {
    const signals = nextTurnSignals({ other: "started" }, "t1", "started");
    expect(nextTurnSignals(signals, "t1", "completed")).toEqual({ other: "started" });
  });

  it("returns the same object when nothing changes, so the stream never re-renders", () => {
    const signals: TurnSignals = { t1: "started" };
    expect(nextTurnSignals(signals, "t1", "started")).toBe(signals);
    expect(nextTurnSignals(signals, "t1", "settled-message")).toBe(signals);
    expect(nextTurnSignals(signals, "t2", "completed")).toBe(signals);
    expect(nextTurnSignals(signals, "t2", "sent")).toBe(signals);
    expect(nextTurnSignals(signals, "t2", "edited")).toBe(signals);
    expect(nextTurnSignals(signals, "t2", "dispatched")).toEqual({ ...signals, t2: "preparing" });
    expect(nextTurnSignals(signals, "t1", "hydrated")).toBe(signals);
  });

  it("backfills started from a busy snapshot without clobbering a live retry", () => {
    // /api/events resumed:false hydrates busy bots from /api/bots; signal is
    // not in that snapshot, so an already-dispatched turn would read Preparing.
    expect(nextTurnSignals({}, "t1", "hydrated")["t1"]).toBe("started");
    expect(turnPhase({ signal: nextTurnSignals({}, "t1", "hydrated")["t1"], lastMessage: user })).toBe("waiting");
    expect(nextTurnSignals({ t1: "retrying" }, "t1", "hydrated")["t1"]).toBe("retrying");
    expect(nextTurnSignals({ idle: "started" }, "t1", "hydrated")).toEqual({ idle: "started", t1: "started" });
  });
});

describe("applyStreamDelta", () => {
  it("records the stream kind even when the held delta is empty", () => {
    expect(turnPhase({ signal: "started", lastMessage: user, ...applyStreamDelta({}, "assistant_text", "") })).toBe(
      "responding",
    );
    expect(turnPhase({ signal: "started", lastMessage: user, ...applyStreamDelta({}, "reasoning_text", "") })).toBe(
      "reasoning",
    );
    expect(applyStreamDelta({}, "assistant_text", "Hi").streaming).toBe("Hi");
  });
});

describe("nextStreamState", () => {
  it("drops leftover stream text when a send starts the next turn", () => {
    // A provider reload or the stall-watchdog fallback can kill a turn after
    // it emitted reasoning or partial text, with no turn.completed. Clearing
    // only the signal leaves turnPhase reading Responding or Thinking.
    const prev = { streaming: { t1: "partial" }, reasoning: { t1: "hmm" }, signal: { t1: "started" as const } };
    const next = nextStreamState(prev, "t1", "sent");
    expect(turnPhase({ signal: next.signal["t1"], lastMessage: user, streaming: next.streaming["t1"], reasoning: next.reasoning["t1"] })).toBe(
      "preparing",
    );
    expect(next.streaming).not.toHaveProperty("t1");
    expect(next.reasoning).not.toHaveProperty("t1");
  });

  it("keeps stream text while a retry is announced", () => {
    const prev = { streaming: { t1: "The" }, reasoning: {}, signal: { t1: "started" as const } };
    const next = nextStreamState(prev, "t1", "retrying");
    expect(next.streaming["t1"]).toBe("The");
    expect(turnPhase({ signal: next.signal["t1"], lastMessage: user, streaming: next.streaming["t1"] })).toBe(
      "responding",
    );
  });
});

const requestCard: Message = {
  id: "opt",
  at: 3,
  role: "bot",
  kind: "options",
  card: { title: "Allow?", subtitle: "", options: ["Allow", "Deny"], requestId: "r1" },
};
const resolvedCard: Message = {
  ...requestCard,
  card: { ...requestCard.card!, answered: "Allow" },
};

const streamOf = (partial: Partial<TurnStreamState>): TurnStreamState => ({
  streaming: {},
  reasoning: {},
  signal: {},
  gen: {},
  turn: {},
  ...partial,
});

const phaseOn = (state: TurnStreamState, last: Message) =>
  turnPhase({
    lastMessage: last,
    ...threadTurn(state, "t1", last.id),
  });

describe("turn-scoped buffers", () => {
  it("drops leftover stream text when an edit starts the next turn", () => {
    // A killed turn left partial tokens. editMessage never passes through
    // the send-only boundary, so the next wait must not inherit them.
    const killed = streamOf({
      streaming: { t1: "partial" },
      reasoning: { t1: "hmm" },
      signal: { t1: "started" },
      turn: { t1: `0:${user.id}` },
    });
    const next = nextStreamState(killed, "t1", "edited");
    expect(phaseOn(next, user)).toBe("preparing");
    expect(next.streaming).not.toHaveProperty("t1");
    expect(next.reasoning).not.toHaveProperty("t1");
  });

  it("returns Waiting after a request card interrupts reasoning and is resolved", () => {
    const duringReasoning = streamOf({
      reasoning: { t1: "hmm" },
      signal: { t1: "started" },
      turn: { t1: `0:${user.id}` },
    });
    expect(phaseOn(duringReasoning, user)).toBe("reasoning");
    const interrupted = streamResetFor(requestCard) === "stream"
      ? nextStreamState(duringReasoning, "t1", "settled-message")
      : duringReasoning;
    expect(interrupted.reasoning.t1).toBeUndefined();
    expect(phaseOn(interrupted, requestCard)).toBe("waiting");
    expect(phaseOn(interrupted, resolvedCard)).toBe("waiting");
  });

  it("lets a running tool win after a non-resumable busy snapshot follows a delta", () => {
    // Client saw assistant text, disconnected, snapshot ends in a running
    // tool. Streaming outranks tools, so a kept buffer would read Responding.
    const prev = streamOf({
      streaming: { t1: "The" },
      signal: { t1: "started" },
      turn: { t1: `0:${user.id}` },
    });
    const next = nextStreamState(prev, "t1", "hydrated");
    expect(phaseOn(next, runningTool)).toBe("tool");
    expect(next.streaming).not.toHaveProperty("t1");
  });

  it("does not stamp started on a personal thread when the bot is busy in a channel", () => {
    const thread = hydrationTurnThread({ id: "bot-1", busy: true, threadId: "personal" }, [
      { busyBotId: "bot-1" },
    ]);
    expect(thread).toBeUndefined();
    expect(turnPhase({ lastMessage: user, signal: thread ? "started" : undefined })).toBe("preparing");
  });

  it("still backfills started when the busy work is on this thread", () => {
    expect(
      hydrationTurnThread({ id: "bot-1", busy: true, threadId: "personal", workingThreadId: "personal" }),
    ).toBe("personal");
    expect(
      turnPhase({ lastMessage: user, signal: nextTurnSignals({}, "personal", "hydrated")["personal"] }),
    ).toBe("waiting");
  });

  it("stamps the routine thread when a busy bot is viewed on another task", () => {
    expect(
      hydrationTurnThread({
        id: "bot-1",
        busy: true,
        threadId: "personal",
        workingThreadId: "routine",
      }),
    ).toBe("routine");
  });

  it("backfills personal thread when busy without workingThreadId and no group owns it", () => {
    expect(hydrationTurnThread({ id: "bot-1", busy: true, threadId: "personal" }, [])).toBe("personal");
  });

  it("returns undefined when a group owns the bot", () => {
    expect(
      hydrationTurnThread(
        { id: "bot-1", busy: true, threadId: "personal" },
        [{ busyBotId: "bot-1" }],
      ),
    ).toBeUndefined();
  });

  it("returns undefined when the bot is not busy", () => {
    expect(hydrationTurnThread({ id: "bot-1", busy: false, threadId: "personal" })).toBeUndefined();
  });

  it("drops leftover stream text when startTurn dispatches a replacement wait", () => {
    const killed = streamOf({
      streaming: { t1: "partial" },
      signal: { t1: "started" },
      turn: { t1: `0:${user.id}` },
    });
    const next = nextStreamState(killed, "t1", "dispatched");
    expect(phaseOn(next, user)).toBe("preparing");
  });

  it("appends to the same reply when another row becomes the tail", () => {
    const idle = streamOf({});
    const replyId = currentTurnId(idle, "t1", user.id);
    const before = writeStreamDelta(idle, "t1", { streaming: "The" }, replyId);
    expect(phaseOn(before, user)).toBe("responding");
    const note: Message = { id: "note", at: user.at + 1, role: "bot", kind: "note", text: "Worker note" };
    expect(phaseOn(before, note)).toBe("responding");
    const after = writeStreamDelta(before, "t1", { streaming: " next" }, replyId);
    expect(phaseOn(after, note)).toBe("responding");
    expect(buffersForTurn(after, "t1").streaming).toBe("The next");
    expect(after.turn?.t1).toBe(replyId);
  });

  it("keeps B's signal when A's completion arrives after B started", () => {
    // Stop then resume on the same thread: the stopped provider can still
    // report A's completion after B is live. Same ordering as
    // turnCompletionDisposition's superseded case.
    let live = liveTurnIdAfter({}, "t1", { type: "turn.started", turnId: "A" });
    let state = nextStreamState(streamOf({}), "t1", "started");
    state = nextStreamState(state, "t1", "dispatched");
    state = nextStreamState(state, "t1", "started");
    live = liveTurnIdAfter(live, "t1", { type: "turn.started", turnId: "B" });
    expect(isCurrentTurnCompletion(live, "t1", "A")).toBe(false);
    expect(isCurrentTurnCompletion(live, "t1", "B")).toBe(true);
    const afterStale = isCurrentTurnCompletion(live, "t1", "A")
      ? nextStreamState(state, "t1", "completed")
      : state;
    expect(afterStale.signal["t1"]).toBe("started");
    expect(phaseOn(afterStale, user)).toBe("waiting");
  });

  it("rejects old lifecycle and delta frames after a replacement dispatch", () => {
    const dispatched = liveTurnIdAfterDispatch({ t1: "A" }, "t1");
    expect(isCurrentTurnCompletion(dispatched, "t1", "A")).toBe(false);
    expect(isCurrentTurnEvent(dispatched, "t1", "A")).toBe(false);
    expect(isCurrentTurnEvent(dispatched, "t1")).toBe(false);
    expect(isReplacementTurnStart(dispatched, "t1", "A")).toBe(false);
    expect(isReplacementTurnStart(dispatched, "t1", "B")).toBe(true);

    const live = liveTurnIdAfter(dispatched, "t1", { type: "turn.started", turnId: "B" });
    expect(isCurrentTurnEvent(live, "t1", "A")).toBe(false);
    expect(isCurrentTurnEvent(live, "t1", "B")).toBe(true);
  });

  it("rejects an unknown pre-dispatch start by its event timestamp", () => {
    const dispatched = liveTurnIdAfterDispatch({}, "t1", "2026-09-18T10:00:00.000Z");
    expect(isReplacementTurnStart(dispatched, "t1", "old", "2026-09-18T09:59:59.999Z")).toBe(false);
    expect(isReplacementTurnStart(dispatched, "t1", "new", "2026-09-18T10:00:00.001Z")).toBe(true);
    expect(isReplacementTurnStart(dispatched, "t1", "new")).toBe(false);
    expect(isReplacementTurnStart(dispatched, "t1", "new", "not-a-timestamp")).toBe(false);
  });
});

describe("streamResetFor", () => {
  it("ends the reasoning block at a tool, and the whole stream only at settled text", () => {
    expect(streamResetFor(runningTool)).toBe("reasoning");
    expect(streamResetFor(doneTool)).toBe("reasoning");
    expect(streamResetFor({ role: "bot", kind: "text" })).toBe("stream");
    expect(streamResetFor(user)).toBe(null);
  });

  it("lets the model-wait phase come back after a tool finishes", () => {
    // reasoning -> tool starts -> tool settles ok. Without the reset the
    // pre-tool reasoning string pins the label to Thinking for the rest of it.
    const client = { signal: nextTurnSignals({}, "t1", "started")["t1"], reasoning: "hmm" };
    expect(turnPhase({ ...client, lastMessage: user })).toBe("reasoning");

    const reset = streamResetFor(runningTool) === "reasoning" ? { signal: client.signal } : client;
    expect(turnPhase({ ...reset, lastMessage: runningTool })).toBe("tool");
    expect(turnPhase({ ...reset, lastMessage: doneTool })).toBe("waiting");
  });
});

// The invariants below are about JSX that never renders under the node test
// environment, so source text is the only handle on them.
describe("wiring", () => {
  it("stages the 1:1 label and leaves rooms alone", () => {
    expect(chatView).toContain("turnStageLabel");
    expect(chatView).toContain("turnPhase");
    expect(chatView).toMatch(/turnPhase\(\{[^}]*messages: canonicalMessages/);
    expect(groupView).not.toContain("turnStageLabel");
  });

  it("pins the 1:1 viewport on turn-stage transitions, not just deltas", () => {
    // A started/retrying signal swaps stage content (Preparing -> Waiting
    // for the model -> Reconnecting) while messages.length and busy stay put.
    // Those swaps and deltas change content height, so the resize observer
    // pins them; commits pin once per frame. `follow` itself stays out of the
    // deps (re-pinning only arms future content, never yanks).
    const pinDeps = chatView.match(/requestAnimationFrame\(pinBottom\);\s*\},\s*\[([^\]]*)\]\)/)?.[1] ?? "";
    expect(pinDeps).toContain("messages.length");
    expect(pinDeps).toContain("bot.busy");
    expect(pinDeps).not.toMatch(/\bfollow\b/);
    expect(chatView).toMatch(/new ResizeObserver\(\(\) => \{\s*pinBottom\(\);/);
  });

  it("never yanks a viewport the user scrolled up, in 1:1 or rooms", () => {
    // Incoming content (deltas, stage changes, bot messages) only scrolls
    // while following: the pin effect early-returns otherwise, and `follow`
    // itself stays out of the deps so re-arming never scrolls on its own.
    // The pill is the only way back while unfollowed.
    for (const src of [chatView, groupView]) {
      expect(src).toContain("if (!el || !followRef.current) return;");
    }
    const roomPinDeps =
      groupView.match(
          /const followTail = useCallback\(\(\) => \{\s*const el = scrollRef\.current;\s*if \(!el \|\| !followRef\.current\) return;\s*el\.scrollTo\(\{\s*top:\s*el\.scrollHeight\s*\}\);\s*previousScrollTop\.current\s*=\s*el\.scrollTop;\s*\}, \[\]\);\s*useEffect\(followTail, \[([^\]]*)\]\)/,
      )?.[1] ?? "";
    // the shown list, so a line held for the server pins like any other
    expect(roomPinDeps).toMatch(/(?<![\w.])messages\.length/);
    expect(roomPinDeps).not.toContain("group.messages.length");
    expect(roomPinDeps).toContain("group.busyBotId");
    // live text pins from the transcript that draws it, so the room skips those frames
    expect(groupView).toContain("onLiveText={followTail}");
    expect(groupView).toContain("useEffect(() => onLiveText?.(), [streamingMessage?.text, onLiveText]);");
    expect(roomPinDeps).not.toMatch(/\bfollow\b/);
  });

  it("re-anchors to latest on the user's own send, even from scrollback", () => {
    // Industry normal (Discord/Slack jump on send): the gesture re-arms
    // follow and scrolls to the end. Both views hand their jumpToLatest to
    // the composer, which fires it on send and retry.
    for (const src of [chatView, groupView]) expect(src).toMatch(/onSend=\{\(\) => \{\s*jumpToLatest\(\);/);
    expect(composerView).toContain("onSend?: () => void;");
    expect(composerView).toContain("onSend?.();");
    for (const src of [chatView, groupView]) {
      expect(src).toMatch(/const jumpToLatest = \(\) => \{\s*(?:closeJump\(\);\s*)?setBottomFollow\(true\)/);
    }
  });

  it("keeps the pop-in: no streamed text is rendered into the 1:1 answer", () => {
    const streamBinding =
      chatView.match(/turnPhase\(\{[^}]*\bstreaming(?:\s*:\s*([^,}\s]+))?/)?.[1] ??
      chatView.match(/(?:const|let)\s+(?:\{[^}]*streaming(?:\s*:\s*(\w+))?[^}]*\}|(\w+)\s*=\s*[^;\n]*\.streaming)/)
        ?.slice(1)
        .find(Boolean);
    expect(streamBinding).toBeDefined();
    // `prop={streaming}` passes the flag down; only a bare child `{streaming}` renders text
    expect(chatView).not.toMatch(new RegExp(`(?<!=)\\{\\s*${streamBinding}\\s*\\}`));
    expect(chatView).not.toMatch(/(?<!=)\{\s*[\w.?]+\.streaming\s*\}/);
  });
});
