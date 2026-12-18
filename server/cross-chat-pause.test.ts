import { describe, expect, it } from "vitest";

import { createCrossChatPause, isPauseInstruction } from "./cross-chat-pause.ts";

describe("isPauseInstruction", () => {
  it.each([
    "pause",
    "pause.",
    "pause, do nothing until I say so",
    "@Codex pause, do nothing until I say so",
    "@Codex, please pause for now",
    "stop",
    "stop!",
    "stop everything",
    "stop working",
    "stop, don't run that",
    "stop the next step",
    "hold on",
    "hold off",
    "hold off on that",
    "hold everything",
    "hold on, pause",
    "wait",
    "wait a second",
    "wait for me",
    "wait for my go",
    "wait until I say so",
    "wait, do nothing",
    "wait, don't run it",
    "do nothing until I say so",
    "don't do anything yet",
    "do not proceed",
    "don't go on",
    "don't go ahead",
    "don't continue",
    "cancel",
    "cancel that",
    "cancel the next step",
    "abort",
    "stand by",
    "stand down",
    "can you pause?",
    "could you please stop?",
    "no, pause",
    "Pause! Do nothing until I say so.",
    "I'm stepping away. Please pause until I'm back.",
    "멈춰",
    "@Codex 잠깐 멈춰줘",
    "그만, 아무것도 하지 마",
    "잠시만요",
    "기다려줘",
    "일시정지",
    "중단해",
    "보류해줘",
    "진행하지 마",
    "실행하지 마세요",
    "취소해",
  ])("recognizes pause instruction: %s", (text) => {
    expect(isPauseInstruction(text)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "go on with the next step",
    "yes, go ahead with the blue draft",
    "continue",
    "resume",
    "What is the capital of Italy?",
    "what does pause mean?",
    "fix the stop button",
    "add a pause icon",
    "stop by the store later",
    "don't worry about it",
    "no",
    "don't pause",
    "do not stop",
    "actually, no, don't pause",
    "멈추지 말고 계속해",
    "wait, what time is it?",
    "hold on, check my email",
    "hold:one8 keep working",
    "@Draft hold:reviewDraft check the outline",
    "take a breather on everything",
    "Start a new timing test. First run Start-Sleep -Seconds 20. Then wait for my next instruction. Only if I say go on, run Write-Output MANGO.",
    "Fix the bug. Then stop.",
    "Pause. Actually run it now.",
    "pause " + "x".repeat(300),
  ])("ignores non-pause message: %s", (text) => {
    expect(isPauseInstruction(text)).toBe(false);
  });
});

describe("createCrossChatPause", () => {
  it("carries a private pause to an older group message without exposing private text", () => {
    const tracker = createCrossChatPause();
    const secret = "salary-secret-9911";
    const groupMsg = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "room-1",
      source: "group",
      groupName: "Trip",
      text: "@Bot go on with the next step",
      refs: ["m-go"],
    });
    expect(groupMsg.pause).toBeNull();

    const privMsg = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "priv-1",
      source: "private",
      text: `pause, do nothing until I say so ${secret}`,
      refs: ["m-pause"],
    });
    expect(privMsg.pause).toEqual({ seq: privMsg.order, fromThreadId: "priv-1", source: "private" });
    expect(JSON.stringify(privMsg.pause)).not.toContain(secret);

    const note = tracker.noteFor("bot-1", "room-1", "group", tracker.orderOf("bot-1", "m-go"), "Owner");
    expect(note?.seq).toBe(privMsg.order);
    expect(note?.text).toContain("Owner paused work in private chat");
    expect(note?.text).not.toContain(secret);

    // a newer group message (even when coalesced with the older ref) is not paused
    const resume = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "room-1",
      source: "group",
      groupName: "Trip",
      text: "@Bot go ahead now",
      refs: ["m-resume"],
    });
    expect(tracker.noteFor("bot-1", "room-1", "group", tracker.orderOf("bot-1", "m-go", "m-resume"), "Owner")).toBeNull();
    expect(resume.order).toBeGreaterThan(privMsg.order);
  });

  it("carries a group pause to an older queued private message with redacted, inert wording", () => {
    const tracker = createCrossChatPause();
    const queued = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "priv-1",
      source: "private",
      text: "go on with the next step",
      refs: ["q-1"],
    });
    const groupPause = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "room-1",
      source: "group",
      groupName: "Trip",
      text: "@Bot pause, do nothing until I say so",
      refs: ["m-2"],
    });
    expect(groupPause.pause?.source).toBe("group");

    const note = tracker.noteFor("bot-1", "priv-1", "private", tracker.orderOf("bot-1", "q-1"), "Owner");
    expect(note?.seq).toBe(groupPause.order);
    expect(note?.text).toContain('paused work in "Trip"');
    expect(note?.text).toContain("@\u200BBot pause, do nothing until I say so");

    // does not carry a group pause into another group or to another bot
    expect(tracker.noteFor("bot-1", "room-2", "group", queued.order, "Owner")).toBeNull();
    expect(tracker.noteFor("bot-2", "priv-2", "private", queued.order, "Owner")).toBeNull();

    // does not overwrite an opposite-side pause when the user pauses on the same side next
    const sameSide = tracker.noteOwnerMessage({
      botId: "bot-1",
      threadId: "priv-1",
      source: "private",
      text: "pause",
      refs: ["q-2"],
    });
    expect(sameSide.order).toBeGreaterThan(groupPause.order);
    expect(tracker.noteFor("bot-1", "priv-1", "private", tracker.orderOf("bot-1", "q-1"), "Owner")?.seq).toBe(groupPause.order);
  });

  it("anchors structural recordPause calls to the source thread's latest owner order and deduplicates", () => {
    const tracker = createCrossChatPause();
    const go = tracker.noteOwnerMessage({ botId: "b", threadId: "room", source: "group", text: "go", refs: ["m-go"] });
    const breather = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "take a breather", refs: ["m-b"] });
    expect(breather.pause).toBeNull();

    const first = tracker.recordPause("b", { fromThreadId: "priv", source: "private" });
    expect(first).toEqual({ seq: breather.order, fromThreadId: "priv", source: "private" });
    expect(tracker.recordPause("b", { fromThreadId: "priv", source: "private" })).toBeNull();
    expect(tracker.noteFor("b", "room", "group", go.order, "Owner")).not.toBeNull();

    // a newer group message sent before the late tool call completes is never overridden
    const tracker2 = createCrossChatPause();
    const p1 = tracker2.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "take a breather", refs: ["p1"] });
    const g2 = tracker2.noteOwnerMessage({ botId: "b", threadId: "room", source: "group", text: "continue now", refs: ["g2"] });
    const recorded = tracker2.recordPause("b", { fromThreadId: "priv", source: "private" });
    expect(recorded?.seq).toBe(p1.order);
    expect(tracker2.noteFor("b", "room", "group", g2.order, "Owner")).toBeNull();
  });

  it("keeps non-owner teammate orders out of owner pause anchors", () => {
    const tracker = createCrossChatPause();
    const priv = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "go on", refs: ["q1"] });
    const guestBefore = tracker.recordOrder("b", ["ask-1", "entry-1"]);
    const ownerPause = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "pause", refs: ["p2"] });
    const guestAfter = tracker.recordOrder("b", ["ask-2", "entry-2"]);

    // guest message did not trigger a pause on the owner's private chat
    expect(tracker.noteFor("b", "priv", "private", priv.order, "Owner")).toBeNull();
    // guest ask before owner pause sees the non-private pause; guest ask after does not
    expect(tracker.noteFor("b", "room", "group", tracker.orderOf("b", "ask-1"), "Owner")).not.toBeNull();
    expect(tracker.noteFor("b", "room", "group", tracker.orderOf("b", "ask-2"), "Owner")).toBeNull();
    expect(guestBefore).toBeLessThan(ownerPause.order);
    expect(guestAfter).toBeGreaterThan(ownerPause.order);
  });

  it("claims, deduplicates, and releases live-turn steers across chats", () => {
    const tracker = createCrossChatPause();
    const roomStart = tracker.noteOwnerMessage({ botId: "b", threadId: "room", source: "group", text: "wait", refs: ["m1"] });
    tracker.noteTurnDispatched("b", "room", "group", roomStart.order, 0);
    tracker.noteOwnerMessage({ botId: "b", threadId: "room", source: "group", text: "go on", refs: ["m2"], steeredSlot: "room" });

    const { pause } = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "pause secret-x", refs: ["p1"] });
    expect(pause).not.toBeNull();
    const first = tracker.claimSteer("b", "room", pause!, "Owner");
    expect(first).not.toBeNull();
    expect(first!.note).not.toContain("secret-x");
    expect(tracker.claimSteer("b", "room", pause!, "Owner")).toBeNull();

    // rollback on failed/unconsumed steer allows retry on the same turn only
    tracker.releaseSteer("b", "room", first!.token, first!.seq, first!.prevSeq);
    const retry = tracker.claimSteer("b", "room", pause!, "Owner");
    expect(retry).not.toBeNull();

    // a stale release after a new turn started must not clear the new turn's deliveredSeq
    tracker.noteTurnDispatched("b", "room", "group", roomStart.order, pause!.seq);
    tracker.releaseSteer("b", "room", retry!.token, retry!.seq, retry!.prevSeq);
    expect(tracker.claimSteer("b", "room", pause!, "Owner")).toBeNull();

    // a newer owner steer on the room thread prevents steering an older pause
    const olderPause = pause!;
    const newer = tracker.noteOwnerMessage({ botId: "b", threadId: "room", source: "group", text: "continue", refs: ["m3"] });
    tracker.noteTurnDispatched("b", "room", "group", newer.order, 0);
    expect(tracker.claimSteer("b", "room", olderPause, "Owner")).toBeNull();

    tracker.endTurn("room");
    const laterPause = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "stop", refs: ["p2"] }).pause!;
    expect(tracker.claimSteer("b", "room", laterPause, "Owner")).toBeNull();
  });

  it("cleans up on forgetBot and forgetThread and bounds stored orders", () => {
    const tracker = createCrossChatPause();
    const first = tracker.noteOwnerMessage({ botId: "b", threadId: "priv", source: "private", text: "pause", refs: ["old"] });
    for (let i = 0; i < 2_100; i += 1) tracker.recordOrder("b", [`ref-${i}`]);
    expect(tracker.orderOf("b", "old")).toBeUndefined();
    expect(tracker.orderOf("b", "ref-2099")).toBeDefined();

    tracker.noteTurnDispatched("b", "room", "group", 1, 0);
    tracker.forgetThread("room");
    expect(tracker.claimSteer("b", "room", first.pause!, "Owner")).toBeNull();

    tracker.forgetBot("b");
    expect(tracker.orderOf("b", "ref-2099")).toBeUndefined();
    expect(tracker.pauseFor("b", "room", "group", 0)).toBeNull();
  });
});
