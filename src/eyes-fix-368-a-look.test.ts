// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatView } from "@/components/ChatView";
import { CreateBotSheet } from "@/components/CreateBotSheet";
import { GroupView } from "@/components/GroupView";
import { Onboarding } from "@/components/Onboarding";
import { TeamRoomView } from "@/components/TeamRoomView";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { isTeamRoom } from "@/lib/team-rooms";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";
import { lateSignIn } from "../server/drivers/auth-status";
import { ProviderRegistry } from "../server/harness/registry";
import { createInstanceChecks } from "../server/instance-checks";
import { makeFakeDriver } from "../server/testing/fake-driver";

class Stream {
  static last: Stream;
  constructor() { Stream.last = this; }
  onopen = () => {};
  onmessage = (_event: { data: string; lastEventId: string }) => {};
  close() {}
}

let host: HTMLDivElement;
let root: Root;
const show = (view: ReactNode) => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, view))));
const tell = (frame: object) => Stream.last.onmessage({ data: JSON.stringify(frame), lastEventId: "" });
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const button = (words: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === words);
const box = () => host.querySelector<HTMLTextAreaElement>("[data-composer-dock] textarea")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.useFakeTimers();
  persistPreference("en");
  Object.assign(window, { ogb: { platform: "win32" } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  Reflect.deleteProperty(window, "ogb");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Connect an AI", () => {
  let registry: ProviderRegistry;
  afterEach(async () => registry.disposeAll());

  async function setup(other = false, timedOut = false) {
    let answer!: (yes: boolean) => void;
    let next: boolean | undefined;
    const pending = new Promise<boolean>((resolve) => { answer = resolve; });
    const status = lateSignIn<boolean | undefined>(undefined, (yes) => yes);
    const { driver } = makeFakeDriver({ kind: "codex" });
    const create = driver.create.bind(driver);
    driver.create = async (input) => ({
      ...await create(input),
      onSignInChanged: (listener) => status.onLate((authenticated) => listener({ authenticated })),
      snapshot: async () => {
        if (timedOut && next === undefined) return { state: "unavailable", reason: "Check timed out" };
        const authenticated = next ?? await status.wait(pending);
        return { state: "available", authenticated, signInPending: authenticated === undefined && status.pending() };
      },
    });
    registry = new ProviderRegistry([driver, makeFakeDriver({ kind: "claudeAgent" }).driver]);
    await registry.load({ codex: { driver: "codex", displayName: "Codex" },
      ...(other && { claude: { driver: "claudeAgent", displayName: "Claude" } }) });
    let ready!: () => void;
    const second = new Promise<void>((resolve) => { ready = resolve; });
    if (other) registry.get("claude")!.snapshot = async () => {
      await second;
      return { state: "available", authenticated: true };
    };
    const rows = (instances: Awaited<ReturnType<typeof registry.describeKnown>>) =>
      instances.map((row) => ({ ...row, install: { signInCommand: "test login", command: { win32: "test install" } } }));
    const checks = createInstanceChecks(registry, (instances) => tell({ kind: "instances", instances: rows(instances) }));
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.startsWith("/api/bots?")) return Response.json({ bots: [], groups: [] });
      if (!url.startsWith("/api/instances")) return new Promise(() => {});
      const instances = url.includes("?") ? await registry.describe({ refresh: true }) : await checks.describe();
      return Response.json({ instances: rows(instances) });
    });
    await show(createElement(Onboarding, { onDone: vi.fn() }));
    await act(async () => Stream.last.onopen());
    await act(async () => tell({ kind: "hello", resumed: false, cursor: "c1" }));
    setInterval(() => tell({ kind: "ping" }), 10_000);
    await act(async () => (button("Continue") ?? button("Connect an AI"))!.click());
    await act(async () => ready());
    return {
      answer: (yes: boolean) => act(async () => answer(yes)),
      again: async (signedIn = true) => {
        const ask = [...host.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")].find((item) =>
          /check again|try again|retry|recheck|refresh|rescan/i.test([item.textContent, item.title, item.ariaLabel].join(" ")));
        expect(!!ask, host.textContent ?? "").toBe(true);
        next = signedIn;
        await act(async () => ask!.click());
      },
    };
  }

  const canContinue = () => button("Continue")?.disabled === false;
  const row = () => host.querySelector('[data-engine-connect="codex"]')?.textContent ?? "";

  it.each([4, 12, 28])("shows the wait and accepts a signed-in answer at %i seconds", async (seconds) => {
    const check = await setup();
    await advance(seconds * 1000);
    expect.soft(row()).toMatch(/checking|waiting|taking|still/i);
    expect.soft(canContinue()).toBe(false);
    await check.answer(true);
    expect(canContinue(), host.textContent ?? "").toBe(true);
  });

  it("accepts a yes even after the check has given up", async () => {
    const check = await setup();
    await advance(120_000);
    expect(canContinue()).toBe(false);
    await check.answer(true);
    expect(canContinue(), row()).toBe(true);
  });

  it("offers another check when the AI never answers", async () => {
    const check = await setup();
    await advance(120_000);
    expect(canContinue()).toBe(false);
    await check.again();
    expect(canContinue()).toBe(true);
  });

  it.each(["timeout", "signed out"])("can ask again after %s", async (result) => {
    const check = await setup(false, result === "timeout");
    if (result !== "timeout") await check.answer(false);
    expect(canContinue()).toBe(false);
    await check.again();
    expect(canContinue()).toBe(true);
  });

  it("lets the other signed-in AI continue before the slow one answers", async () => {
    await setup(true);
    await advance(4000);
    expect(canContinue(), host.textContent ?? "").toBe(true);
  });
});

const bot = (id: string): Bot => ({
  id, threadId: "thread-" + id, name: id, title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "m" }, messages: [],
});

async function type(text: string, input = box()) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function open(view: ReactNode, bots: Bot[], extra?: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => extra?.(url, init) ??
    (url.startsWith("/api/bots?") ? Promise.resolve(Response.json({ bots, groups: [], computerControl: {} })) :
      url.includes("/about-you") ? Promise.resolve(Response.json({})) : new Promise(() => {})));
  await show(view);
  await act(async () => Stream.last.onopen());
  await act(async () => tell({ kind: "hello", resumed: false, cursor: "c1" }));
}

describe("the first line in a new chat", () => {
  function Chat({ first }: { first: boolean }) {
    const { state } = useStore();
    const added = state.bots.find((row) => row.id === "Mira");
    return added ? createElement(ChatView, { bot: added }) : createElement(CreateBotSheet, { required: first });
  }

  it.each(["hello", "안녕하세요"])("keeps %s typed when the chat appears before the create reply", async (words) => {
    const mira = bot("Mira");
    let finish!: (reply: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    await open(createElement(Chat, { first: true }), [], (url, init) => url === "/api/bots" && init?.method === "POST" ? pending : undefined);
    await act(async () => button("Start chatting")!.click());
    await type("Hi ", host.querySelector("textarea")!);
    await act(async () => tell({ kind: "bot", bot: mira }));
    await type(box().value + words);
    await act(async () => finish(Response.json({ bot: mira })));
    expect(box().value).toBe("Hi " + words);
  });

  it.each([true, false])("carries typing across creation into the visible box, first bot %s", async (first) => {
    const mira = bot("Mira");
    let finish!: (reply: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    await open(createElement(Chat, { first }), first ? [] : [bot("Atlas")],
      (url, init) => url === "/api/bots" && init?.method === "POST" ? pending : undefined);
    await act(async () => button("Start chatting")!.click());
    await type("hi 안", host.querySelector("textarea")!);
    await act(async () => finish(Response.json({ bot: mira })));
    await type(box().value + "녕");
    expect(box().value).toBe("hi 안녕");
  });
});

describe("unsent group messages", () => {
  function Room({ id, count, friend }: { id: string; count: number; friend?: boolean }) {
    const group: Group = {
      id, threadId: "thread-" + id, name: id, messages: [], memberIds: ["Atlas", "Mira"].slice(0, count),
      defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1,
      hosted: { roomId: "room-" + id }, room: { name: id, joins: [], people: friend ? [{ id: "p1", name: "Jin" }] : [] },
    };
    return isTeamRoom(group) ? createElement(TeamRoomView, { key: id, group }) : createElement(GroupView, { key: id, group });
  }
  const room = (count: number, friend = false, id = "Design") => createElement(Room, { id, count, friend });

  it.each([
    ["first bot joins", 0, 1], ["second bot joins", 1, 2], ["one bot leaves", 2, 1], ["last bot leaves", 1, 0],
  ] as const)("%s", async (_, before, after) => {
    await open(room(before), [bot("Atlas"), bot("Mira")]);
    await type("half a line 반");
    await show(room(after));
    expect(box().value).toBe("half a line 반");
  });

  it.each([0, 1])("keeps both chats separate when a teammate joins and leaves with %i bots", async (count) => {
    await open(room(count, false, "Other"), [bot("Atlas")]);
    await type("other line");
    await show(room(count));
    await type("this line");
    await show(room(count, true));
    expect(box().value).toBe("this line");
    await show(room(count));
    expect(box().value).toBe("this line");
    await show(room(count, false, "Other"));
    expect(box().value).toBe("other line");
  });
});
