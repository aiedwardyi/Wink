// @vitest-environment happy-dom
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Action, Bot, InstanceInfo, Message } from "@/state/store";

const dispatched: Action[] = [];
let mockState = {
  bots: [] as Bot[],
  instances: [] as InstanceInfo[],
};

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({
      state: mockState,
      dispatch: (action: Action) => { dispatched.push(action); },
    }),
  };
});

import { I18nProvider, applyLocale } from "@/lib/i18n";

import { RoomToolChip } from "./GroupView";
import { ErrorRow } from "./ChatView";
import { chatUsageLimit } from "../../server/drivers/rate-limits";

describe("RoomToolChip", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    host?.remove();
    localStorage.clear();
    applyLocale("en");
    dispatched.length = 0;
  });

  const comm = { groupId: "pair", withBotId: "b2", withName: "Atlas", withColor: "pink" as const };
  const sent: Message = { id: "sent", at: 1, role: "bot", kind: "activity", tool: { name: "Message to @Atlas" }, comm: { ...comm, peer: "message" }, text: "Check the release.", from: { botId: "b1", name: "Alice", color: "blue" } };
  const reply: Message = { ...sent, id: "reply", tool: { name: "Reply from @Atlas" }, comm: { ...comm, peer: "reply" }, text: "Release is green." };
  async function renderRows(messages: Message[]) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(I18nProvider, null, ...messages.map((message) => createElement(RoomToolChip, { key: message.id, message }))));
    });
    return Array.from(host.querySelectorAll<HTMLButtonElement>("button[title]"));
  }

  it("shows the sent message and the reply under chips that open the pair room, and an older chip as today", async () => {
    const chips = await renderRows([{ id: "old", at: 1, role: "bot", kind: "activity", tool: { name: "@Atlas replied" }, comm }, sent, reply]);
    expect(host.firstElementChild?.className).toBe("flex justify-start");
    expect(chips.map((chip) => chip.querySelector("span.truncate")?.textContent)).toEqual(["@Atlas replied", "Message to @Atlas", "Reply from @Atlas"]);
    expect(Array.from(host.querySelectorAll("[data-peer-body]")).map((body) => body.textContent)).toEqual(["Check the release.", "Release is green."]);
    for (const chip of chips) {
      await act(async () => { chip.click(); });
    }
    expect(dispatched).toEqual([{ type: "select", id: "pair" }, { type: "select", id: "pair" }, { type: "select", id: "pair" }]);
  });

  it("shows a queued handoff with no room yet as a plain row with its message", async () => {
    const queued: Message = { id: "queued", at: 1, role: "bot", kind: "activity", tool: { name: "Queued for @Atlas, sends when this reply ends" }, comm: { ...comm, groupId: "" }, text: "Check the release." };
    await renderRows([queued]);
    expect(host.querySelector("button")).toBeNull();
    expect(host.querySelector("svg.lucide-chevron-right")).toBeNull();
    expect(host.querySelector("[data-peer-body]")?.textContent).toBe("Check the release.");
  });

  it("matches the conversation chip's keyboard foreground to hover", async () => {
    const [button] = await renderRows([sent]);
    const classes = new Set(button.className.split(/\s+/));
    expect(classes.has("hover:text-ink")).toBe(true);
    expect(classes.has("focus-visible:text-ink")).toBe(true);
  });

  it("draws the conversation and step chips flat, with a fill only on the button's hover and focus", async () => {
    const [button] = await renderRows([sent, { id: "step", at: 2, role: "bot", kind: "activity", tool: { name: "Bash: npm test", ok: true } }]);
    const row = host.querySelector(".font-mono")!.parentElement!;
    for (const chip of [button, row]) {
      const cls = new Set(chip.className.split(/\s+/));
      expect(cls.has("border-transparent")).toBe(true);
      expect([...cls].filter((c) => /^(bg-|border-hairline|rounded-(full|2xl))/.test(c))).toEqual([]);
    }
    for (const c of ["rounded-lg", "hover:bg-control", "focus-visible:bg-control", "hover:text-ink"]) expect(button.classList.contains(c)).toBe(true);
  });

  it("translates both labels into Korean in a room", async () => {
    localStorage.setItem("omb-locale", "ko");
    const chips = await renderRows([sent, reply]);
    expect(chips.map((chip) => chip.querySelector("span.truncate")?.textContent)).toEqual(["@Atlas에게 보낸 메시지", "@Atlas의 답장"]);
  });

  const at = Date.UTC(2027, 0, 1, 5);
  const session = at + 3600_000;
  const weekly = at + 75 * 3600_000;
  const la = "10pm (America/Los_Angeles)";
  const dated = "Jan 4, 12am (America/Los_Angeles)";
  const seoul = "9:20pm (Asia/Seoul)";
  const suffix = "(error type rate_limit, HTTP 429)";
  const clockOnly = chatUsageLimit("claude", `API Error: You've hit your session limit · resets ${seoul} ${suffix}`, [], true, Date.UTC(2027, 0, 1, 12))!;
  const generic = chatUsageLimit("claude", `You've hit your limit · resets ${la} ${suffix}`, [
    { id: "five_hour", usedPercent: 100, resetsAt: session },
    { id: "seven_day", usedPercent: 100, resetsAt: weekly },
  ], true, at)!;

  describe.each(["ko", "en"] as const)("provider resets in chat and group (%s)", (locale) => {
    it.each([
      // Pre-update rows only stored the scheduling reset, possibly null.
      [at, `You've hit your session limit · resets ${la} ${suffix}`, { resetsAt: weekly }, la, session],
      [at, `You've hit your weekly limit · resets ${dated}`, { resetsAt: null }, dated, weekly],
      [Date.UTC(2027, 0, 1, 12), clockOnly.message, clockOnly.usageLimit, seoul, Date.UTC(2027, 0, 1, 12, 20)],
      [at, generic.message, generic.usageLimit, la, session],
    ] as const)("uses the message received at %i: %s", async (receivedAt, message, usageLimit, reported, expected) => {
      localStorage.setItem("omb-locale", locale);
      const tool = { name: `error: ${message}`, usageLimit };
      host = document.createElement("div");
      root = createRoot(host);
      await act(async () => root.render(createElement(I18nProvider, null,
        createElement(ErrorRow, { botId: "bot", message, usageLimit, receivedAt }),
        createElement(RoomToolChip, { message: { id: "limit", at: receivedAt, role: "bot", kind: "activity", tool } }))));
      const clock = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      const time = clock.format(expected);
      const english = reported.endsWith(`(${clock.resolvedOptions().timeZone})`) ? message : message.replace(reported, time);
      const reasons = host.querySelectorAll("[data-engine-details-body]");
      expect(reasons).toHaveLength(2);
      for (const reason of reasons) {
        if (locale === "en") expect.soft(reason.textContent).toBe(english);
        else {
          expect.soft(reason.textContent).toContain(`${time} 초기화`);
          // some Node builds write AM and PM in a Korean time
          expect.soft(reason.textContent?.replace(time, "")).not.toMatch(/[a-z]/i);
        }
      }
    });
  });

  it("titles the chip in Korean in a room", async () => {
    localStorage.setItem("omb-locale", "ko");
    const chips = await renderRows([sent]);
    expect(chips[0].getAttribute("title")).toBe("Atlas 대화 열기");
  });

  it("shows handoff status lines in Korean in a room and as written in English", async () => {
    const line = (id: string, name: string): Message => ({ id, at: 1, role: "bot", kind: "activity", tool: { name, ok: false } });
    const rows = [
      line("denied", "Delegation to @Atlas denied by user"),
      line("failed", "error: delegation failed \u2014 Atlas is offline"),
      line("waiting", "Delegation to @Atlas waiting \u2014 they're busy (retry 1/3 when they finish)"),
      line("other", "error: the CLI exited"),
    ];
    const labels = () => Array.from(host.querySelectorAll(".border-transparent > span")).map((span) => span.textContent);
    await renderRows(rows);
    expect(labels()).toEqual([
      "You turned down passing this to @Atlas.",
      "@Atlas is busy, so this is waiting. Wink tries again when it's free (1 of 3).",
    ]);
    expect(Array.from(host.querySelectorAll(".bg-inset.text-ink span.break-words")).map((span) => span.textContent)).toEqual(["The bot stopped before finishing. You can send it again.", "The bot stopped before finishing. You can send it again."]);
    expect(Array.from(host.querySelectorAll("details div")).map((div) => div.textContent)).toEqual(["delegation failed \u2014 Atlas is offline", "the CLI exited"]);
    await act(async () => { root.unmount(); });
    host.remove();
    localStorage.setItem("omb-locale", "ko");
    await renderRows(rows);
    expect(labels()).toEqual([
      "@Atlas 봇에게 넘기는 것을 거절했어요.",
      "@Atlas 봇이 바빠서 기다리는 중이에요. 일이 끝나면 다시 시도해요 (1/3).",
    ]);
    expect(Array.from(host.querySelectorAll(".bg-inset.text-ink span.break-words")).map((span) => span.textContent)).toEqual(["봇의 답장이 중간에 멈췄어요. 다시 보내 볼 수 있어요.", "봇의 답장이 중간에 멈췄어요. 다시 보내 볼 수 있어요."]);
    expect(Array.from(host.querySelectorAll("summary")).map((summary) => summary.textContent)).toEqual(["자세히", "자세히"]);
    expect(Array.from(host.querySelectorAll("details div")).map((div) => div.textContent)).toEqual(["delegation failed \u2014 Atlas is offline", "the CLI exited"]);
  });

  it("shows handoff status lines whole in the UI font and keeps commands mono and truncated", async () => {
    const line = (id: string, name: string): Message => ({ id, at: 1, role: "bot", kind: "activity", tool: { name, ok: false } });
    await renderRows([
      line("waiting", "Delegation to @Atlas waiting \u2014 they're busy (retry 1/3 when they finish)"),
      line("queued", "Queued for @Atlas, sends when this reply ends"),
      line("failed", "error: delegation failed \u2014 Atlas is offline"),
      line("bash", "Bash: npm test"),
    ]);
    const spans = Array.from(host.querySelectorAll(".border-transparent > span"));
    expect(spans.map((span) => span.className)).toEqual([
      "min-w-0 max-w-[480px] break-words",
      "min-w-0 max-w-[480px] break-words",
      "min-w-0 max-w-[480px] truncate font-mono",
    ]);
    expect(host.querySelector(".bg-inset.text-ink .break-words")?.className).not.toMatch(/font-mono|truncate/);
  });

  it("translates Message from and the failed-turn details label into Korean in a room", async () => {
    localStorage.setItem("omb-locale", "ko");
    const received: Message = { id: "received", at: 1, role: "bot", kind: "activity", tool: { name: "Message from @Atlas" }, comm: { ...comm, peer: "from" } };
    const chips = await renderRows([received, { ...received, id: "old", comm }]);
    expect(chips.map((chip) => chip.querySelector("span.truncate")?.textContent)).toEqual(["@Atlas에게서 온 메시지", "@Atlas에게서 온 메시지"]);
    await act(async () => { root.unmount(); });
    host.remove();

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const failed: Message = { id: "a9", role: "bot", kind: "activity", tool: { name: "error: a long failure", ok: false }, at: 9 };
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(RoomToolChip, { message: failed, onRetry: () => {} })));
    });
    const details = host.querySelector("details")!;
    expect(details.querySelector("summary")?.textContent).toBe("자세히");
    expect(details.open).toBe(false);
    expect(details.querySelector("div")?.textContent).toBe("a long failure");
    await act(async () => { details.querySelector("summary")?.click(); });
    expect(details.open).toBe(true);
  });

  it("A rejected resend re-enables the Retry button", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    let capturedCallbacks: { onError?: () => void } | undefined;
    const onRetry = (callbacks?: { onError?: () => void }) => {
      capturedCallbacks = callbacks;
    };

    const message: Message = {
      id: "a1",
      role: "bot",
      kind: "activity",
      tool: { name: "error: failed", ok: false },
      at: 1,
    };

    await act(async () => {
      root.render(createElement(RoomToolChip, { message, onRetry }));
    });

    const button = host.querySelector("button");
    expect(button).not.toBeNull();
    expect(button?.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      button?.click();
    });

    expect(button?.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      capturedCallbacks?.onError?.();
    });

    expect(button?.hasAttribute("disabled")).toBe(false);
  });

  it("A failed turn keeps the raw error in closed Details", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const longError = `error: provider-private history is incompatible with the active route: reasoning replay rs_aaa:rs_bbb has no provider mapping, so this text runs long`;
    const message: Message = {
      id: "a9",
      role: "bot",
      kind: "activity",
      tool: { name: longError, ok: false },
      at: 9,
    };

    await act(async () => {
      root.render(createElement(RoomToolChip, { message, onRetry: () => {} }));
    });

    const shown = host.querySelector("span.break-words");
    expect(shown?.textContent).toBe("The bot stopped before finishing. You can send it again.");
    expect(shown?.className).not.toMatch(/truncate|font-mono/);
    const details = host.querySelector("details")!;
    const toggle = details.querySelector("summary")!;
    expect(toggle.textContent).toBe("Details");
    expect(details.open).toBe(false);
    expect(details.querySelector("div")?.textContent).toBe(longError.slice(6).trim());
    await act(async () => {
      toggle?.click();
    });

    expect(details.open).toBe(true);
    await act(async () => {
      toggle.click();
    });
    expect(details.open).toBe(false);
  });

  it("A setup error on the last activity from the sole responder: exposes the same action setupErrorAction gives 1:1", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const botAlice = {
      id: "b1",
      name: "Alice",
      color: "blue",
      modelSelection: { model: "claude-3-7-sonnet", instanceId: "claude" },
    } as unknown as Bot;
    const claudeInstance = {
      instanceId: "claude",
      driverKind: "claudeAgent",
      displayName: "Claude",
      models: { default: "claude-3-7-sonnet", options: [] },
      install: {
        command: { win32: "npm install -g @anthropic-ai/claude-code", darwin: "npm i", linux: "npm i" },
      },
      snapshot: { state: "unavailable", reason: "`claude` CLI not found", cliMissing: true },
    } as unknown as InstanceInfo;
    mockState = {
      bots: [botAlice],
      instances: [claudeInstance],
    };

    const cliMessage: Message = {
      id: "a1",
      role: "bot",
      kind: "activity",
      tool: { name: "error: claude cli missing", ok: false, setup: true },
      from: { botId: "b1", name: "Alice", color: "blue" as any },
      at: 2,
    };

    const prevOgb = window.ogb;
    window.ogb = { platform: "win32" } as any;
    try {
      await act(async () => {
        root.render(createElement(RoomToolChip, { message: cliMessage, onRetry: () => {} }));
      });

      // 1:1 setupErrorAction gives "cli", which renders EngineSetup with install action
      expect(host.querySelector("code")?.textContent).toBe(claudeInstance.install?.command?.win32);
      expect(host.textContent).toContain("Copy Command");
    } finally {
      window.ogb = prevOgb;
    }

    // Like 1:1, an older setup row still shows the fix, only without Retry
    await act(async () => {
      root.render(createElement(RoomToolChip, { message: cliMessage }));
    });

    expect(host.querySelector("code")?.textContent).toBe(claudeInstance.install?.command?.win32);
    expect(host.textContent).not.toContain("Retry");
  });
});
