// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store-types";
import { useRoomPortraits } from "./room-portraits";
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
