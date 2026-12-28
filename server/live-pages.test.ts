import { request, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createLivePages, LOCAL_PAGE_ROUTE, type LivePagesHost } from "./live-pages.ts";
import type { PageRoute } from "./page-serve.ts";
import type { Message } from "./store.ts";

const net = vi.hoisted(() => ({ pid: null as number | null, silent: "", served: [] as Array<{ page: string; gate: number }> }));
vi.mock("./page-program.ts", () => ({ pageProgram: async () => ({ address: "127.0.0.1", pid: net.pid }) }));
vi.mock("./page-serve.ts", () => ({
  servePage: (gate: number, page: string): Promise<PageRoute> => {
    net.served.push({ page, gate });
    if (page === net.silent) return new Promise(() => {});
    let close = () => {};
    const ended = new Promise<void>((resolve) => { close = resolve; });
    return Promise.resolve({ host: "studio.tail1234.ts.net", port: 20_000 + net.served.length, login: "owner", holds: async () => true, close, ended });
  },
}));

const BOARD = "http://localhost:5173/";
const CHART = "http://localhost:8000/";
const phones = new Set<string>();
let online = true;
/** Where a tap to the other PC is held up. */
let way: { there?: Promise<void>; back?: Promise<void> } = {};
const all: Array<ReturnType<typeof createLivePages>> = [];

/** What an answer says, once it ended. */
function reply(run: (res: ServerResponse) => unknown): Promise<string> {
  return new Promise((resolve) => {
    let said = "";
    // SAFETY: a tap and its answer use these alone.
    void run({ req: { headers: {} }, writeHead() {}, flushHeaders() {}, write: (text: string) => { said += text; }, end: (text = "") => resolve(said + text) } as unknown as ServerResponse);
  });
}
function pages(more: Partial<LivePagesHost> = {}) {
  const made = createLivePages({
    synced: () => true, line: () => ({ id: "m1", role: "bot", kind: "text", at: 1, text: `${BOARD} ${CHART}` }) as Message, writer: () => null,
    name: () => "Studio PC", owner: () => "owner", signedIn: (id) => phones.has(id), asker: () => null, ...more,
  });
  all.push(made);
  return made;
}
/** A PC that has the pages, and one its owner taps on; that one can start anew. `asked`: what it said to the first, with the answer. */
function twoPcs() {
  const studio = pages();
  const asked: Array<[string, string | null]> = [];
  const asker = () => async (path: string) => {
    const { search, searchParams } = new URL(path, "http://127.0.0.1");
    const tapped = searchParams.has("row");
    if (tapped) await way.there;
    const said = online ? await reply((res) => studio.answer({ url: path } as IncomingMessage, res, () => true, "desk")) : null;
    asked.push([tapped ? "tap" : search, said]);
    if (tapped) await way.back;
    return said;
  };
  return { studio, asked, asker, desk: (more: Partial<LivePagesHost> = {}) => pages({ writer: () => "studio", asker, ...more }) };
}
const tap = async (on: ReturnType<typeof pages>, href: string, id?: string): Promise<string> => {
  const said = await reply((res) => on.tap(res, "/api/threads/t1/local-page", "t1", { row: "m1", href }, id ? { from: "phone", id } : { from: "app" }, ""));
  return JSON.parse(said.trim().split("\n").pop()!).url;
};
it("opens a joined group's site only for the owner's seat and the exact posted link", async () => {
  const path = "/api/threads/joined%3Ar1/local-page";
  expect(LOCAL_PAGE_ROUTE.test(path)).toBe(true);
  const line: Message = { id: "line", role: "bot", kind: "text", at: 1, text: BOARD };
  const studio = pages({
    room: (room, row, peer) => room === "r1" && row === line.id && peer === "desk" ? { line, writer: null } : undefined,
  });
  const desk = pages({
    room: (room, row) => room === "r1" && row === line.id ? { line, writer: "studio" } : undefined,
    asker: () => async url => reply(res => studio.answer({ url } as IncomingMessage, res, () => true, "desk")),
  });
  const open = (href: string) => reply(res => desk.tap(res, path, "joined%3Ar1", { row: "line", href }, { from: "app" }, ""));
  expect(await open(CHART)).toContain("not found");
  expect(await open(BOARD)).toContain("studio.tail1234.ts.net");
  const url = path + "?" + new URLSearchParams({ row: "line", href: BOARD });
  expect(await reply(res => studio.answer({ url } as IncomingMessage, res, () => true, "other"))).toContain("not found");
});

/** Whether the address still lets its owner in. */
const enters = (url: string) => new Promise<boolean>((resolve) => {
  const { host, port, hash } = new URL(url);
  const headers = { host, origin: `https://${host}`, "sec-fetch-site": "same-origin", "tailscale-user-login": "owner" };
  request({ host: "127.0.0.1", port: net.served[Number(port) - 20_001]!.gate, method: "POST", path: "/.wink-open", agent: false, headers }, (res) => { res.resume(); resolve(res.statusCode === 200); })
    .on("error", () => resolve(false)).end(hash.slice(1));
});

beforeEach(() => {
  Object.assign(net, { pid: process.pid, silent: "", served: [] });
  online = true;
  way = {};
  phones.add("one").add("two");
});
afterEach(() => { for (const one of all.splice(0)) one.close(); });

it("opens a page while the address of another one is still to come", async () => {
  const { desk } = twoPcs();
  const on = desk();
  net.silent = "localhost:5173";
  void tap(on, BOARD);
  await vi.waitFor(() => expect(net.served).toHaveLength(1));
  expect(await enters(await tap(on, CHART))).toBe(true);
});

it("gives a page one address, and a new one each time where nothing says which program answers", async () => {
  const on = twoPcs().desk();
  await tap(on, BOARD);
  await tap(on, BOARD);
  expect(net.served).toHaveLength(1);
  net.pid = null;
  await tap(on, CHART);
  await tap(on, CHART);
  expect(net.served).toHaveLength(3);
});

it.each(["connects again", "gives a sign of life", "answers a tap"])("ends a removed phone's page when the call that ends it was lost and that PC %s", async (how) => {
  const { desk, asked } = twoPcs();
  const on = desk();
  const [stays, app, removed] = [await tap(on, BOARD, "one"), await tap(on, BOARD), await tap(on, BOARD, "two")];
  asked.length = 0;
  online = false;
  phones.delete("two");
  for (let change = 0; change < 3; change++) on.recheck();
  await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0));
  expect(asked).toEqual([["?keep=one.app", null]]);
  online = true;
  if (how === "connects again") on.connected("studio");
  else if (how === "answers a tap") await tap(on, CHART);
  else on.heard("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=one.app", "one.app"]));
  expect([await enters(removed), await enters(stays), await enters(app)]).toEqual([false, true, true]);
  const { length } = asked;
  on.heard("studio");
  on.recheck();
  expect(asked).toHaveLength(length);
});

it("says it again with that PC's next sign of life when what it said on connecting was lost", async () => {
  const { desk, asked } = twoPcs();
  const before = await tap(desk(), BOARD, "one");
  const anew = desk();
  online = false;
  anew.connected("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=", null]));
  online = true;
  anew.heard("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=", ""]));
  expect(await enters(before)).toBe(false);
});

it("names a device once however often it tapped, and no more once that PC has no page of it", async () => {
  const { studio, desk, asked } = twoPcs();
  const on = desk();
  const first = await tap(on, BOARD, "one");
  for (let i = 0; i < 200; i++) await tap(on, BOARD, "one");
  on.connected("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=one", "one"]));
  expect(await enters(first)).toBe(true);
  studio.close();
  for (const keep of ["?keep=one", "?keep="]) {
    on.connected("studio");
    await vi.waitFor(() => expect(asked.at(-1)).toEqual([keep, ""]));
  }
});

it.each(["there", "back"] as const)("keeps the page of a tap on its way %s when the two PCs connect", async (leg) => {
  const { desk, asked } = twoPcs();
  const on = desk();
  let go = () => {};
  way[leg] = new Promise((resolve) => { go = resolve; });
  const tapped = tap(on, BOARD, "one");
  if (leg === "back") await vi.waitFor(() => expect(asked).toHaveLength(1));
  asked.length = 0;
  for (const times of [1, 2]) {
    on.connected("studio");
    await vi.waitFor(() => expect(asked).toHaveLength(times));
  }
  go();
  const url = await tapped;
  on.connected("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=one", "one"]));
  expect(asked.filter(([said]) => said === "?keep=")).toEqual([]);
  expect(await enters(url)).toBe(true);
});

it.each(["there", "back"] as const)("ends the page of a phone removed while its tap was on its way %s", async (leg) => {
  const { desk, asked } = twoPcs();
  const on = desk();
  let go = () => {};
  way[leg] = new Promise((resolve) => { go = resolve; });
  const tapped = tap(on, BOARD, "one");
  if (leg === "back") await vi.waitFor(() => expect(asked).toHaveLength(1));
  phones.delete("one");
  on.recheck();
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=", ""]));
  go();
  const url = await tapped;
  await vi.waitFor(() => expect(asked).toHaveLength(3));
  expect(await enters(url)).toBe(false);
});

it("ends a page of a PC that signs out at the address the other one has by then", async () => {
  const { desk, asked, asker } = twoPcs();
  let owner: string | null = "owner";
  let address = 1;
  const on = desk({ owner: () => owner, asker: () => {
    const at = address;
    return owner ? (path) => at === address ? asker()(path) : Promise.resolve(null) : null;
  } });
  const url = await tap(on, BOARD);
  address = 2;
  on.connected("studio");
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=app", "app"]));
  owner = null;
  on.recheck();
  await vi.waitFor(() => expect(asked.at(-1)).toEqual(["?keep=", ""]));
  expect(await enters(url)).toBe(false);
});

it("lets no PC end a page that another one opened", async () => {
  const { studio, desk } = twoPcs();
  const url = await tap(desk(), BOARD, "one");
  for (const say of ["keep=", `end=${new URL(url).hash.slice(1)}`]) await reply((res) => studio.answer({ url: `/api/threads/all/local-page?${say}` } as IncomingMessage, res, () => true, "laptop"));
  expect(await enters(url)).toBe(true);
});

it("ends all another PC opened once that started anew, and nothing of anyone else", async () => {
  const { studio, desk } = twoPcs();
  const [far, app, near] = [await tap(desk(), BOARD, "one"), await tap(desk(), BOARD), await tap(studio, BOARD, "two")];
  const anew = desk();
  anew.connected("studio");
  const next = await tap(anew, BOARD, "one");
  expect([await enters(far), await enters(app), await enters(near), await enters(next)]).toEqual([false, false, true, true]);
});
