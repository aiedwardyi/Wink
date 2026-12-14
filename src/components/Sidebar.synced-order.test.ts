// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { saveSidebarOrder } from "@/lib/sidebar-preferences";
import { StoreProvider, useStore } from "@/state/store";
import { Sidebar } from "./Sidebar";

class Events {
  static current: Events;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  close = vi.fn();
  constructor() { Events.current = this; }
  send(frame: { kind: string; resumed?: boolean; cursor?: string; bot?: { rank: string } }) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }); }
}

const bots = ["a", "b", "c"].map((id) => ({ id, name: id, threadId: "t-" + id, messages: [] }));
const ranked = bots.map((bot, i) => ({ ...bot, rank: ["A", "M", "Z"][i]!, section: "" }));
function delayed() {
  let release!: () => void;
  const wait = new Promise<void>((done) => { release = done; });
  return { wait, release };
}

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(options: {
  offline?: boolean; first?: Promise<void>; seed?: Promise<void>; joined?: Promise<void>; legacy?: boolean;
  rows?: typeof bots; patch?: Promise<void>; rooms?: string[]; groups?: typeof bots;
  onPatch?: (body: Record<string, string>) => Response | Promise<Response>;
} = {}) {
  const writes: Array<{ path: string; body: Record<string, string> }> = [];
  const list = options.rows ?? bots;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/bots?") || path === "/api/bots") {
      await options.first;
      return Response.json({ bots: list, groups: options.groups ?? [], ...(!options.legacy && { sidebarRank: 1, sidebarHostId: "host", sectionRanks: {} }) });
    }
    if (path === "/api/joined/rooms" && options.joined) {
      await options.joined;
      return Response.json({ rooms: (options.rooms ?? ["room"]).map((roomId) => ({
        roomId, status: "joined", link: "live", state: { roomName: "Joined" },
      })) });
    }
    if (path === "/api/sidebar/seed" || init?.method === "PATCH") {
      const body = JSON.parse(String(init?.body));
      writes.push({ path, body });
      if (path === "/api/sidebar/seed") {
        await options.seed;
        return Response.json({ ok: true });
      }
      await options.patch;
      if (options.onPatch) return options.onPatch(body);
      if (options.offline) throw new TypeError("offline");
      return Response.json({ bot: { ...list.find((bot) => path.endsWith("/" + bot.id)), ...body } });
    }
    if (path === "/api/config" || path === "/api/routines") return Response.json({});
    return Response.json({}, { status: 404 });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Sidebar, { open: false, onClose: () => {} });
  }
  dispose = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await act(async () => {
    Events.current.onopen?.();
    Events.current.send({ kind: "hello", resumed: false, cursor: "c0" });
  });
  const rows = () => [...host.querySelectorAll("[data-sidebar-row]")].map((row) => row.getAttribute("data-sidebar-row-id"));
  await vi.waitFor(() => expect(rows().length).toBeGreaterThanOrEqual(list.length));
  return {
    rows, writes,
    store: () => store,
    flush: (id: string, during?: () => void) => act(async () => {
      const done = store.flushBotPatches(id);
      during?.();
      await done;
    }),
    async drag(from: string, to: string) {
      for (const [id, type] of [[from, "dragstart"], [to, "dragover"], [to, "drop"], [from, "dragend"]] as const) {
        const row = host.querySelector('[data-sidebar-row-id="' + id + '"]')!;
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: { getData: () => "", setData: () => {} } });
        await act(async () => { row.dispatchEvent(event); });
      }
    },
  };
}

it("shows the same bot order on a second device after a drag syncs", async () => {
  const first = await mount({ rows: ranked });
  await first.drag("c", "a");
  await first.flush("c");
  const order = first.rows();
  expect(order).toEqual(["c", "a", "b"]);
  const patch = first.writes.find(({ path }) => path === "/api/bots/c")?.body;
  await dispose!();
  localStorage.clear();

  saveSidebarOrder({ sectionOrder: [], itemOrder: { unassigned: ["bot:b", "bot:c", "bot:a"] } });
  const second = await mount({ rows: ranked });
  await act(async () => Events.current.send({ kind: "bot", bot: { ...ranked[2]!, ...patch } }));
  expect(second.rows()).toEqual(order);
  expect(second.writes).toEqual([]);
});
