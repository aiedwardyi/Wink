// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot, Group } from "@/state/store-types";
import { useHostBotPhotos, useRoomPortraits } from "./room-portraits";
import type { JoinedView } from "./team-rooms";

let host: HTMLDivElement;
let root: Root;
const replies: number[] = [];
const fetched = vi.fn(async () => {
  const status = replies.shift() ?? 200;
  return new Response(JSON.stringify(status === 200 ? { updated: true } : { error: "rate-limited" }), { status });
});

function Probe({ rooms, bots }: { rooms: JoinedView[]; bots: Bot[] }) {
  useRoomPortraits(rooms, bots);
  return null;
}

const bots = [{ id: "b1", name: "Pete-Coder", mascotStyle: "icon-11" }] as Bot[];
const rooms = () => [{
  roomId: "r1", status: "joined", link: "live", me: { id: "p1" }, myBots: [{ id: "tb-1", botId: "b1" }],
  state: { teamBots: [{ id: "tb-1", owner: "p1", name: "Pete-Coder", color: "" }] },
}] as unknown as JoinedView[];
const render = () => act(async () => root.render(createElement(Probe, { rooms: rooms(), bots })));

beforeEach(() => {
  replies.length = 0;
  fetched.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetched);
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("sends a bot's look again after a rate limit, and once a render otherwise", async () => {
  replies.push(429);
  await render();
  expect(fetched).toHaveBeenCalledTimes(1);
  await render();
  expect(fetched).toHaveBeenCalledTimes(2);
  await render();
  expect(fetched).toHaveBeenCalledTimes(2);
});

it.each([503, 0])("retries a transient portrait failure (%i) on the next room update", async (status) => {
  if (status) replies.push(status);
  else fetched.mockRejectedValueOnce(new TypeError("offline"));
  await render();
  expect(fetched).toHaveBeenCalledTimes(1);
  await render();
  expect(fetched).toHaveBeenCalledTimes(2);
  await render();
  expect(fetched).toHaveBeenCalledTimes(2);
});

it("does not send again for a look the host refused", async () => {
  replies.push(400);
  await render();
  await render();
  expect(fetched).toHaveBeenCalledTimes(1);
});

it("sends a small copy of each photo bot in the groups this PC hosts, once per photo, and none for an icon, a hidden bot or a bot in no shared group", async () => {
  const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
  vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(PORTRAIT);
  const groups = [{ id: "g1", hosted: { roomId: "r1" }, memberIds: ["nbs", "icon", "hidden"] }, { id: "g2", memberIds: ["alone"] }] as unknown as Group[];
  const photo = (id: string, extra: object = {}) => ({ id, name: id, avatarUrl: `/api/attachments/${id}.png`, avatarCrop: "circle", ...extra }) as unknown as Bot;
  function HostProbe({ bots }: { bots: Bot[] }) {
    useHostBotPhotos(bots, groups);
    return null;
  }
  const show = (nbs: Bot) => act(async () => root.render(createElement(HostProbe, { bots: [nbs, photo("icon", { avatarCrop: "mascot" }), photo("hidden", { hidden: true }), photo("alone")] })));
  const sent = () => (fetched.mock.calls as unknown as Array<[string, { body?: string }]>).flatMap(([path, init]) => (init.body ? [[path, JSON.parse(init.body)]] : []));
  await show(photo("nbs"));
  await show(photo("nbs"));
  expect(sent()).toEqual([["/api/room-photos/host/nbs", { source: "/api/attachments/nbs.png", portrait: PORTRAIT }]]);
  await show(photo("nbs", { avatarUrl: "/api/attachments/new.png" }));
  expect(sent().slice(1)).toEqual([["/api/room-photos/host/nbs", { source: "/api/attachments/new.png", portrait: PORTRAIT }]]);
});
