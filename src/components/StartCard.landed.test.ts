// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { closeShow } from "@/lib/show-pane";
import { beginStartFlow, endStartFlows, landStart, startFlow, startLanding, START_LINES, wroteHere } from "@/lib/start-flow";
import { StoreProvider, useStoreSelect, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { makeLine } from "../../shared/app-maker";
import { ChatView } from "./ChatView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" }, messages: [],
};
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const SAID = {
  en: { landed: "I'm on your PC now. May I look at the file names?", note: "Desktop and Downloads. I open nothing.", yes: "Look at the names", menu: "Menu", six: "Say one. I'll do it.", look: "Look at your phone.", both: "One chat, both screens." },
  ko: { landed: "저 지금 PC에 있어요. 파일 이름만 봐도 될까요?", note: "바탕 화면이랑 다운로드 폴더요. 열어 보진 않아요.", yes: "네, 이름만 보세요", menu: "메뉴", six: "말만 하세요. 제가 할게요.", look: "이제 폰을 봐 주세요.", both: "대화는 하나, 화면은 둘이에요." },
};
const ideas: Message = { id: "ideas", at: 3, parentId: "said", role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "Which one should I make for you?", options: ["Pitch page: your coffee", "Timer", "Colors"], askUser: true, staysOpen: true } };

function Open() {
  const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
  return createElement(ChatView, { bot });
}

let host: HTMLElement;
let unmount: () => Promise<void>;
let events: number;
let messages: Message[];
let instances: InstanceInfo[];
/** The phone that scanned, once it is in. */
let paired: { id: string; phone: { id: string; name: string } } | null;
const event = (frame: object) => act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify(frame), lastEventId: `s:${++events}` }));
const said = (message: Message) => event({ kind: "message", threadId: nova.threadId, message });
const typed = async (message: Message) => {
  const sendId = crypto.randomUUID();
  await act(async () => wroteHere(nova.threadId, sendId));
  await said({ ...message, sendId });
};
const text = () => host.querySelector("[data-orbit-transcript]")?.textContent ?? "";
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("[data-start-step] button")].find((each) => each.textContent === name);
const make = async () => {
  await vi.waitFor(() => expect(host.querySelector('[data-start-line="build"]')).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="build"]')!.click());
};
const sends = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/messages")).map(([, init]) => JSON.parse(String(init?.body)));

async function open({ phone = true, locale = "en" as "en" | "ko" } = {}) {
  localStorage.setItem("omb-locale", locale);
  applyLocale(locale);
  if (phone) vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  else vi.stubGlobal("ogb", { platform: "win32" });
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Open)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => FakeEventSource.last?.onopen?.());
  await event({ kind: "hello", resumed: false, cursor: "s:1" });
  await act(async () => { await vi.dynamicImportSettled(); });
}

beforeEach(() => {
  localStorage.clear();
  events = 1;
  messages = [];
  instances = [claude];
  paired = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let clock = performance.now();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(clock += 50)));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [{ ...nova, messages }], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (url.startsWith("/api/phone-relay")) return Response.json({ available: true, configured: true, base: "wink.test", enabled: true, state: "connected", host: "pc.wink.test", relayRttMs: 12, certNotAfter: null, lastError: null, nextRetryAt: null, problem: null });
    if (url === "/api/google-account") return Response.json({ connected: false });
    if (url === "/api/phone/devices") return Response.json({ phones: paired ? [paired.phone] : [], paired });
    if (url === "/api/phone/pairing") return Response.json({ id: "code", url: "https://pc.wink.test/pair#k=1", code: "123451", expiresAt: Date.now() + 120_000, remainingMs: 120_000 });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
});
afterEach(async () => {
  await unmount();
  closeShow();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(["en", "ko"] as const)("a phone straight from the scan (%s)", (locale) => {
  const words = SAID[locale];

  it("is asked for the file names before anything else, and the yes starts the ideas once", async () => {
    landStart(nova.threadId);
    await open({ locale });
    expect(host.querySelector("[data-start-step] h3")?.textContent).toBe(words.landed);
    expect(host.querySelector("[data-start-step] p")?.textContent).toBe(words.note);
    expect([...host.querySelectorAll("[data-start-step] button")].map((each) => each.textContent)).toEqual([words.yes, words.menu]);
    expect(host.querySelector("[data-start-card]")).toBeNull();
    expect(host.querySelector("[data-start-bar]")).toBeNull();
    const yes = button(words.yes)!;
    await act(async () => { yes.click(); yes.click(); });
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0].sendId).toMatch(/^app-maker-scan-/);
    expect(startFlow(nova.threadId)?.line).toBe("build");
    expect(text()).not.toContain(words.landed);
  });

  it("keeps asking while the PC orders and picks an idea", async () => {
    landStart(nova.threadId);
    await open({ locale });
    await said({ ...before[0]!, text: makeLine[locale] });
    await said(ideas);
    expect(host.querySelector("[data-start-step] h3")?.textContent).toBe(words.landed);
    expect(host.querySelector("[data-pending-question]")).toBeNull();
    await said(before[2]!);
    expect(startLanding(nova.threadId)).toBe("asked");
    await act(async () => button(words.yes)!.click());
    await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-scan-/));
  });

  it("finds the six behind Menu, and never the question again", async () => {
    landStart(nova.threadId);
    await open({ locale });
    await act(async () => button(words.menu)!.click());
    await vi.waitFor(() => expect(text()).toContain(words.six));
    expect(text()).not.toContain(words.landed);
    expect(startFlow(nova.threadId)).toBeUndefined();
    expect(sends()).toHaveLength(0);
    await unmount();
    await open({ locale });
    await vi.waitFor(() => expect(text()).toContain(words.six));
    expect(text()).not.toContain(words.landed);
  });

  it("keeps Menu open over history when the PC asks for ideas", async () => {
    messages = [{ id: "old", at: 1, role: "user", kind: "text", text: "Hello" }];
    landStart(nova.threadId);
    await open({ locale });
    await act(async () => button(words.menu)!.click());
    await said({ ...before[0]!, parentId: "old" });
    await said(ideas);
    expect(text()).toContain(words.six);
    expect(host.querySelector("[data-pending-question]")).not.toBeNull();
  });

  it("keeps the six behind Menu after a no in own words", async () => {
    landStart(nova.threadId);
    await open({ locale });
    await typed({ id: "no", at: 2, role: "user", kind: "text", text: "No." });
    expect(text()).not.toContain(words.landed);
    const bar = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>("[data-start-bar] button");
      expect(found?.textContent).toBe(words.menu);
      return found!;
    });
    await act(async () => bar.click());
    await vi.waitFor(() => expect(text()).toContain(words.six));
    expect(text()).not.toContain(words.landed);
    expect(sends()).toHaveLength(0);
  });

  it("says it is thinking on both the card and bar when Make follows Menu", async () => {
    landStart(nova.threadId);
    await open({ locale });
    await act(async () => button(words.menu)!.click());
    await make();
    await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-ideas-/));
    const { text, sendId } = sends()[0];
    await said({ id: "make", at: 2, role: "user", kind: "text", text, sendId });
    await event({ kind: "bot", bot: { id: nova.id, threadId: nova.threadId, busy: true, activity: "thinking" } });
    const thinking = locale === "en" ? "Nova is thinking" : "Nova가 생각하고 있어요";
    await vi.waitFor(() => expect(host.querySelector("[data-start-step] h3")?.textContent).toBe(thinking));
    expect(host.querySelector("[data-start-step] p")).toBeNull();
    expect(host.querySelector("[data-start-bar] [role=status]")?.textContent).toBe(thinking);
  });

  it("still asks after a reload before the first press", async () => {
    landStart(nova.threadId);
    await open({ locale });
    await unmount();
    await open({ locale });
    expect(text()).toContain(words.landed);
  });
});

it("keeps a refusal when the phone scans back into the same conversation", async () => {
  landStart(nova.threadId);
  await open();
  messages = [{ id: "no", at: 2, role: "user", kind: "text", text: "Please don’t." }];
  await typed(messages[0]!);
  expect(startLanding(nova.threadId)).toBe("no");
  await unmount();
  landStart(nova.threadId);
  await open();
  expect(text()).toContain(SAID.en.landed);
  await act(async () => button(SAID.en.menu)!.click());
  await make();
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-ideas-/));
});

it.each(["Menu", "own words", "a reload"])("looks at no file name on Make after the question was left by %s, until the next scan's yes", async (left) => {
  landStart(nova.threadId);
  await open();
  if (left === "own words") {
    await typed({ id: "no", at: 2, role: "user", kind: "text", text: "No, not my files." });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  } else await act(async () => button("Menu")!.click());
  if (left === "a reload") {
    await unmount();
    await open();
  }
  await make();
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-ideas-/));
  if (left === "own words") return;
  await unmount();
  landStart(nova.threadId);
  endStartFlows();
  await open();
  await act(async () => button("Look at the names")!.click());
  await vi.waitFor(() => expect(sends()[1]?.sendId).toMatch(/^app-maker-scan-/));
});

it("keeps the yes through a reload during the sign-in, for one line", async () => {
  landStart(nova.threadId);
  instances = [{ ...claude, snapshot: { state: "unavailable", cliMissing: true } }];
  await open();
  await act(async () => button("Look at the names")!.click());
  expect(sends()).toHaveLength(0);
  await vi.waitFor(() => expect(startLanding(nova.threadId)).toBe("yes"));
  await unmount();
  instances = [claude];
  await open();
  expect(text()).not.toContain(SAID.en.landed);
  await make();
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-scan-/));
  await vi.waitFor(() => expect(startLanding(nova.threadId)).toBeUndefined());
});

it.each([[true, /^app-maker-phone-/], [false, /^app-maker-(?!phone-|scan-)/]])("tells the bot nothing of a scan where one of the six was pressed: phone %s", async (phone, sendId) => {
  await open({ phone });
  await vi.waitFor(() => expect(host.querySelector('[data-start-line="build"]')).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="build"]')!.click());
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(sendId));
});

it.each([
  ["a phone that did not scan", undefined, true, []],
  ["a phone that scanned in another chat", "thread-mira", true, []],
  ["the PC", nova.threadId, false, []],
  ["a Settings scan in an old chat", undefined, true, [{ id: "old", at: 1, role: "user", kind: "text", text: "Hello" }]],
] as const)("asks nothing of %s", async (_, landed, phone, before) => {
  if (landed) landStart(landed);
  messages = [...before] as Message[];
  await open({ phone });
  if (!before.length) await vi.waitFor(() => expect(text()).toContain(SAID.en.six));
  expect(text()).not.toContain(SAID.en.landed);
  await said({ id: "more", at: 5, role: "user", kind: "text", text: "Hi." });
  expect(startFlow(nova.threadId)).toBeUndefined();
});

const before: Message[] = [
  { id: "said", at: 2, role: "user", kind: "text", text: "Make me something.", sendId: "app-maker-first" },
  ideas,
  { id: "pick", at: 4, parentId: "ideas", role: "user", kind: "text", text: "Timer", answersCard: "ideas" },
  { id: "page", at: 5, parentId: "pick", role: "bot", kind: "text", text: "[Timer](timer.html)" },
];

it("leaves the PC's ideas open when the unanswered phone opens again", async () => {
  landStart(nova.threadId);
  await open();
  await unmount();
  messages = before.slice(0, 2);
  await open();
  expect(text()).toContain(SAID.en.landed);
  expect(host.querySelector("[data-pending-question]")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith("/api/bots/nova/cards/ideas", expect.anything());
});

const picks = () => [...host.querySelectorAll("[data-start-step] button b")].map((each) => each.textContent);
const ordered = async (phone: boolean) => {
  await open({ phone });
  await make();
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  const order: Message = { id: "said", at: 2, role: "user", kind: "text", text: sends()[0].text, sendId: sends()[0].sendId };
  await said(order);
  return order;
};
const menu = async () => {
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-menu]")!.click());
};
const dismissed = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/cards/ideas"));

it.each([["phone", true], ["PC", false]] as const)("goes back to the same ideas by Continue on the %s, also after a reload, and sends nothing again", async (_, phone) => {
  const order = await ordered(phone);
  await said(ideas);
  for (const reload of [false, true]) {
    if (reload) {
      await unmount();
      messages = [order, ideas];
      await open({ phone });
    }
    await vi.waitFor(() => expect(picks()).toEqual(ideas.card!.options));
    await menu();
    await vi.waitFor(() => expect(host.querySelector('[data-start-line="build"] .start-go')?.textContent).toBe("Continue"));
    await make();
    await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
    expect(picks()).toEqual(ideas.card!.options);
  }
  expect(sends()).toHaveLength(1);
  expect(dismissed()).toEqual([]);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[data-start-step] button")].find((each) => each.textContent?.includes("Timer"))!.click());
  await vi.waitFor(() => expect(sends()[1]).toMatchObject({ cardId: "ideas", text: "Timer" }));
});

it("asks for ideas anew when Make is pressed after another line", async () => {
  await ordered(false);
  await said(ideas);
  await menu();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="model"]')!.click());
  await vi.waitFor(() => expect(startFlow(nova.threadId)?.line).toBe("model"));
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await menu();
  await make();
  await vi.waitFor(() => expect(sends()).toHaveLength(2));
});

it("keeps the phone's own ideas when it scans the code again", async () => {
  const order = await ordered(true);
  await said(ideas);
  await unmount();
  messages = [order, ideas];
  landStart(nova.threadId);
  await open();
  await vi.waitFor(() => expect(picks()).toEqual(ideas.card!.options));
  expect(text()).not.toContain(SAID.en.landed);
  await menu();
  await vi.waitFor(() => expect(text()).toContain(SAID.en.six));
  expect(dismissed()).toEqual([]);
});

it("takes no ideas from the PC by the Menu of a second scan", async () => {
  const order = await ordered(true);
  await unmount();
  messages = [order];
  landStart(nova.threadId);
  await open();
  expect(text()).toContain(SAID.en.landed);
  await act(async () => button(SAID.en.menu)!.click());
  await said(ideas);
  await vi.waitFor(() => expect(host.querySelector("[data-pending-question]")).not.toBeNull());
  expect(dismissed()).toEqual([]);
});

it.each([["model", undefined, true], ["phone", "scan", false], ["phone", undefined, true]] as const)("shows on the PC what the bot asks the phone, but not while the code stands: %s %s", async (line, sign, shown) => {
  messages = [{ ...before[0]!, sendId: "app-maker-phone-1" }, { ...ideas, card: { ...ideas.card!, subtitle: "What is your business called?", options: [] } }];
  beginStartFlow(nova.threadId, line, { sign, after: line === "phone" ? ideas.id : undefined });
  await open({ phone: false });
  expect(host.querySelector("[data-pending-question], [data-box-question]") !== null).toBe(shown);
});

it.each([1, 2, 3, 4])("leads on after Make with %i rows already there", async (count) => {
  messages = before.slice(0, count);
  landStart(nova.threadId);
  await open();
  expect(host.querySelector("[data-start-step] h3")?.textContent).toBe(SAID.en.landed);
  expect(host.querySelector("[data-pending-question]")).toBeNull();
  await act(async () => button(SAID.en.yes)!.click());
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-scan-/));
  expect(text()).toContain("Make me something.");
});

it.each(START_LINES)("asks again on a phone that last used %s and keeps Menu open over history", async (line) => {
  messages = [{ id: "old", at: 1, role: "user", kind: "text", text: "Hello" }];
  beginStartFlow(nova.threadId, line, { open: true });
  landStart(nova.threadId);
  await open({ locale: "ko" });
  expect(text()).toContain(SAID.ko.landed);
  expect(host.querySelector("[data-start-card]")).toBeNull();
  await act(async () => button(SAID.ko.menu)!.click());
  await vi.waitFor(() => expect(text()).toContain(SAID.ko.six));
  await make();
  await vi.waitFor(() => expect(sends()[0]?.sendId).toMatch(/^app-maker-ideas-/));
});

it("accepts a no in words after history, ignoring a late bot reply", async () => {
  messages = before.slice(0, 1);
  landStart(nova.threadId);
  await open();
  await said(ideas);
  expect(text()).toContain(SAID.en.landed);
  expect(host.querySelector("[data-pending-question]")).toBeNull();
  await typed({ id: "no", at: 4, parentId: "ideas", role: "user", kind: "text", text: "No." });
  expect(startLanding(nova.threadId)).toBe("no");
  expect(text()).not.toContain(SAID.en.landed);
  expect(text()).toContain("No.");
});

describe("the PC beside it", () => {
  const scanned = async (locale: "en" | "ko" = "en") => {
    await open({ phone: false, locale });
    if (messages.length) await act(async () => host.querySelector<HTMLButtonElement>("[data-start-menu]")!.click());
    await vi.waitFor(() => expect(host.querySelector('[data-start-line="phone"]')).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="phone"]')!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")).not.toBeNull(), { timeout: 8000 });
    paired = { id: "code", phone: { id: "p", name: "iPhone" } };
    await vi.waitFor(() => expect(startFlow(nova.threadId)?.sign).toBe("phoneIn"), { timeout: 8000 });
  };
  const order: Message = { id: "said", at: 2, role: "user", kind: "text", text: "Make me something.", sendId: "app-maker-scan-1" };

  it("keeps the direction to the phone after a page until the new order", async () => {
    messages = before;
    beginStartFlow(nova.threadId, "build");
    await scanned();
    expect(text()).toContain(SAID.en.look);
    await said({ ...order, id: "next", at: 6, parentId: "page" });
    expect(text()).not.toContain(SAID.en.look);
    expect(text()).toContain("Timer");
  }, 15_000);

  it("offers setup on the PC after Skip and returns to the paired chat on connection", async () => {
    localStorage.setItem("omb-no-ai-yet", "true");
    instances = [{ ...claude, snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install" }, docsUrl: "" } }];
    await scanned();
    expect(button("Claude")).toBeDefined();
    expect(text()).not.toContain(SAID.en.look);
    await event({ kind: "instances", instances: [claude] });
    await vi.waitFor(() => expect(text()).toContain(SAID.en.look));
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/phone/pairing")).toHaveLength(1);
    expect(sends()).toHaveLength(0);
  }, 15_000);

  it.each(["en", "ko"] as const)("says to look at the phone (%s)", async (locale) => {
    await scanned(locale);
    await vi.waitFor(() => expect(host.querySelector("[data-start-step] h3")?.textContent).toBe(SAID[locale].look));
  }, 15_000);

  it("tells the build the phone ordered, not the code", async () => {
    await scanned();
    await said(order);
    expect(host.querySelector("[data-start-step]")).toBeNull();
    await said(ideas);
    await vi.waitFor(() => expect(host.querySelector("[data-start-step] h3")?.textContent).toBe("Which one should I make for you?"));
    expect(host.querySelector("[data-start-step]")?.getAttribute("data-look")).toBeNull();
    expect(host.querySelector("[data-start-step]")?.textContent).not.toContain("Your phone is in");
    expect(host.querySelector("[data-start-bar]")?.textContent).toContain("Your turn: pick an idea");
  }, 15_000);
});
