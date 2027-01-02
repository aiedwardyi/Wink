// @vitest-environment happy-dom
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { act, createElement as h, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { makeGuestLink } from "@/lib/guest-link";
import { endStartFlows, startFlow, useStartFlow } from "@/lib/start-flow";
import * as db from "../../server/rooms/db.ts";
import { configureVisitorDoor, handleVisitorDoor, visitorsHere } from "../../server/rooms/visitor-door.ts";
import { manageGuestLink } from "../../server/rooms/visitor-routes.ts";
import { roomVisitors } from "../../server/rooms/visitors.ts";
import { deferred } from "../../server/testing/fragile.ts";
import { VISITOR_DOOR, VISITOR_LINK_RE } from "../../shared/visitors.ts";
import { HostGuestLink } from "./GuestLink";
import StartBar from "./StartBar";
import StartCard from "./StartCard";

const fixture = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreRead: () => () => fixture.state,
  useStoreSelect: (select: any) => select(fixture.state),
  useStoreDispatch: () => fixture.dispatch,
  useOptionalStoreDispatch: () => fixture.dispatch,
  api: async (path: string, init: RequestInit) => (await fetch(path, init)).json(),
}));
vi.mock("@/lib/thread-stream", () => ({ useThreadTurn: () => ({}) }));
vi.mock("@/lib/devices-setup", async orig => ({ ...await orig<typeof import("@/lib/devices-setup")>(), onThisPc: () => true }));
vi.mock("./StartAccess", () => ({ default: ({ ready }: any) => {
  useEffect(() => { ready(); }, []);
  return null;
} }));
vi.mock("./use-start-glass", () => ({
  useStartGlass: () => ({
    now: () => null, hear: () => {},
    stage: () => ({ home: () => {}, stand: () => {}, place: () => {}, layer: document.createElement("div") }),
  }),
}));

const bot = { id: "moss", threadId: "moss-chat", name: "Moss", messages: [], modelSelection: { mode: "automatic" } } as any;
const chat = { id: "cloud", threadId: "cloud-chat", name: "Cloud" };
const bare = { id: "club", threadId: "club-chat", name: "Club", memberIds: [bot.id], messages: [], createdAt: 1, unread: false, defaultResponder: { kind: "mentions" }, bulletin: "" };
const roomId = "room1";
const group = { ...bare, hosted: { roomId } };
const screens: Root[] = [];
const screen = () => {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  screens.push(root);
  return { root, box };
};
function Starter() {
  const flow = useStartFlow(bot.threadId);
  return h("main", null,
    h(StartCard, { bot, fresh: true, hidden: false, covered: false, day: "", offerImport: false, onClose: vi.fn(), closeImport: vi.fn() }),
    flow && h(StartBar, { botId: bot.id, threadId: bot.threadId, flow, rows: [] }));
}
const press = (box: HTMLElement, selector: string) => act(async () => {
  const node = box.querySelector<HTMLButtonElement>(selector);
  expect(node, selector).toBeTruthy();
  expect(node!.disabled).toBe(false);
  node!.click();
});
async function visitor(url: string, action: "look" | "join") {
  const [id, secret] = new URL(url).hash.slice(1).split(".");
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ name: "Coral", id, secret }))]), { method: "POST", headers: {} });
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await handleVisitorDoor(req as any, res as any, new URL(VISITOR_DOOR + action, "https://mock.test"), null);
  const status = res.writeHead.mock.calls[0]![0];
  return { status, error: JSON.parse(res.end.mock.calls[0]![0]).error ?? null };
}
let memory: DatabaseSync;
afterEach(async () => {
  await act(async () => { for (const root of screens.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  endStartFlows();
  configureVisitorDoor(null);
  memory?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])("lets the guest in by the link copied while the start page still waits for it, on a second screen: %s", async separate => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  memory = new DatabaseSync(":memory:");
  memory.exec("CREATE TABLE log (room_id TEXT, seq INTEGER); CREATE TABLE room_joins (room_id TEXT, person_id TEXT, name TEXT, at INTEGER, after_seq INTEGER)");
  vi.spyOn(db, "roomsDatabase").mockReturnValue(memory);
  vi.spyOn(db, "roomPeople").mockReturnValue([]);
  fixture.state = { selectedId: bot.id, groups: [], bots: [bot, chat], connected: true, instances: [], acceptedSends: {} };
  const state = fixture.state;
  fixture.dispatch.mockImplementation(action => {
    if (action.type === "select") state.selectedId = action.id;
    if (action.type === "groupPatched") state.groups = [{ ...state.groups[0], ...action.group }];
  });
  configureVisitorDoor({
    group: (id: string) => id === roomId ? group : null,
    taken: () => ["Moss", "Flint"], faces: () => ({ host: "Flint" }),
    changed: () => fixture.dispatch({ type: "groupPatched", group: { ...group, visitors: visitorsHere(roomId) } }),
  } as any);
  const hold = deferred<null>();
  const calls: string[] = [];
  const deps = {
    relayHost: "abcdefghijklmnop.wink.test", groupName: group.name,
    short: { linkLabel: () => "abcdefghijklmnop", announceLinks: vi.fn(() => hold.promise), linkLeads: () => false },
  };
  let pending: Promise<Response> | undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    if (path === "/api/groups") return Response.json({ group: bare });
    if (path === "/api/groups/club/share") return Response.json({ code: "fake", group });
    const [, left] = path.split("/api/rooms/room1/guest-link/");
    if (!left && path !== "/api/rooms/room1/guest-link") return Response.json({});
    calls.push(init.method ?? "GET");
    const action = init.method === "POST" ? "make" : init.method === "PATCH" ? "keep" : init.method === "DELETE" ? left ? "leave" : "end" : "read";
    const { press } = JSON.parse(String(init.body ?? "{}"));
    const result = manageGuestLink(roomId, action, deps, left, undefined, press).then(link => Response.json(link));
    if (action === "make") pending = result;
    return result;
  });
  const a = screen();
  await act(async () => a.root.render(h(Starter)));
  const friend = '[data-start-line="friend"]';
  await press(a.box, friend);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(calls).toEqual(["POST"]);
  expect(deps.short.announceLinks).toHaveBeenCalledOnce();
  expect(startFlow(bot.threadId)?.room).toBe(group.id);
  expect(state.groups[0].visitors).toMatchObject({ here: 0 });
  expect(state.selectedId).toBe(bot.id);
  await press(a.box, "[data-start-bar] button");
  expect(startFlow(bot.threadId)?.open).toBe(true);
  await press(a.box, friend);
  expect(state.selectedId).toBe(group.id);
  expect(startFlow(bot.threadId)?.open).toBe(false);
  await act(async () => a.root.render(h("main", null, group.name)));

  let memberPanel = HostGuestLink;
  if (separate) {
    vi.resetModules();
    memberPanel = (await import("./GuestLink")).HostGuestLink;
    expect((await import("@/lib/guest-link")).makeGuestLink).not.toBe(makeGuestLink);
  }
  const b = separate ? screen() : a;
  await act(async () => b.root.render(h(memberPanel, { group: { ...state.groups[0] } })));
  await press(b.box, "[data-team-room-code] button");
  expect(written).toHaveLength(1);
  const copied = written[0]!;
  expect(VISITOR_LINK_RE.test(new URL(copied).hash.slice(1))).toBe(true);
  const before = await visitor(copied, "look");
  expect(before.status).toBe(200);
  expect(roomVisitors(roomId)).toHaveLength(0);
  fixture.dispatch({ type: "select", id: chat.id });
  await act(async () => a.root.render(h("main", null, chat.name)));
  expect(state.selectedId).toBe(chat.id);
  await act(async () => { hold.resolve(null); await pending; });
  const after = await visitor(copied, "join");
  expect(calls.filter(method => method !== "GET")).toEqual(["POST", "PATCH", "DELETE"]);
  expect(after).toEqual({ status: 200, error: null });
});
