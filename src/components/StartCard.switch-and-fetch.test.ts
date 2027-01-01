// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { closeShow } from "@/lib/show-pane";
import { endStartFlows, startFlow, type StartLine } from "@/lib/start-flow";
import { StoreProvider, useStoreSelect, type Bot, type InstanceInfo, type Message } from "@/state/store";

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
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: true, authChecked: true },
  models: {
    default: "claude-model",
    options: [
      { id: "claude-model", label: "Claude" },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
    ],
  },
};

const nova: Bot = {
  id: "nova",
  threadId: "thread-nova",
  name: "Nova",
  title: "",
  description: "",
  notifications: false,
  color: "blue",
  unread: false,
  busy: false,
  activity: "idle",
  modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" },
  messages: [],
};

function Open() {
  const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
  return createElement(ChatView, { bot });
}

let host: HTMLElement;
let unmount: () => Promise<void>;
let events = 1;

const event = (frame: object) =>
  act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify(frame), lastEventId: `s:${++events}` }));
const press = (line: StartLine) =>
  act(async () => host.querySelector<HTMLButtonElement>(`[data-start-line="${line}"]`)!.click());

async function mount({ phone = false } = {}) {
  localStorage.clear();
  endStartFlows();
  if (phone) {
    vi.stubGlobal("ogb", undefined);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    );
  } else {
    vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn().mockResolvedValue({ ok: true }) });
  }
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let clock = performance.now();
  let sent = 0;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run((clock += 50))));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (url.startsWith("/api/phone-relay")) return Response.json({ available: true, configured: true, enabled: true, state: "connected", host: "pc.wink.test" });
    if (url === "/api/phone/devices") return Response.json({ phones: [], paired: null });
    if (url === "/api/phone/pairing") return Response.json({ id: "code", url: "https://pc.wink.test/pair#k=1", code: "123451", expiresAt: Date.now() + 120_000, remainingMs: 120_000 });
    if (url.endsWith("/messages") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      return Response.json({
        ok: true,
        threadId: nova.threadId,
        message: { id: `said-${++sent}`, at: Date.now(), role: "user", kind: "text", text: body.text ?? "", sendId: body.sendId },
      });
    }
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Open)))),
  );
  unmount = () => act(async () => root.unmount());
  await act(async () => FakeEventSource.last?.onopen?.());
  await event({ kind: "hello", resumed: false, cursor: "s:1" });
  await act(async () => { await vi.dynamicImportSettled(); });
}

beforeEach(() => {
  events = 1;
});

afterEach(async () => {
  await unmount?.();
  closeShow();
  endStartFlows();
  host?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function startBuild(phone = false) {
  await mount({ phone });
  await press("build");
  await vi.waitFor(() => expect(startFlow(nova.threadId)?.line).toBe("build"));
  const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/messages"));
  const said: Message = {
    id: "said-1",
    at: Date.now(),
    role: "user",
    kind: "text",
    text: "Make me something.",
    sendId: JSON.parse(String(sent?.[1]?.body)).sendId,
  };
  await event({ kind: "message", threadId: nova.threadId, message: said });
}

async function allSix() {
  await act(async () => { await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>("[data-start-bar] button")).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).not.toBeNull());
}

it("does not pop an abandoned build question above the message box after switching to another line via All six", async () => {
  await startBuild();
  await event({
    kind: "message",
    threadId: nova.threadId,
    message: {
      id: "asks-names",
      parentId: "said-1",
      at: Date.now(),
      role: "bot",
      kind: "options",
      card: {
        title: "Your bot has a question",
        subtitle: "May I look at your file names?\nDesktop and Downloads. I open nothing.",
        options: ["Look at the names", "Ideas without files"],
        askUser: true,
        staysOpen: true,
      },
    } satisfies Message,
  });
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")?.textContent).toContain("I open nothing."));
  expect(host.querySelector("[data-pending-question]")).toBeNull();

  await allSix();
  await press("point");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")?.textContent).toContain("I step aside. You point."));

  // The abandoned build question must not pop up above the message box beneath the new line.
  expect(host.querySelector("[data-pending-question]")).toBeNull();
});

it("keeps late build ideas out of the phone card while the code stands", async () => {
  await startBuild();
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await allSix();
  await press("phone");
  await act(async () => { await vi.dynamicImportSettled(); });
  const step = () => host.querySelector("[data-start-step]");
  await vi.waitFor(() => expect(step()?.querySelector("[data-pairing-code]")?.textContent).toBe("123451"), { timeout: 8000 });

  await event({
    kind: "message",
    threadId: nova.threadId,
    message: {
      id: "ideas",
      parentId: "said-1",
      at: Date.now(),
      role: "bot",
      kind: "options",
      card: { title: "Nova asks", subtitle: "Which one?", options: ["A menu page", "A quiz", "A timer"], askUser: true },
    } satisfies Message,
  });
  expect(step()?.textContent).not.toContain("A menu page");
  expect(step()?.textContent).not.toContain("Which one?");
  expect(step()?.querySelector("h3")?.textContent).toBe("Scan with your phone.");
  expect(host.querySelector("[data-pending-question]")).toBeNull();
  expect(host.querySelector('[data-ask-user-record="dismissed"]')).not.toBeNull();
  expect(step()?.querySelector("[data-pairing-code]")?.textContent).toBe("123451");
});

it("keeps the file step on a phone when ideas from the previous turn arrive late", async () => {
  await startBuild(true);
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await allSix();
  await press("phone");
  const title = () => host.querySelector("[data-start-step] h3")?.textContent;
  await vi.waitFor(() => expect(title()).toBe("Your PC is listening."));
  const sent = vi.mocked(fetch).mock.calls.findLast(([url]) => String(url).endsWith("/messages"));
  const { text, sendId } = JSON.parse(String(sent?.[1]?.body));
  expect(text).toBe("Get files from my PC.");
  await event({ kind: "message", threadId: nova.threadId, message: {
    id: "said-2", parentId: "said-1", at: Date.now(), role: "user", kind: "text", text, sendId,
  } satisfies Message });
  expect(title()).toBe("Your PC is listening.");
  await event({ kind: "message", threadId: nova.threadId, message: {
    id: "ideas", parentId: "said-2", turnLineId: "said-1", at: Date.now(), role: "bot", kind: "options",
    card: { title: "Nova asks", subtitle: "Which one?", options: ["A menu page", "A quiz", "A timer"], askUser: true },
  } satisfies Message });
  expect(title()).toBe("Your PC is listening.");
});

it("keeps a 1-file phone fetch question inside StartStep instead of dropping it above the message box", async () => {
  await mount({ phone: true });
  await press("phone");
  await vi.waitFor(() => expect(startFlow(nova.threadId)?.line).toBe("phone"));
  const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/messages"));
  const said: Message = {
    id: "fetch-1",
    at: Date.now(),
    role: "user",
    kind: "text",
    text: "Get files from my PC.",
    sendId: JSON.parse(String(sent?.[1]?.body)).sendId,
  };
  await event({ kind: "message", threadId: nova.threadId, message: said });
  await event({
    kind: "message",
    threadId: nova.threadId,
    message: {
      id: "asks-1file",
      parentId: "fetch-1",
      at: Date.now(),
      role: "bot",
      kind: "options",
      card: {
        title: "Your bot has a question",
        subtitle: "Which one?\nThe newest on your desktop.",
        options: ["only-one.pdf"],
        askUser: true,
        staysOpen: true,
      },
    } satisfies Message,
  });

  await vi.waitFor(() => expect(host.textContent).toContain("only-one.pdf"));
  expect(host.querySelector("[data-start-step]")?.textContent ?? "").toContain("only-one.pdf");
  expect(host.querySelector("[data-pending-question]")).toBeNull();
});

it("does not leave the Pick one? model card standing after the bot switches to another AI", async () => {
  await mount();
  await press("model");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")?.textContent).toContain("Pick one?"));

  await event({
    kind: "bot",
    bot: {
      ...nova,
      modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-sonnet-5-6" },
    },
  });
  await act(async () => { await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(host.querySelector("[data-start-bar]")?.textContent).toContain("Done. What comes next?"));

  // Once the switch is done, the old "Pick one?" card must not stay in the way.
  expect(host.querySelector("[data-start-step]")).toBeNull();
});
