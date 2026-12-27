// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type TaskResumePacket } from "@/state/store";

import { TaskRecoveryCard } from "./TaskRecoveryCard";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = {
  id: "b1", threadId: "t1", name: "Bot", busy: false, unread: false, messages: [],
  modelSelection: { instanceId: "inst", model: "m" },
} as unknown as Bot;
const packet: TaskResumePacket = {
  v: 1, botId: bot.id, threadId: bot.threadId, goal: "Finish the brief", nextAction: "Check citations",
  plan: [], completed: [], evidence: [], artifacts: [], blockers: [],
  flushReason: "stop", updatedAt: 1, updatedBy: "harness", turnsAtWrite: 0,
};
const listed = (saved: Partial<TaskResumePacket> = {}) => Response.json({
  bots: [{ ...bot, tasks: [{ threadId: bot.threadId, title: "", createdAt: 1, taskState: { ...packet, ...saved } }] }], groups: [], computerControl: {},
});
const later = () => {
  let send!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => { send = resolve; });
  return { get: () => answer, send: (response: Response) => act(async () => send(response)) };
};
const refusal = () => Response.json({ error: "this task has no interrupted work to continue" }, { status: 409 });
const accepted = (pending: boolean) => Response.json({ ok: true, pending }, { status: 202 });
let unmount: (() => Promise<void>) | null = null;

// a finger pulled straight down, lifting where it stopped
const pull = (target: Element, dy: number, ms = 200) => act(async () => {
  for (const [type, y, at] of [["touchstart", 100, 0], ["touchmove", 100 + dy, ms / 2], ["touchend", 100 + dy, ms]] as const) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] },
      changedTouches: { value: [{ clientX: 100, clientY: y }] },
      timeStamp: { value: at },
    });
    target.dispatchEvent(event);
  }
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  applyLocale("en");
});

async function frame(value: Record<string, unknown>) {
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify(value), lastEventId: "" });
  });
}

async function mount(
  post: () => Promise<Response> = async () => Response.json({ ok: true, pending: true }, { status: 202 }),
  list: () => Promise<Response> = async () => listed(),
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string) => {
    if (String(url).endsWith("/resume")) return post();
    if (String(url) === "/api/bots?messages=200") return list();
    if (String(url) === "/api/instances") return Response.json({ instances: [] });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    const { state } = useStore();
    return createElement(TaskRecoveryCard, { bot: state.bots[0] ?? bot, packet: state.bots[0]?.tasks?.[0]?.taskState ?? packet, turns: 0 });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await frame({ kind: "hello", resumed: false, cursor: "c1" });
  return {
    host,
    click: () => act(async () => host.querySelector("button")!.click()),
    strip: () => host.querySelector('[role="status"]') && { resuming: host.querySelector("button")!.disabled, error: host.querySelector(".text-danger")?.textContent },
    resumeCalls: () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/resume")).length,
  };
}

describe("held task resume card", () => {
  it("closes with its x on a phone and records the dismiss", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    const f = await mount();
    await act(async () => f.host.querySelector<HTMLButtonElement>('[aria-label="Dismiss saved task reminder"]')!.click());
    const posts = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(`/tasks/${bot.threadId}/recovery`));
    await vi.waitFor(() => expect(posts().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ updatedAt: 1, flushReason: "stop" }]));
    await vi.waitFor(() => expect(f.host.querySelector("[data-dock-card]")!.hasAttribute("data-closing")).toBe(true));
    await vi.waitFor(() => expect(f.host.querySelector('[role="status"]')).toBeNull());
  });

  it("stays put on a swipe down on a phone", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    const f = await mount();
    await pull(f.host.querySelector('[role="status"]')!, 200);
    expect(f.host.querySelector("[data-dock-card]")!.hasAttribute("data-sheet-moving")).toBe(false);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(`/tasks/${bot.threadId}/recovery`))).toEqual([]);
    expect(f.host.querySelector<HTMLElement>("[data-dock-card]")!.style.translate).toBe("");
    expect(f.host.querySelector('[role="status"]')).not.toBeNull();
  });

  it.each(["en", "ko"] as const)("keeps %s pending copy until the resumed turn starts", async (locale) => {
    applyLocale(locale);
    const f = await mount();
    await f.click();
    expect(f.host.textContent).toContain(locale === "en" ? "Resuming" : "재개 중");
    expect(f.host.querySelector("button")!.disabled).toBe(true);
    expect(f.host.querySelector(".text-danger")).toBeNull();
    await f.click();
    expect(f.resumeCalls()).toBe(1);
    await frame({ kind: "bot", bot: { ...bot, busy: true, activity: "working" } });
    expect(f.host.querySelector('[role="status"]')).toBeNull();
  });

  it("shows a deferred real failure beside Resume and permits retry", async () => {
    const post = vi.fn(async () => Response.json({ ok: true, pending: true }, { status: 202 }));
    const f = await mount(post);
    await f.click();
    expect(f.host.querySelector("button")!.disabled).toBe(true);
    await frame({ kind: "task.resume", botId: bot.id, threadId: bot.threadId, error: "model unavailable" });
    expect(f.host.querySelector(".text-danger")!.textContent).toBe("model unavailable");
    expect(f.host.querySelector("button")!.disabled).toBe(false);
    post.mockImplementation(async () => Response.json({ error: "task no longer exists" }, { status: 404 }));
    await f.click();
    expect(f.host.querySelector(".text-danger")!.textContent).toBe("Wink couldn't finish that. Try again.");
    expect(f.host.querySelector("button")!.disabled).toBe(false);
  });

  it("frees a held state when a snapshot replaces the event stream", async () => {
    const f = await mount();
    await f.click();
    expect(f.host.querySelector("button")!.disabled).toBe(true);
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(f.host.querySelector("button")!.disabled).toBe(false);
    expect(f.host.querySelector(".text-danger")).toBeNull();
  });

  it("keeps Resuming through a rebuilt event stream until the server answers, then says why not", async () => {
    let answer!: (response: Response) => void;
    const f = await mount(() => new Promise((resolve) => { answer = resolve; }));
    await f.click();
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(f.host.textContent).toContain("Resuming");
    expect(f.host.querySelector("button")!.disabled).toBe(true);
    await act(async () => answer(Response.json({ error: "this task has no interrupted work to continue" }, { status: 409 })));
    expect(f.host.querySelector(".text-danger")!.textContent).toBe("Wink couldn't finish that. Try again.");
    expect(f.host.querySelector("button")!.disabled).toBe(false);
  });

  it.each([["waits", () => accepted(true)], ["yes", () => accepted(false)], ["no", refusal]])("ends at a newer Stop in the reloaded list, where a late answer counts for nothing: %s", async (_answer, answer) => {
    const post = later();
    const list = vi.fn(async () => listed());
    const f = await mount(post.get, list);
    await f.click();
    list.mockImplementation(async () => listed({ updatedAt: 2 }));
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(f.strip()).toEqual({ resuming: false });
    await post.send(answer());
    expect(f.strip()).toEqual({ resuming: false });
  });

  it("waits only for an event of the stream it was clicked on", async () => {
    const post = later();
    const f = await mount(post.get);
    await f.click();
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(f.strip()).toEqual({ resuming: true });
    await post.send(accepted(true));
    expect(f.strip()).toEqual({ resuming: false });
  });

  it("waits for no list: a yes closes the strip until the list says how it is, a no says why", async () => {
    let post = later();
    let reload = later();
    const list = vi.fn(async () => listed());
    const f = await mount(() => post.get(), list);
    await f.click();
    list.mockImplementation(() => reload.get());
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    await post.send(accepted(false));
    expect(f.strip()).toBeNull();
    await reload.send(listed());
    expect(f.strip()).toEqual({ resuming: false });

    [post, reload] = [later(), later()];
    await f.click();
    await frame({ kind: "hello", resumed: false, cursor: "c3" });
    await post.send(refusal());
    expect(f.strip()).toEqual({ resuming: false, error: "Wink couldn't finish that. Try again." });
  });

  it("lets go of a waiting click when its stream is gone, and hears the end of the next one, both while the list hangs", async () => {
    const list = vi.fn(async () => listed());
    const f = await mount(undefined, list);
    await f.click();
    list.mockImplementation(later().get);
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(f.strip()).toEqual({ resuming: false });
    await f.click();
    expect(f.strip()).toEqual({ resuming: true });
    await frame({ kind: "task.resume", botId: bot.id, threadId: bot.threadId, error: "model unavailable" });
    expect(f.strip()).toEqual({ resuming: false, error: "model unavailable" });
  });

  it("clears a held state on Stop and ignores a late pending receipt after failure", async () => {
    let receipt!: (response: Response) => void;
    const post = vi.fn(async () => Response.json({ ok: true, pending: true }, { status: 202 }));
    const f = await mount(post);
    await f.click();
    expect(f.host.querySelector("button")!.disabled).toBe(true);
    await frame({ kind: "task.resume", botId: bot.id, threadId: bot.threadId, error: null });
    expect(f.host.querySelector("button")!.disabled).toBe(false);
    post.mockImplementation(() => new Promise((resolve) => { receipt = resolve; }));
    await f.click();
    await frame({ kind: "task.resume", botId: bot.id, threadId: bot.threadId, error: "model unavailable" });
    await act(async () => receipt(Response.json({ ok: true, pending: true }, { status: 202 })));
    expect(f.host.querySelector("button")!.disabled).toBe(false);
    expect(f.host.querySelector(".text-danger")!.textContent).toBe("model unavailable");
  });
});
