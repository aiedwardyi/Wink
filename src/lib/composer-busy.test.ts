import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  composerBusyChrome,
  composerBusySendAction,
  composerSendSourceText,
  modelForNextSend,
  peelNextBusyRoomSend,
  rearmRoomFlushHold,
  roomLineSteers,
  roomLineTaker,
} from "./composer-busy";
import { imageSupportForTargets } from "./composer-attachments";
import { translate } from "./i18n";
import { en, ko } from "./i18n-catalog";

const enT = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) =>
  translate("en", key, vars);

const here = dirname(fileURLToPath(import.meta.url));
const composer = readFileSync(join(here, "../components/Composer.tsx"), "utf8");
const chatView = ["ChatView.tsx", "ChatBubble.tsx"]
  .map((file) => readFileSync(join(here, "../components", file), "utf8"))
  .join("\n");

const idle = "Message Scout";

describe("composerBusyChrome", () => {
  it("keeps the 1:1 box a chat field while a turn is in flight", () => {
    const chrome = composerBusyChrome({
      busy: true,
      canSteer: false,
      idlePlaceholder: idle,
    });
    expect(chrome.placeholder).toBe(idle);
    expect(chrome.sendAriaKey).toBe("composer.sendMessage");
    expect(chrome.sendTitleKey).toBe("composer.send");
    expect(chrome.placeholder).not.toMatch(/working|turn finishes/i);
  });

  it("lets steer stay a send, not a queue lecture", () => {
    const chrome = composerBusyChrome({
      busy: true,
      canSteer: true,
      idlePlaceholder: idle,
    });
    expect(chrome.placeholder).toBe(idle);
    expect(chrome.sendAriaKey).toBe("composer.sendIntoTurn");
    expect(enT(chrome.sendTitleKey)).toBe("Send now. Ctrl+Enter sends after this turn");
  });

  it("names the hold on touch instead of Ctrl+Enter", () => {
    const chrome = composerBusyChrome({
      busy: true,
      canSteer: true,
      idlePlaceholder: idle,
      touch: true,
    });
    expect(chrome.sendAriaKey).toBe("composer.sendIntoTurnTouch");
    expect(enT(chrome.sendTitleKey)).toBe("Tap to send now. Hold to send after this turn");
  });

  it("gives a busy room the 1:1 chrome instead of a queue lecture", () => {
    const steer = composerBusyChrome({ busy: true, canSteer: true, idlePlaceholder: "Message Launch" });
    expect(steer).toEqual({
      placeholder: "Message Launch",
      sendAriaKey: "composer.sendIntoTurn",
      sendTitleKey: "composer.sendIntoTurn",
    });
    const waits = composerBusyChrome({ busy: true, canSteer: false, idlePlaceholder: "Message Launch" });
    expect(waits.placeholder).toBe("Message Launch");
    expect(waits.sendTitleKey).toBe("composer.send");
  });

  it("is idle chrome when nobody is working", () => {
    const chrome = composerBusyChrome({
      busy: false,
      canSteer: false,
      idlePlaceholder: idle,
    });
    expect(chrome).toEqual({
      placeholder: idle,
      sendAriaKey: "composer.sendMessage",
      sendTitleKey: "composer.send",
    });
  });
});

describe("Composer wiring", () => {
  it("keeps busy sending open without exposing the fallback queue", () => {
    expect(composer).toContain("disabled={locked}");
    expect(composer).not.toMatch(/disabled=\{[^}]*(?:busy|approval)/);
    expect(composer).not.toContain("pendingSteer.map");
  });
  it("sends a held room line with the time the user queued it", () => {
    const store = readFileSync(join(here, "../state/store.tsx"), "utf8");
    expect(composer).toMatch(/dropQueued\(entry\.draft\.sendId\);\s*dispatch\(\{\s*type: "sendGroup",[^}]*actedAt: entry\.at,/);
    expect(composer).toMatch(/commitQueued\(rest\);\s*dispatch\(\{\s*type: "sendGroup",[^}]*actedAt: next\.at,/);
    expect(store).toMatch(/takeClosedRoomHold\(draftId\);[\s\S]{0,300}?type: "sendGroup",[^}]*actedAt: at,/);
  });
  it("uses composerBusyChrome and does not hard-code the 1:1 wait lecture", () => {
    expect(composer).toContain("composerBusyChrome");
    expect(composer).not.toContain('t("composer.waitHint"');
    expect(composer).not.toContain("composer.waitHint");
    expect(composer).toContain("disabled={locked}");
    expect(composer).not.toMatch(/disabled=\{[^}]*busy/);
    expect(chatView).toContain("withAcceptedMessages");
    expect(composer).toContain("composerBusySendAction");
    expect(composer).toContain("composerSendSourceText");
    expect(composer).toContain("peelNextBusyRoomSend");
    expect(composer).toContain("takeRestoredSendId");
    expect(composer).toContain("rearmRoomFlushHold");
    expect(composer).toContain("changeRoomHolds");
    expect(composer).toContain("getRoomHolds");
    expect(composer).not.toMatch(/for \(const entry of unsent/);
    expect(composer).not.toMatch(/restoreDraft\(last\.draft\)/);
    expect(composer).not.toMatch(/group && queued\) return/);
    expect(composer).not.toContain("disabled={Boolean(group && queued)}");
    expect(composer).not.toMatch(/entry\.text\)\.join\(/);
    expect(composer).not.toContain("composer.queuedUntil");
  });

  it("demotes a pasted image to a file without the image-support notice", () => {
    const paste = composer.slice(composer.indexOf("onPaste="), composer.indexOf("onKeyUp="));
    expect(paste).toContain("pasteImages(imageFiles)");
    expect(paste).not.toContain("showImageSupportNotice");
    const pick = composer.slice(composer.indexOf("const pickFiles = "), composer.indexOf("const idlePlaceholder = "));
    expect(pick).toContain("intakeFiles(picked");
    expect(pick).not.toContain("showImageSupportNotice");
  });
});

/** Desktop QA fill+Enter burst: each line is already in the live textarea,
 * while React's rendered draft may still be the previous send (or empty). */
function busyEnterBurst(
  lines: string[],
  input: { locked?: boolean; isRoom: boolean; busy: boolean },
  renderedDraft = "",
): string[] {
  const accepted: string[] = [];
  let rendered = renderedDraft;
  for (const live of lines) {
    const action = composerBusySendAction({
      locked: Boolean(input.locked),
      isRoom: input.isRoom,
      busy: input.busy,
      heldCount: accepted.length,
    });
    if (action === "block") continue;
    const text = composerSendSourceText(live, rendered);
    if (!text.trim()) continue;
    accepted.push(text);
    rendered = "";
  }
  return accepted;
}

const spamLines = Array.from({ length: 8 }, (_, index) => `ADV-QUEUE-${index}`);

describe("busy Enter-spam", () => {
  it("sends every 1:1 line from a live fill+Enter burst even when React still shows the first", () => {
    expect(busyEnterBurst(spamLines, { isRoom: false, busy: true }, "ADV-QUEUE-0")).toEqual(spamLines);
  });

  it("takes every room line while a member is speaking instead of dropping after the first", () => {
    expect(busyEnterBurst(spamLines, { isRoom: true, busy: true })).toEqual(spamLines);
  });

  it("sends a busy room's plain Enter at once, like a 1:1, and holds only Ctrl+Enter", () => {
    const busyRoom = { locked: false, isRoom: true, busy: true };
    expect(composerBusySendAction(busyRoom)).toBe("dispatch");
    expect(composerBusySendAction({ ...busyRoom, after: true })).toBe("enqueue");
    expect(composerBusySendAction({ locked: false, isRoom: false, busy: true, after: true })).toBe("dispatch");
  });

  it("does not treat an already-held room send as a hard stop", () => {
    expect(
      composerBusySendAction({ locked: false, isRoom: true, busy: true, after: true, heldCount: 1 }),
    ).toBe("enqueue");
    expect(
      composerBusySendAction({ locked: false, isRoom: true, busy: true, after: true, heldCount: 7 }),
    ).toBe("enqueue");
  });

  it("still POSTs 1:1 while busy and blocks only a locked composer", () => {
    expect(composerBusySendAction({ locked: false, isRoom: false, busy: true, heldCount: 3 })).toBe(
      "dispatch",
    );
    expect(composerBusySendAction({ locked: true, isRoom: false, busy: true })).toBe("block");
    expect(composerBusySendAction({ locked: false, isRoom: true, busy: false })).toBe("dispatch");
  });

  it("prefers the live textarea so a stale rendered draft cannot resend or drop later lines", () => {
    expect(composerSendSourceText("ADV-QUEUE-1", "ADV-QUEUE-0")).toBe("ADV-QUEUE-1");
    expect(composerSendSourceText("ADV-QUEUE-1", "")).toBe("ADV-QUEUE-1");
    expect(composerSendSourceText("", "ADV-QUEUE-0")).toBe("");
    expect(composerSendSourceText(undefined, "ADV-QUEUE-0")).toBe("ADV-QUEUE-0");
  });

  it("rearms the remaining hold after a flush error so later lines are not stuck", () => {
    const remaining = spamLines.slice(1).map((text) => ({ text }));
    const rearmed = rearmRoomFlushHold(remaining);
    expect(rearmed).toEqual(remaining);
    expect(rearmed).not.toBe(remaining);
    expect(rearmRoomFlushHold([])).toEqual([]);
  });

  it("peels room holds FIFO so settle flushes ADV-QUEUE-0..n in order", () => {
    const texts: string[] = [];
    let queue = spamLines.map((text) => ({ text }));
    while (queue.length) {
      const peeled = peelNextBusyRoomSend(queue);
      if (!peeled.next) break;
      texts.push(peeled.next.text);
      queue = peeled.rest;
    }
    expect(texts).toEqual(spamLines);
  });
});

describe("roomLineSteers", () => {
  const members = [{ id: "scout", name: "Scout" }, { id: "pixel", name: "Pixel" }];

  it("joins the busy member's turn only when that member alone would answer", () => {
    expect(roomLineSteers("also check the tests", members, "scout")).toBe(true);
    expect(roomLineSteers("@Scout also the tests", members, "scout")).toBe(true);
    expect(roomLineSteers("@Pixel take a look", members, "scout")).toBe(false);
    expect(roomLineSteers("@Scout @Pixel both of you", members, "scout")).toBe(false);
    expect(roomLineSteers("@everyone stop", members, "scout")).toBe(false);
    expect(roomLineSteers("hi", members, null)).toBe(false);
  });

  it("joins the turn of a member working beside the main one, and only that one's", () => {
    const beside = [{ id: "pixel" }];
    const line = (text: string) => roomLineTaker(text, members, "scout", null, undefined, undefined, undefined, undefined, beside)?.id;
    expect(line("@Pixel make it round")).toBe("pixel");
    expect(line("@Scout also the tests")).toBe("scout");
    expect(line("also check the tests")).toBe("scout");
    expect(line("@Scout @Pixel both of you")).toBeUndefined();
  });
});

describe("queued follow-up copy", () => {
  it("softens the pending-chip lecture without dropping the queue", () => {
    expect(en["chat.queuedSendsNext"]).toBe("Sends next");
    expect(ko["chat.queuedSendsNext"]).toBe("다음 순서로 보내요");
    expect(chatView).toContain('t("chat.queuedSendsNext")');
    expect(chatView).not.toMatch(/Queued — sends when this turn finishes/);
  });
});

describe("modelForNextSend", () => {
  const instances = [
    { instanceId: "text", capabilities: { images: false } },
    { instanceId: "vision", capabilities: { images: true } },
  ];
  const running = { instanceId: "text", model: "a" };
  const pending = { instanceId: "vision", model: "b" };
  const imagesFor = (input: { busy: boolean; canSteer: boolean }) =>
    imageSupportForTargets(instances, [
      { modelSelection: modelForNextSend({ modelSelection: running, pendingModelSelection: pending }, input) },
    ]);

  it("validates a queued image against the pending model", () => {
    expect(imagesFor({ busy: true, canSteer: false })).toBe("supported");
  });

  it("uses the pending pick even when the running model takes steers", () => {
    expect(imagesFor({ busy: true, canSteer: true })).toBe("supported");
  });

  it("still steers a change of effort alone to the running model", () => {
    const bot = { modelSelection: running, pendingModelSelection: { ...running, effort: "high" as const } };
    expect(modelForNextSend(bot, { busy: true, canSteer: true })).toBe(running);
  });

  it("uses the running model when idle", () => {
    expect(imagesFor({ busy: false, canSteer: false })).toBe("unsupported");
  });

  it("is wired into the composer's image check", () => {
    expect(composer).toContain("modelForNextSend(bot, { busy, canSteer: canSteer && !after })");
  });
});
