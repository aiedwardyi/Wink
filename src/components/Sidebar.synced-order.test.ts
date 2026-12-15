// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { forgetJoinedRoom } from "@/lib/joined-rooms";
import { loadJoinedRoomLayout } from "@/lib/sidebar-order";
import { readSnapshotCache, SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { saveSidebarOrder } from "@/lib/sidebar-preferences";
import type { JoinedView } from "@/lib/team-rooms";
import { StoreProvider, useStore } from "@/state/store";
import { Sidebar } from "./Sidebar";

class Events {
  static current: Events;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  close = vi.fn();
  constructor() { Events.current = this; }
  send(frame: { kind: string; [field: string]: unknown }) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }); }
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
  sectionRanks?: Record<string, string>; offline?: boolean; first?: Promise<void>; seed?: Promise<void>; joined?: Promise<void>; legacy?: boolean;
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
      return Response.json({ bots: list, groups: options.groups ?? [], ...(!options.legacy && { sidebarRank: 1, sidebarHostId: "host", sectionRanks: options.sectionRanks ?? {} }) });
    }
    if (path === "/api/joined/rooms" && options.joined) {
      await options.joined;
      return Response.json({ rooms: (options.rooms ?? ["room"]).map((roomId): JoinedView => ({
        roomId, status: "joined", link: "live", me: { id: "me", name: "Me" }, state: { roomName: "Joined", host: "Host", people: [] },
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
  const second = await mount({ rows: ranked, sectionRanks: first.writes.find(({ path }) => path === "/api/sidebar/seed")?.body });
  await act(async () => Events.current.send({ kind: "bot", bot: { ...ranked[2]!, ...patch } }));
  expect(second.rows()).toEqual(order);
  expect(second.writes).toEqual([]);
});

it("keeps a late joined room in its saved gap during a drag and a slow seed", async () => {
  const joined = delayed(), seed = delayed();
  saveSidebarOrder({ sectionOrder: [], itemOrder: { unassigned: ["bot:a", "group:joined:room", "bot:b", "bot:c"] } });
  const page = await mount({ joined: joined.wait, seed: seed.wait });
  try {
    await page.drag("c", "a");
    await page.flush("c");
    expect(page.writes.map((write) => write.path)).toEqual(["/api/sidebar/seed", "/api/bots/c"]);
    expect(page.writes[1]!.body.rank! < page.writes[0]!.body["bot:a"]!).toBe(true);
    await act(async () => joined.release());
    await vi.waitFor(() => expect(page.rows()).toEqual(["c", "a", "joined:room", "b"]));
    await act(async () => seed.release());
    expect(page.rows()).toEqual(["c", "a", "joined:room", "b"]);
  } finally {
    joined.release();
    seed.release();
    forgetJoinedRoom("room");
  }
});

it.each(["bot", "group"])("retires a failed %s drag when the section picker moves the row", async (kind) => {
  const row = { ...ranked[0]!, rank: "M", memberIds: ["b"] };
  const others = ranked.slice(1).map((bot) => ({ ...bot, section: bot.id === "b" ? "Work" : "Next" }));
  const data = kind === "bot" ? { rows: [row, ...others] } : { rows: others, groups: [row] };
  const edits: Record<string, string>[] = [];
  const page = await mount({ ...data, onPatch(body) {
    edits.push(body);
    if (edits.length === 1) return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({ [kind]: Object.assign(row, body) });
  } });
  await page.drag("a", "b");
  await page.flush("a");
  await act(async () => page.store().dispatch(kind === "bot"
    ? { type: "updateBot", botId: "a", patch: { section: "Next" } }
    : { type: "patchGroup", groupId: "a", patch: { section: "Next" } }));
  await page.flush("a");
  expect(edits).toEqual([{ section: "Work", rank: expect.any(String) }, { section: "Next" }]);
  const state = page.store().state;
  const shown = [...state.bots, ...state.groups].find((item) => item.id === "a");
  await dispose!();
  const again = await mount(data);
  await again.flush("a");
  expect(again.writes.filter(({ path }) => path.endsWith("/a"))).toEqual([]);
  expect(shown?.section).toBe("Next");
});

for (const kind of ["bot", "group"]) {
  it.each([
    ["peer returned at a later rank", "V000002j"],
    ["peer returned at the dropped rank", "F"],
    ["drop never committed", undefined],
  ] as const)(`recovers only an unsaved ${kind} move (%s)`, async (_, returnRank) => {
    const row = { ...ranked[0]!, rank: "V000000S", memberIds: ["b"] };
    const target = { ...ranked[1]!, rank: row.rank, section: "Work" };
    const snapshot = () => kind === "bot" ? { rows: [{ ...row }, target] } : { rows: [target], groups: [{ ...row }] };
    const page = await mount({ ...snapshot(), onPatch(body) {
      if (returnRank) Object.assign(row, body);
      return Response.json({ error: "lost reply" }, { status: 502 });
    } });
    await page.drag("a", "b");
    await page.flush("a");
    expect(page.writes.at(-1)?.body).toEqual({ section: "Work", rank: "F" });
    await dispose!();

    if (returnRank) Object.assign(row, { section: "", rank: returnRank });
    const again = await mount({ ...snapshot(), onPatch: (body) => Response.json({ [kind]: Object.assign(row, body) }) });
    await again.flush("a");
    expect(again.writes.filter(({ path }) => path.endsWith("/a"))).toHaveLength(returnRank ? 0 : 1);
    expect(row).toMatchObject({ section: returnRank ? "" : "Work", rank: returnRank ?? "F" });
    const state = again.store().state;
    const shown = [...state.bots, ...state.groups].find((item) => item.id === "a");
    expect([shown?.section ?? "", shown?.rank]).toEqual([row.section, row.rank]);
  });
}

it("replays a cross-section drag that reused the source rank before debounce", async () => {
  const rows = [
    { ...ranked[0]!, rank: "M" },
    { ...ranked[1]!, rank: "A", section: "Work" },
    { ...ranked[2]!, rank: "Z", section: "Next" },
  ];
  const page = await mount({ rows });
  await page.drag("a", "b");
  await page.drag("a", "c");
  expect(page.writes.every(({ path }) => path === "/api/sidebar/seed")).toBe(true);
  await dispose!();
  const again = await mount({ rows });
  await again.flush("a");
  expect(again.writes).toContainEqual({ path: "/api/bots/a", body: { rank: "M", section: "Next" } });
});

it.each(["Work", ""])("discards a queued room destination before a final section edit to %j", async (section) => {
  const group = { ...ranked[0]!, rank: "V000000S", memberIds: ["b"] };
  const rows = [{ ...ranked[1]!, section: "Work", rank: group.rank }, { ...ranked[2]!, section: "Next", rank: "A" }];
  const held = delayed();
  const page = await mount({ rows, groups: [group], async onPatch(body) {
    const reply = Response.json({ group: Object.assign(group, body) });
    if (body.rank === "F") await held.wait;
    return reply;
  } });
  await page.drag("a", "b");
  await page.drag("a", "c");
  expect(page.store().state.groups[0]?.section).toBe("Next");
  if (section) await page.drag("a", "b");
  else await act(async () => page.store().dispatch({ type: "patchGroup", groupId: "a", patch: { section } }));
  expect(group.section).toBe(section);
  await act(async () => held.release());
  expect(group.section).toBe(section);
  expect(page.store().state.groups[0]?.section ?? "").toBe(section);
  await dispose!();
  const again = await mount({ rows, groups: [group] });
  expect(again.store().state.groups[0]?.section ?? "").toBe(section);
});

it.each([false, true])("respects a remote section change after a failed drag (live event %s)", async (live) => {
  const rows = ranked.map((bot) => ({ ...bot, section: bot.id === "a" ? "Work" : "" }));
  const page = await mount({ rows, offline: true });
  await page.drag("c", "a");
  await page.flush("c");
  const moved = { ...rows[2]!, section: "Next" };
  if (live) {
    await act(async () => Events.current.send({ kind: "bot", bot: moved }));
    expect(page.store().state.bots.find((bot) => bot.id === "c")).toMatchObject(moved);
  }
  await dispose!();
  const again = await mount({ rows: [...rows.slice(0, 2), moved] });
  await again.flush("c");
  expect(again.writes.filter(({ path }) => path.endsWith("/c"))).toEqual([]);
});

it.each([false, true])("keeps the final drop on close before the first PATCH (dependent drags %s)", async (dependent) => {
  const page = await mount({ rows: ranked });
  if (dependent) await page.drag("b", "a");
  await page.drag("c", "a");
  if (dependent) await page.drag("b", "c");
  const order = dependent ? ["c", "b", "a"] : ["c", "a", "b"];
  expect(page.rows()).toEqual(order);
  expect(page.writes.every(({ path }) => path === "/api/sidebar/seed")).toBe(true);
  await dispose!();
  const first = delayed();
  const again = await mount({ rows: ranked, first: first.wait });
  expect(again.rows()).toEqual(order);
  await act(async () => first.release());
  await again.flush("b");
  await again.flush("c");
  expect(again.rows()).toEqual(order);
  expect(again.writes.map(({ body }) => Object.keys(body))).toEqual(dependent ? [["rank"], ["rank"]] : [["rank"]]);
});

it("keeps a section picker edit free of a superseded debounced rank", async () => {
  const rows = ranked.map((bot) => ({ ...bot, section: bot.id === "a" ? "Work" : "" }));
  const page = await mount({ rows });
  await page.drag("c", "a");
  await act(async () => page.store().dispatch({ type: "updateBot", botId: "c", patch: { section: "Next" } }));
  await page.flush("c");
  expect(page.writes.at(-1)).toEqual({ path: "/api/bots/c", body: { section: "Next" } });
});

it.each(["", "Work"])("keeps a newer section and rank after a late drag reply (destination %j)", async (section) => {
  const patch = delayed();
  const rows = ranked.map((bot) => ({ ...bot, section: bot.id === "a" ? section : "" }));
  const page = await mount({ rows, patch: patch.wait });
  await page.drag("c", "a");
  const newer = { ...ranked[2]!, section: "Next", rank: "F" };
  await page.flush("c", () => {
    Events.current.send({ kind: "bot", bot: newer });
    patch.release();
  });
  expect(page.store().state.bots.find((bot) => bot.id === "c")).toMatchObject(newer);
});

it("does not publish an ordinary room move twice after a lost response", async () => {
  const group = { ...ranked[0]!, rank: "M", memberIds: ["b"] };
  const data = { rows: ranked.slice(1).map((bot) => ({ ...bot, section: "Work" })), groups: [group] };
  const page = await mount({ ...data, onPatch(body) {
    Object.assign(group, body);
    return Response.json({ error: "lost response" }, { status: 502 });
  } });
  await page.drag("a", "b");
  expect(group.section).toBe("Work");
  expect(group.rank < "M").toBe(true);
  await dispose!();
  const again = await mount(data);
  expect(again.rows()).toEqual(["a", "b", "c"]);
  expect(again.writes.filter(({ path }) => path === "/api/groups/a")).toEqual([]);
  expect(Object.keys(localStorage).some((key) => key.startsWith("sidebar.unsent."))).toBe(false);
});

it("coalesces a reversal to the original key without exposing a pending save to another tab", async () => {
  const page = await mount();
  await page.drag("c", "a");
  await page.drag("c", "b");
  expect(page.rows()).toEqual(["a", "b", "c"]);
  expect(Object.keys(localStorage).some((key) => key.startsWith("sidebar.unsent."))).toBe(false);
  await page.flush("c");
  expect(page.writes.slice(1)).toEqual([{ path: "/api/bots/c", body: { rank: page.writes[0]!.body["bot:c"] } }]);
});

it("keeps dependent drags across the opening snapshot", async () => {
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots, groups: [], selectedId: "a" }));
  const first = delayed();
  const page = await mount({ first: first.wait });
  await page.drag("b", "a");
  await page.drag("c", "a");
  await page.drag("b", "c");
  expect(page.rows()).toEqual(["c", "b", "a"]);
  await act(async () => first.release());
  await page.flush("b");
  await page.flush("c");
  expect(page.rows()).toEqual(["c", "b", "a"]);
});

it("replays a ranked offline drag saved by a version without fromRank", async () => {
  const page = await mount({ rows: ranked, offline: true });
  await page.drag("c", "a");
  await page.flush("c");
  const move = page.writes.find((write) => write.path === "/api/bots/c")!;
  expect(move).toBeDefined();
  await dispose!();
  const key = Object.keys(localStorage).find((key) => key.startsWith("sidebar.unsent."))!;
  const old = JSON.parse(localStorage.getItem(key)!);
  expect(old.fromRank).toBe("Z");
  delete old.fromRank;
  localStorage.setItem(key, JSON.stringify(old));
  const again = await mount({ rows: ranked });
  await again.flush("c");
  expect(again.writes).toContainEqual(move);
});

it("recovers a failed cross-section PATCH on reopen, retaining the exact gap", async () => {
  const rows = bots.map((bot) => ({ ...bot, section: bot.id === "a" ? "" : "Work" }));
  const page = await mount({ offline: true, rows });
  await page.drag("a", "b");
  await page.flush("a");
  const move = page.writes.find((write) => write.path === "/api/bots/a")!;
  expect(move.body).toEqual({ section: "Work", rank: expect.any(String) });
  expect(readSnapshotCache()?.bots[0]).toMatchObject(move.body);
  await dispose!();
  const again = await mount({ rows });
  await again.flush("a");
  expect(again.writes).toContainEqual(move);
  expect(again.rows()).toEqual(["a", "b", "c"]);
  expect(Object.keys(localStorage).some((key) => key.startsWith("sidebar.unsent."))).toBe(false);
});

it("keeps independent joined-room moves local when the other device was offline", async () => {
  const rows = bots.map((bot) => ({ ...bot, section: "Work" }));
  const rooms = ["one", "two"];
  const layouts = [];
  try {
    for (const room of rooms) {
      localStorage.clear();
      const device = await mount({ joined: Promise.resolve(), rooms, rows, offline: room === "two" });
      await vi.waitFor(() => expect(device.rows()).toContain("joined:" + room));
      await device.drag("joined:" + room, "a");
      expect(device.writes.every((write) => write.path === "/api/sidebar/seed")).toBe(true);
      layouts.push(loadJoinedRoomLayout());
      await dispose!();
      dispose = undefined;
    }
    expect(layouts).toMatchObject([{ one: { section: "Work" } }, { two: { section: "Work" } }]);
  } finally {
    for (const id of rooms) forgetJoinedRoom(id);
  }
});

it("keeps a newer row event while the first response is delayed", async () => {
  const patch = delayed();
  const page = await mount({ patch: patch.wait });
  await page.drag("c", "a");
  await page.flush("c", () => {
    expect(page.writes).toHaveLength(2);
    Events.current.send({ kind: "bot", bot: { ...bots[1], rank: "1" } });
    patch.release();
  });
  expect(page.rows()).toEqual(["b", "c", "a"]);
});

it("uses the host order in a fresh browser and retains a drop past row 100", async () => {
  const rows = Array.from({ length: 102 }, (_, index) => ({
    id: String(index), name: String(index), threadId: "t-" + index, messages: [],
    rank: "a" + String(101 - index).padStart(3, "0"),
  }));
  const page = await mount({ rows });
  expect(page.rows().slice(-2)).toEqual(["1", "0"]);
  await page.drag("0", "1");
  await page.flush("0");
  expect(page.rows().slice(-2)).toEqual(["0", "1"]);
  expect(page.writes.at(-1)?.path).toBe("/api/bots/0");
});

it("keeps old hosts on local order without a rank write", async () => {
  const page = await mount({ legacy: true });
  await page.drag("c", "a");
  await page.flush("c");
  expect(page.rows()).toEqual(["c", "a", "b"]);
  expect(page.writes).toEqual([]);
});

it("keeps the queued rank when a second quick drag crosses into another section", async () => {
  const rows = [
    { ...ranked[0]!, rank: "M" },
    { ...ranked[1]!, rank: "A", section: "Work" },
    { ...ranked[2]!, rank: "8", section: "Next" },
  ];
  const page = await mount({ rows });
  await page.drag("a", "b");
  await page.drag("a", "c");
  await page.flush("a");
  expect(page.writes.filter(({ path }) => path === "/api/bots/a")).toEqual([{ path: "/api/bots/a", body: { section: "Next", rank: "5" } }]);
  expect(page.rows()).toEqual(["b", "a", "c"]);
});

it.each([false, true])("drops an offline section move that a newer peer move replaced (live event %s)", async (live) => {
  const rows = ranked.map((bot) => ({ ...bot, section: bot.id === "a" ? "Work" : "" }));
  const sectionRanks = { unassigned: "A", "section:Work": "M" };
  const page = await mount({ rows, sectionRanks, offline: true });
  await act(async () => page.store().dispatch({ type: "sectionRank", id: "section:Work", rank: "5" }));
  expect(page.writes).toEqual([{ path: "/api/bots/sections", body: { id: "section:Work", rank: "5" } }]);
  const newer = { ...sectionRanks, "section:Work": "Z" };
  if (live) {
    await act(async () => Events.current.send({ kind: "bots.sections", createdSections: [], sectionRanks: newer }));
    expect(page.store().state.sectionRanks).toEqual(newer);
  }
  await dispose!();
  const again = await mount({ rows, sectionRanks: newer });
  await act(async () => {});
  expect(again.writes).toEqual([]);
  expect(again.store().state.sectionRanks).toEqual(newer);
});

it.each(["bot", "group"])("drops an offline move of a new unranked %s that a peer moved since", async (kind) => {
  localStorage.setItem("sidebar.seed.host", "1");
  const row = { ...bots[0]!, id: "d", name: "d", threadId: "t-d", memberIds: ["b"] };
  const data = (rank?: string) => kind === "bot" ? { rows: [...ranked, { ...row, rank }] } : { rows: ranked, groups: [{ ...row, rank }] };
  const page = await mount({ ...data(), offline: true });
  await page.drag("d", "a");
  await page.flush("d");
  expect(page.writes.at(-1)).toEqual({ path: `/api/${kind}s/d`, body: { rank: "5" } });
  await dispose!();
  const again = await mount(data("Z"));
  await again.flush("d");
  expect(again.writes).toEqual([]);
  const state = again.store().state;
  expect([...state.bots, ...state.groups].find((item) => item.id === "d")?.rank).toBe("Z");
});

it("ranks every unranked joined room above a drop", async () => {
  localStorage.setItem("sidebar.seed.host", "1");
  const rows = [...ranked, { ...bots[0]!, id: "d", name: "d", threadId: "t-d" }];
  const rooms = ["one", "two"];
  try {
    const page = await mount({ joined: Promise.resolve(), rooms, rows });
    await vi.waitFor(() => expect(page.rows()).toEqual(["a", "b", "c", "joined:one", "joined:two", "d"]));
    await page.drag("a", "d");
    expect(page.rows()).toEqual(["b", "c", "joined:one", "joined:two", "d", "a"]);
    const layout = loadJoinedRoomLayout();
    expect([layout.one?.rank, layout.two?.rank].every(Boolean)).toBe(true);
  } finally {
    for (const id of rooms) forgetJoinedRoom(id);
  }
});
