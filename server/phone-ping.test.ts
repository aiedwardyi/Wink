import { describe, expect, it } from "vitest";

import type { Notification } from "./notify.ts";
import { createPingLimiter, pingForMailbox, pingForNotification } from "./phone-ping.ts";

const icon = "/avatars/icon-05-ledger-white.png";
const frame = (kind: Notification["kind"]): Notification => ({
  kind,
  botId: "bot-1",
  botName: "Scout",
  threadId: "thread-1",
  title: `Scout ${kind}`,
  body: "detail",
  icon: "/notify-icons/squircle-blue.png",
});

describe("pingForNotification", () => {
  it("always pings when a bot is blocked on you", () => {
    for (const kind of ["approval", "question", "takeover"] as const) {
      expect(pingForNotification(frame(kind))).toEqual({ title: `Scout ${kind}`, message: "detail", icon: "/notify-icons/squircle-blue.png", priority: 4 });
    }
    expect(pingForNotification(frame("routine-failed"))).toEqual({ title: "Scout routine-failed", message: "detail", icon: "/notify-icons/squircle-blue.png" });
  });

  it("pings done only for turns of 60 s or longer", () => {
    expect(pingForNotification(frame("done"))).toBeNull();
    expect(pingForNotification(frame("done"), 59_999)).toBeNull();
    expect(pingForNotification(frame("done"), 60_000)).toEqual({ title: "Scout done", message: "detail", icon: "/notify-icons/squircle-blue.png" });
  });

  it("pings an unattended routine run under 60 s, titled with the bot and routine", () => {
    const routine = { name: "Tool to try", unattended: true };
    expect(pingForNotification(frame("done"), 10_500, routine)).toEqual({ title: "Scout's alarm “Tool to try” finished", message: "detail", icon: "/notify-icons/squircle-blue.png" });
    expect(pingForNotification(frame("done"), undefined, routine)?.title).toBe("Scout's alarm “Tool to try” finished");
    expect(pingForNotification(frame("approval"), 1_000, routine)).toEqual({ title: "Scout's alarm “Tool to try” needs you", message: "detail", icon: "/notify-icons/squircle-blue.png", priority: 4 });
    expect(pingForNotification(frame("routine-failed"), 1_000, routine)?.title).toBe("Scout routine-failed");
  });

  it("keeps the 60 s rule for live chat and manual routine runs", () => {
    expect(pingForNotification(frame("done"), 10_500)).toBeNull();
    expect(pingForNotification(frame("done"), 10_500, { name: "Tool to try", unattended: false })).toBeNull();
  });
});

describe("pingForMailbox", () => {
  it("pings FAIL and BLOCKED reports in plain words with the first sentence", () => {
    expect(pingForMailbox("Scout", "FAIL PHONE-PING branch=x sha=abc dirty=no\nThe build broke on Windows. Logs are in out.txt.", icon)).toEqual({
      title: "Scout: worker failed",
      titleKo: "Scout: 작업자의 작업이 실패했어요",
      message: "PHONE-PING failed: The build broke on Windows.",
      messageKo: "PHONE-PING의 작업이 실패했어요: The build broke on Windows.",
      icon,
      tags: ["warning"],
    });
    expect(pingForMailbox("Scout", "BLOCKED NICK branch=none\r\nwhy", icon)).toMatchObject({ title: "Scout: worker needs an answer", message: "NICK needs an answer: why" });
    expect(pingForMailbox("Scout", "FAIL NICK branch=x sha=y dirty=no", icon)?.message).toBe("NICK failed.");
  });

  it("asks the plain sentence, not the codes under it", () => {
    const asked = "BLOCKED BUILD branch=x sha=y dirty=no\nPlain: Which account should I deploy to?";
    for (const text of [asked, `${asked}\ntsc n | 3 errors`]) {
      expect(pingForMailbox("Scout", text, icon)?.message).toBe("BUILD needs an answer: Which account should I deploy to?");
    }
  });

  it("stays quiet for DONE reports and plain notes", () => {
    expect(pingForMailbox("Scout", "DONE NICK branch=x sha=y dirty=no\nall good", icon)).toBeNull();
    expect(pingForMailbox("Scout", "the build FAILed", icon)).toBeNull();
    expect(pingForMailbox("Scout", "FAILED to start", icon)).toBeNull();
    expect(pingForMailbox("Scout", "FAIL to start the docs build", icon)).toBeNull();
    expect(pingForMailbox("Scout", "FAIL BUILD", icon)).toBeNull();
    expect(pingForMailbox("Scout", "", icon)).toBeNull();
  });
});

describe("createPingLimiter", () => {
  const scout = frame("done");

  it("expires a repeat even when an earlier entry came from a faster clock", () => {
    let now = 60_000;
    const allow = createPingLimiter(10_000, () => now);
    expect(allow(scout, "Ready", "A")).toBe(true);
    now = 1_000;
    expect(allow(scout, "Ready", "B")).toBe(true);
    expect(allow(scout, "Ready", "B")).toBe(false);
    now = 11_001;
    expect(allow(scout, "Ready", "B")).toBe(true);
  });

  it("keeps the same words in different chats and on different cards, once each", () => {
    const allow = createPingLimiter();
    const ping = (threadId: string, cardId?: string) => allow({ botId: "scout", threadId, cardId }, "Scout asks", "Ready?");
    expect([ping("muted"), ping("direct"), ping("direct"), ping("group", "one"), ping("group", "two"), ping("group", "two")])
      .toEqual([true, true, false, true, true, false]);
  });

  it("drops a repeat title+message per bot within 10 s", () => {
    let now = 0;
    const allow = createPingLimiter(10_000, () => now);
    expect(allow(scout, "Scout finished", "done")).toBe(true);
    expect(allow(scout, "Scout finished", "done")).toBe(false);
    expect(allow(scout, "Scout has a question", "done")).toBe(true);
    expect(allow({ ...scout, botId: "bot-2" }, "Scout finished", "done")).toBe(true);
    now = 9_999;
    expect(allow(scout, "Scout finished", "done")).toBe(false);
    now = 10_000;
    expect(allow(scout, "Scout finished", "done")).toBe(true);
  });

  it("lets two distinct FAIL reports through but drops an exact repeat", () => {
    let now = 0;
    const allow = createPingLimiter(10_000, () => now);
    const cardA = pingForMailbox("Scout", "FAIL CARD-A branch=x sha=abc dirty=no\ndetail", icon)!;
    const cardB = pingForMailbox("Scout", "FAIL CARD-B branch=x sha=abc dirty=no\ndetail", icon)!;
    expect(allow(scout, cardA.title, cardA.message)).toBe(true);
    now = 1_000;
    expect(allow(scout, cardB.title, cardB.message)).toBe(true);
    now = 2_000;
    expect(allow(scout, cardA.title, cardA.message)).toBe(false);
  });
});
