// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { stringify } from "vitest/internal/browser";

import App from "@/App";
import { applyLocale } from "@/lib/i18n";
import type { Bot, Group, InstanceInfo } from "@/state/store";

const engine: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "model", options: [{ id: "model", label: "Model" }] },
};
const bot = (id: string): Bot => ({
  id, threadId: "thread-" + id, name: id, title: "", description: "", notifications: false, color: "blue", messages: [],
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: engine.instanceId, model: "model" },
});
const group: Group = {
  id: "garden", threadId: "thread-garden", name: "Garden", memberIds: ["Blue"], defaultResponder: { kind: "everyone" },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const url = "https://garden.example.test/guest#garden";
const guest = { id: "visitor-finch", name: "Finch", joinedAt: 2, lastAt: 2, here: true };

class Stream {
  static all = new Set<Stream>();
  static cursor = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.all.add(this); }
  close() { Stream.all.delete(this); }
  static send(data: object) {
    const event = { data: JSON.stringify(data), lastEventId: "visit:" + ++Stream.cursor };
    for (const stream of Stream.all) stream.onmessage?.(event);
  }
}

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  check();
}, { timeout: 5000 });
const click = async (selector: string) => {
  await until(() => expect(Boolean(find(selector)), selector).toBe(true));
  await act(async () => find(selector)!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
};
const visit = async (id: string) => {
  await click(`[data-sidebar-row-id="${id}"] [data-list-press]`);
  await until(() => expect(sessionStorage.getItem("omb-window-chat")).toBe(id));
};
const members = async () => {
  if (!find(".show-pane")) await click("[data-show-pane-button]");
  await click("[data-pane-people] [role=tab]");
  await until(() => expect(Boolean(find("[data-guest-link-row]"))).toBe(true));
  if (find("[data-guest-link-row]")!.getAttribute("aria-expanded") !== "true") await click("[data-guest-link-row]");
};
const together = () => [...document.querySelectorAll("[data-guest]")].some((row) => row.textContent?.includes(guest.name));

let root: Root;
let host: HTMLElement;
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps my friend in Members and the copied link working when I visit another chat", async ({ onTestFailed }) => {
  const pages: string[] = [];
  const limit = Number(process.env.DEBUG_PRINT_LIMIT) || 2_000_000;
  const page = (title: string) => pages.push(title + "\n" + stringify(document.body, Infinity, { maxLength: limit, indent: 4 }));
  onTestFailed(() => console.log(pages.join("\n\n")));
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("omb-onboarding-done", "true");
  sessionStorage.setItem("omb-window-chat", "Blue");
  applyLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1440);
  const media = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const result = media(query);
    if (query === "(prefers-reduced-motion: reduce)") Object.defineProperty(result, "matches", { value: true });
    return result;
  });
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const copies: string[] = [];
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => { copies.push(text); });

  let finish!: () => void;
  const registration = new Promise<void>((resolve) => { finish = resolve; });
  const shared = { ...group, hosted: { roomId: "patio" } };
  let open = false;
  const guests: typeof guest[] = [];
  const publish = () => Stream.send({ kind: "group", group: { id: group.id, visitors: open ? { since: 1, here: guests.length } : null } });
  const invite = () => open ? { on: true, open, url, madeAt: 1, guests } : { on: false, open, guests: [] };
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [bot("Blue"), bot("Gold")], groups: [], computerControl: {} });
    if (path.split("?")[0] === "/api/instances") return Response.json({ instances: [engine] });
    if (path.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (path.startsWith("/api/config")) return Response.json({ features: {}, profile: { name: "Me" }, instances: {} });
    if (path.startsWith("/api/phone-relay")) return Response.json({ available: true, configured: true, enabled: true, state: "connected", host: "garden.example.test", base: "example.test" });
    if (path === "/api/groups" && method === "POST") return Response.json({ group });
    if (path === "/api/groups/garden/share") return Response.json({ group: shared, code: "garden" });
    if (path === "/api/rooms/patio/guest-link") {
      if (method === "POST") {
        open = true;
        publish();
        await registration;
        return Response.json({ ...invite(), shortUrl: "https://go.example.test/garden" });
      }
      if (method === "DELETE") {
        open = false;
        guests.length = 0;
        publish();
      }
      return Response.json(invite());
    }
    return Response.json({ ok: true, items: [], rooms: [], people: [], files: [], phones: [] });
  });

  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    for (const stream of Stream.all) stream.onopen?.();
    Stream.send({ kind: "hello", resumed: false, cursor: "visit:1" });
    Stream.send({ kind: "instances", instances: [engine] });
  });
  await act(async () => { await vi.dynamicImportSettled(); });
  await until(() => expect(Boolean(find('[data-start-line="friend"]'))).toBe(true));
  page("Start");
  await click('[data-start-line="friend"]');
  await until(() => expect(open).toBe(true));
  page("Group created");
  await visit(group.id);
  page("Group chat");
  await members();
  page("Members");
  await click("[data-guest-link] [data-team-room-code] button");
  expect(copies).toEqual([url]);
  page("Link copied in Members");
  await act(async () => {
    guests.push(guest);
    publish();
  });
  await until(() => expect(together()).toBe(true));
  page("Together");
  await visit("Gold");
  page("Other chat");
  await act(async () => { finish(); });
  page("Invite ready");
  await visit(group.id);
  page("Back in the group");
  await members();
  const ready = () => Boolean(find("[data-guest-create], [data-guest]"));
  await until(() => expect(ready()).toBe(true));
  page("Back in Members");
  const friend = together() && guests.includes(guest);
  const link = open && copies[0] === url;
  expect({ friend, link }).toEqual({ friend: true, link: true });
});
