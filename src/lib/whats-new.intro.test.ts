// @vitest-environment happy-dom
import { statSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "@/App";
import { applyLocale } from "@/lib/i18n";
import { START_LINES, startFlow } from "@/lib/start-flow";
import type { Bot, InstanceInfo } from "@/state/store";
import { clipFacts } from "./testing/whats-new-clips";
import { WHATS_NEW } from "./whats-new";

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "model", options: [{ id: "model", label: "Model" }] },
};
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "model" },
  messages: [
    { id: "m1", role: "user", kind: "text", text: "Plan a picnic.", at: 1 },
    { id: "m2", role: "bot", kind: "text", text: "Saturday at noon.", at: 2 },
  ],
};

class Stream {
  static all = new Set<Stream>();
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.all.add(this); }
  close() { Stream.all.delete(this); }
}
class Seen {
  constructor(private tell: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() { queueMicrotask(() => act(() => this.tell([{ isIntersecting: true }]))); }
  unobserve() {}
  disconnect() {}
}

let posts: string[];
let host: HTMLElement;
let root: Root;
let frames = 0;
const frame = (data: object) => act(async () => {
  for (const stream of Stream.all) stream.onmessage?.({ data: JSON.stringify(data), lastEventId: `s:${++frames}` });
});
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  check();
}, { timeout: 8000 });
const notes = () => document.querySelector<HTMLElement>(".whats-new");
const intro = () => document.querySelector<HTMLElement>('[role="log"] > [data-start-row] > [data-start-card]');
const click = (target: Element | null | undefined) => act(async () => (target as HTMLElement).click());
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
const showMe = async () => {
  await until(() => expect(notes()?.textContent ?? "").toContain("1.0.370"));
  await click(notes()!.querySelector(".whats-new-show"));
  await until(() => expect(intro()).not.toBeNull());
};

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("omb-onboarding-done", "true");
  applyLocale("en");
  posts = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn() });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", Seen);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET") posts.push(path);
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (path.split("?")[0] === "/api/instances") return Response.json({ instances: [claude] });
    if (path === "/api/whats-new") return Response.json({ release: "1.0.370", seen: "1.0.369" });
    if (path.startsWith("/api/catching-up")) return Response.json({ catchingUp: false });
    // This person closed the start page long ago.
    if (path.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "closed" });
    if (path.startsWith("/api/phone-relay")) return Response.json({ available: false, configured: false, enabled: false });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => { for (const stream of Stream.all) stream.onopen?.(); });
  await frame({ kind: "hello", resumed: false });
  await frame({ kind: "instances", instances: [claude] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("plays one film from a pressed line to the phone on the 1.0.370 card, whole in both looks", () => {
  const [tile, ...more] = WHATS_NEW["1.0.370"]?.tiles ?? [];
  expect(more).toEqual([]);
  expect(tile).toMatchObject({ show: "intro", wide: true });
  expect(tile.lightClip).toBeUndefined();
  const file = join(".", tile.clip);
  const { width, durations } = clipFacts(file)!;
  expect(width).toBe(1056);
  expect(Math.max(...durations)).toBeLessThan(1000 / 59);
  expect(durations.length).toBeGreaterThanOrEqual(20 * 60);
  expect(durations.length).toBeLessThanOrEqual(22 * 60);
  expect(statSync(file).size).toBeLessThan(2.1 * 1000 * 1000);
});

it("opens the intro for somebody who closed it, and its X leaves all as it was", async () => {
  await until(() => expect(notes()).not.toBeNull());
  expect(intro()).toBeNull();
  const kept = JSON.stringify(localStorage);
  const before = posts.length;
  await showMe();
  expect([...intro()!.querySelectorAll("[data-start-line]")].map((line) => line.getAttribute("data-start-line"))).toEqual([...START_LINES]);
  expect(intro()!.hasAttribute("data-over")).toBe(false);
  await click(intro()!.querySelector(".start-x"));
  expect(intro()).toBeNull();
  expect(notes()).not.toBeNull();
  expect(posts.slice(before).filter((path) => !/\/(?:stats|prewarm)$/.test(path))).toEqual([]);
  expect(JSON.stringify(localStorage)).toBe(kept);
});

it("leaves the intro on Escape and keeps the card", async () => {
  await showMe();
  await escape();
  expect(intro()).toBeNull();
  expect(notes()).not.toBeNull();
  await showMe();
});

it("opens the six with their ticks where a line was started already", async () => {
  localStorage.setItem("omb-start-flow", JSON.stringify({ [nova.threadId]: { line: "model", done: ["model"] } }));
  await showMe();
  expect(intro()!.querySelectorAll(".start-did")).toHaveLength(1);
});

// Last: a closed card stays closed for the whole app session.
it("starts the pressed line in the chat they are in, and the card makes room for it", async () => {
  await showMe();
  await click(intro()!.querySelector('[data-start-line="model"]'));
  await until(() => expect(startFlow(nova.threadId)?.line).toBe("model"));
  expect(intro()).toBeNull();
  await until(() => expect(notes()).toBeNull());
  expect(posts).toContain("/api/whats-new/seen");
});
