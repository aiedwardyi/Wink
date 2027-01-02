// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { StoreProvider, type Bot, type Message } from "@/state/store";
import { ChatView, clearLivePaneCache } from "./ChatView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
}

const launch = (i: number): Message => ({ id: `launch-${i}`, at: i + 1, role: "bot", kind: "launch", text: `Launched W${i} | Opus 5.5 | high\nSession: ${i}0000000-1` });
const request: Message = { id: "request", workerPermission: "open", workerSessionId: "00000000-1", at: 20, role: "bot", kind: "note", text: "[pane 00000000] [W0 | Opus 5.5 | high] from Ada (ada): PERMISSION: Review" };

const bot = (workers: number): Bot => ({
  id: "ada", threadId: "thread-ada", name: "Ada", title: "", description: "", notifications: false, color: "iris", unread: false,
  modelSelection: { instanceId: "inst", model: "m" },
  messages: [{ id: "u", at: 0, role: "user", kind: "text", text: "go" }, ...Array.from({ length: workers }, (_, i) => launch(i)), ...(workers ? [request] : [])],
} as unknown as Bot);

async function mount(workers: number, phone: boolean, chat = bot(workers)) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(ChatView, { bot: chat }))));
  const header = host.querySelector<HTMLElement>("[class*='@container/chathead']")!;
  return { header, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

afterEach(() => {
  applyLocale("en");
  clearLivePaneCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("chat header worker badge", () => {
  it.each([[true, false], [false, false], [true, true], [false, true]])("ignores earlier launches, hasMore=%s remote=%s", async (hasMore, remoteWorker) => {
    const chat = { ...bot(0), hasMore, pageHead: "u" };
    chat.messages = [...Array.from({ length: 7 }, (_, i) => ({ ...launch(i), remoteWorker })), ...chat.messages];
    const { header, unmount } = await mount(0, true, chat);
    try {
      expect(header.querySelector("[data-worker-badge]")).toBeNull();
    } finally { await unmount(); }
  });

  it.each([false, true])("shows a badge for one waiting worker with none running with phone=%s", async (phone) => {
    const { header, unmount } = await mount(1, phone);
    try {
      expect(header.querySelector("[data-worker-strip]")).toBeNull();
      const button = header.querySelector("[data-show-pane-button]")!;
      expect(button.querySelector("[data-worker-badge]")?.textContent).toBe("1");
      expect(button.getAttribute("title")).toBe("Side pane");
      expect(button.getAttribute("aria-label")).toBe("0 working, 1 waiting, 0 failed, 0 done. Show workers");
      expect(header.querySelector("[data-worker-status]")).toBeNull();
    } finally { await unmount(); }
  });

  it.each([false, true])("counts all seven open workers on the badge in the waiting color with phone=%s", async (phone) => {
    const { header, unmount } = await mount(7, phone);
    try {
      expect(header.querySelector("[data-worker-strip]")).toBeNull();
      const button = header.querySelector("[data-show-pane-button]")!;
      expect(button.querySelector("[data-worker-badge]")?.textContent).toBe("7");
      expect(button.querySelector("[data-worker-badge]")?.classList.contains("bg-warning")).toBe(true);
      expect(button.getAttribute("aria-label")).toBe("6 working, 1 waiting, 0 failed, 0 done. Show workers");
    } finally { await unmount(); }
  });

  it.each([false, true])("puts the side pane toggle after the model picker with phone=%s", async (phone) => {
    const { header, unmount } = await mount(7, phone);
    try {
      const picker = header.querySelector("[data-model-label]")!;
      const button = header.querySelector("[data-show-pane-button]")!;
      expect(picker.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally { await unmount(); }
  });

  it("has no badge and no worker line without workers", async () => {
    const { header, unmount } = await mount(0, false);
    try {
      expect(header.querySelector("[data-worker-badge]")).toBeNull();
      expect(header.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("Side pane");
      expect(header.querySelector("[data-worker-status]")).toBeNull();
    } finally { await unmount(); }
  });

  it("labels the badge in Korean", async () => {
    applyLocale("ko");
    const { header, unmount } = await mount(7, false);
    try {
      expect(header.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("작업 중 6개, 대기 중 1개, 실패 0개, 완료 0개. 작업자 보기");
    } finally { await unmount(); }
  });
});
