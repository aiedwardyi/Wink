// @vitest-environment happy-dom
// The start of a window opens only the photos that still need a small copy, one after another.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot, Group } from "@/state/store-types";
import { useHostBotPhotos, useProfilePhotos, useRoomPortraits } from "./room-portraits";
import type { JoinedView } from "./team-rooms";

const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
const HELD = "/api/room-photos/host";
let root: Root;
/** What the server holds: the picture each bot's copy was made from. */
let held: Record<string, string>;
/** Answers for the next questions, before the server answers as usual. */
let refusals: number[];
let sent: string[];
let questions: number;
let open: Array<{ url: string; done: () => void; fail: () => void }>;
let opened: string[];
let most: number;

const photo = (id: string, name = id) => ({ id, name: id, avatarUrl: `/api/attachments/${name}.png`, avatarCrop: "circle" }) as unknown as Bot;
const hosting = (bots: Bot[]) => Array.from({ length: Math.ceil(bots.length / 10) }, (_, g) =>
  ({ id: "g" + g, name: "Group " + g, hosted: { roomId: "r" + g }, memberIds: bots.slice(g * 10, g * 10 + 10).map((bot) => bot.id) })) as unknown as Group[];
const twoHundred = () => Array.from({ length: 200 }, (_, i) => photo("b" + i));

function Window({ bots, groups, rooms = [], me }: { bots: Bot[]; groups: Group[]; rooms?: JoinedView[]; me?: string }) {
  useRoomPortraits(rooms, bots);
  useHostBotPhotos(bots, groups);
  useProfilePhotos(rooms, me, groups.length > 0);
  return null;
}
const show = (props: Parameters<typeof Window>[0]) => act(async () => root.render(createElement(Window, props)));
const finish = (how: "done" | "fail" = "done") => act(async () => open[0]![how]());
/** Every opened picture finishes, a round at a time, until no more are opened. */
const finishAll = async () => {
  while (open.length) await act(async () => { for (const picture of open.slice()) picture.done(); });
};

beforeEach(() => {
  held = {};
  refusals = [];
  sent = [];
  questions = 0;
  open = [];
  opened = [];
  most = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      sent.push(path);
      return new Response(JSON.stringify({ ok: true }));
    }
    expect(path).toBe(HELD);
    questions++;
    const status = refusals.shift();
    return status ? new Response(JSON.stringify({ error: "no" }), { status }) : new Response(JSON.stringify({ held }));
  }));
  vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(function (this: HTMLImageElement) {
    const url = new URL(this.src, "http://localhost").pathname;
    opened.push(url);
    return new Promise<void>((resolve, reject) => {
      const close = (settle: () => void) => () => { open = open.filter((each) => each !== picture); settle(); };
      const picture = { url, done: close(resolve), fail: close(() => reject(new Error("broken picture"))) };
      open.push(picture);
      most = Math.max(most, open.length);
    });
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(PORTRAIT);
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await finishAll();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens the bot photos of 20 hosted groups with 10 bots each a few at a time, not all 200 at once", async () => {
  const bots = twoHundred();
  await show({ bots, groups: hosting(bots) });
  await finishAll();
  expect(most, `${most} photos were open at the same moment at the start of the window (${opened.length} opened in all)`).toBeLessThanOrEqual(8);
  expect(sent).toHaveLength(200);
});

it("opens and sends nothing at a start where the server holds all 200 copies, and asks once", async () => {
  const bots = twoHundred();
  held = Object.fromEntries(bots.map((bot) => [bot.id, bot.avatarUrl!]));
  await show({ bots, groups: hosting(bots) });
  await show({ bots: [...bots], groups: hosting(bots) });
  await finishAll();
  expect({ opened: opened.length, sent: sent.length, questions }).toEqual({ opened: 0, sent: 0, questions: 1 });
});

it("makes only the copies the server lacks: a new bot's, a photo changed since, and later changes", async () => {
  const bots = [photo("kept"), photo("changed", "changed-2"), photo("new")];
  held = { kept: "/api/attachments/kept.png", changed: "/api/attachments/changed.png" };
  await show({ bots, groups: hosting(bots) });
  await finishAll();
  expect(sent).toEqual(["/api/room-photos/host/changed", "/api/room-photos/host/new"]);
  const later = [photo("kept", "kept-2"), bots[1]!, bots[2]!];
  await show({ bots: later, groups: hosting(later) });
  await finishAll();
  expect(sent.slice(2)).toEqual(["/api/room-photos/host/kept"]);
  expect(opened).toEqual(["/api/attachments/changed-2.png", "/api/attachments/new.png", "/api/attachments/kept-2.png"]);
});

it("opens the person's photo, a hosted bot's and a joined group's bot one after another, past a slow and a broken one", async () => {
  const bots = [photo("hosted"), photo("second"), photo("mine")];
  const rooms = [{
    roomId: "r9", status: "joined", link: "live", me: { id: "p1" }, myBots: [{ id: "tb-1", botId: "mine" }],
    state: { people: [], teamBots: [{ id: "tb-1", owner: "p1", name: "mine", color: "" }] },
  }] as unknown as JoinedView[];
  await show({ bots, groups: hosting(bots.slice(0, 2)), rooms, me: "/api/attachments/me.png" });
  expect(open).toHaveLength(1);
  // a slow one holds the next back only until it is there
  await show({ bots, groups: hosting(bots.slice(0, 2)), rooms, me: "/api/attachments/me.png" });
  expect(open).toHaveLength(1);
  await finish("fail");
  await finishAll();
  expect(most).toBe(1);
  expect(new Set(opened)).toEqual(new Set(["mine", "me", "hosted", "second"].map((name) => `/api/attachments/${name}.png`)));
  // the broken one was the joined group's bot; everything after it was sent
  expect(sent.toSorted()).toEqual(["/api/joined/rooms/r9/photo", "/api/room-photos/host", "/api/room-photos/host/hosted", "/api/room-photos/host/second"]);
});

it("does not open a photo that was changed or taken away while it waited", async () => {
  const bots = [photo("first"), photo("changed"), photo("gone")];
  await show({ bots, groups: hosting(bots) });
  const later = [bots[0]!, photo("changed", "changed-2")];
  await show({ bots: later, groups: hosting(later) });
  await finishAll();
  expect(opened).toEqual(["/api/attachments/first.png", "/api/attachments/changed-2.png"]);
  expect(sent).toEqual(["/api/room-photos/host/first", "/api/room-photos/host/changed"]);
});

it("asks again at the next update when the server was busy, and makes the copies when it cannot say", async () => {
  const bots = [photo("one"), photo("two")];
  refusals = [503, 404];
  await show({ bots, groups: hosting(bots) });
  expect({ opened, sent, questions }).toEqual({ opened: [], sent: [], questions: 1 });
  await show({ bots: [...bots], groups: hosting(bots) });
  await finishAll();
  expect({ sent, questions }).toEqual({ sent: ["/api/room-photos/host/one", "/api/room-photos/host/two"], questions: 2 });
});
