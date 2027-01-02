import { describe, expect, it } from "vitest";

import { createCrossChatPause, isPauseInstruction } from "./cross-chat-pause.ts";

// a stop word that a bot is asked about or asked to build with is no stop
const STOPS = `취소 | 취소! | 취소요 | 취소ㅋㅋ 그냥 내가 할게 | 취소취소!! 잘못 눌렀어 | 잠깐 취소 | 아니 취소해 | 취소해줘 | 취소해 주세요 | 취소하자
  | 취소할게요 제가 착각했어요 | 취소 좀 해줘 | 취소했으면 좋겠어 | 취소 그거 안 해도 돼 | 중단 | 중단해 줄래? | 중단하고 기다려 | 중단하는 게 좋겠어요
  | 중단해도 돼 이제 필요 없어졌어 | 중단 바랍니다 | 중단 그거 지우지 마 | 보류 | 보류하자 | 보류합시다 내일 다시 얘기해요 | 일단 보류 급한 거 아니야
  | 보류 내일 다시 얘기하자 | 보류하도록 해 | 그만 | 그만해 | 그만둬 | 그만 보내줘 | 그만 좀 고쳐 | 그만하라고 했잖아 | 멈춰 제발 | 멈춰 줄 수 있어?
  | 멈춰 있어 내가 부를 때까지 | 멈추자 | 멈추시면 됩니다
  | 멈춰 줬으면 해 | 취소하는 걸로 할게요 | 그만해도 되요 이거면 충분해요 | 그만좀 보내 | 취소, 잘못 눌렀어 | 일시정지 | 일시 정지 10분만 | 일시정지 전화하고 올게 | 일시정지 가능할까요? | 일시정지시켜
  | 일시 정지하고 있어 | stop the deploy | stop the deploy when you see this | stop it from deleting my files! | pause the upload | pause the run when possible
  | cancel it please | cancel the run if it's still going | abort the migration
  | 중단해 주셨으면 좋겠습니다 | 멈춰 주셨으면 합니다 | 보류해 주셨으면 해요 | 취소해 주셨으면 고맙겠습니다 | 그만해 주셨음 좋겠어요 | 멈춰 줬음 해 | 중단해 주셨으면...
  | 중단시켜 주셨으면 합니다 | 중단했으면 합니다 | 취소했음 좋겠어요 | 중단하면 좋겠습니다 | 하던 일은 잠시 후에 볼게요. 중단하시면 감사하겠습니다 | 중단하면 안 될까요? | 취소하면 안 돼? | 멈춰 주신 다음 기다려 주세요 | 보류하기 바랍니다
  | 멈추기로 하죠 | 중단하는 쪽으로 부탁드려요 | 멈추라고요 | 그만하자고요 | 멈춰 달라고 했잖아 | 취소해 달라고요 | 취소하려고요 | 중단하려고 합니다 | 중단 가능하실까요?
  | 중단 요청드립니다 | 취소 처리해 주세요 | 취소 할 수 있을까요? | 바로 취소 | 당장 멈춰 주세요 | 전부 중단해 주세요 | 그만해 주실래요 | 일단 멈춰 줄 수 있을까요`.split(/\s+\|\s+/);
const ORDERS = `취소 버튼 색을 바꿔줘 | 취소 버튼이 너무 커 | 취소버튼 색 바꿔줘 | 취소한 주문이 몇 개야? | 취소된 예약 보여줘 | 취소하는 방법 알려줘 | 취소하면 환불돼?
  | 취소해야 할 구독 보여줘 | 취소해 둔 주문 다시 살려줘 | 취소해 달라는 메일이 왔어 | 취소해줘서 고마워 | 취소 안 해도 돼 | 취소 하지 마 | 취소선 그어줘
  | 취소가 안 돼 | 취소 하루 전에 알려줘 | 중단 없이 계속해 | 중단된 작업 이어서 해줘 | 중단하기 전에 저장해줘 | 중단 사유 적는 칸 만들어줘 | 보류 중인 주문을 보여줘
  | 보류 건은 내일 처리해줘 | 보류 해제해줘 | 보류랑 대기는 뭐가 달라? | 그만둔 직원 목록 만들어줘 | 그만큼만 더 해줘 | 그만 보기 눌러도 팝업이 또 떠
  | 그만 물어보고 알아서 해줘 | 그만하라고 할 때까지 계속 만들어줘 | 멈추면 알림 보내줘 | 멈추는 버튼 추가해줘 | 멈추지 않게 해줘 | 멈추더니 저장한 게 다 날아갔어 | 그만두고 싶다는 직원이랑 면담 잡아줘
  | 멈춰 있는 서버 다시 켜줘
  | 멈춰 버렸어 앱이 | 멈춰도 배경음악은 계속 나오게 해줄래 | 멈춤 버튼 추가해줘 | 일시정지 아이콘 바꿔줘 | 일시정지 풀어 | 일시정지한 노래 다시 틀어줘
  | 일시정지 화면에 남은 시간도 보여줘 | 일시정지가 안 먹혀 아이폰에서만 | stop the timer when I click | stop button needs a red border | pause button does nothing on my phone
  | pause the video when the tab is hidden | pause between slides is too long | pause() returns undefined | pause option would be nice
  | cancel button is too big | cancel the request when the page closes
  | 취소해 주셨으면 환불되나요? | 취소해 주셨던 예약 다시 잡아줘 | 취소하면 좋은 점이 뭐야? | 취소하기로 한 예약 보여줘 | 취소해 달라고 메일 써줘 | 취소하려고 하는데 어디를 눌러?
  | 취소 요청 목록 보여줘 | 취소 요청드리려면 어디로 메일 보내? | 취소 처리된 주문 보여줘 | 취소 처리하는 방법 알려줘 | 바로 취소 버튼 만들어줘 | 전부 취소된 주문이야?
  | abort signal is never passed on | abort the upload if the file is bigger than 10mb | hold music is too loud`.split(/\s+\|\s+/);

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

  it.each(STOPS)("hears a stop: %s", (text) => {
    expect(isPauseInstruction(text)).toBe(true);
  });

  it.each(ORDERS)("hears an order, not a stop: %s", (text) => {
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
