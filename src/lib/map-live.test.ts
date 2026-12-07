// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MapWorker } from "../../shared/map-pane";
import { useSnapshot } from "./map-live";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
class Live {
  onmessage?: (event: MessageEvent<string>) => void;
  onerror?: () => void;
  readyState = 1;
  closed = false;
  close() { this.closed = true; }
}
type Seen = ReturnType<typeof useSnapshot>;
let root: Root;
let streams: Live[] = [];
let seen = new Map<string, Seen>();
let base = "";

function Tab({ name, active }: { name: string; active: boolean }) {
  seen.set(name, useSnapshot(base, active));
  return null;
}
const show = (...open: string[]) => act(async () => root.render(createElement(Fragment, null, ["code", "file"].map(name => createElement(Tab, { key: name, name, active: open.includes(name) })))));
const worker = (id: string): MapWorker => ({ id, nick: id, git: true, editedAt: 1, files: [] });
const emit = (...ids: string[]) => act(async () => streams.at(-1)!.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: ids.map(worker) }) })));
const fail = (readyState: number) => act(async () => {
  const stream = streams.at(-1)!;
  stream.readyState = readyState;
  stream.onerror?.();
});
const at = (name: string) => {
  const { snapshot, failed, live } = seen.get(name)!;
  return [snapshot?.workers.map(({ id }) => id).join() ?? null, live, failed];
};

beforeEach(() => {
  root = createRoot(document.createElement("div"));
  [streams, seen, base] = [[], new Map(), `/api/bots/${crypto.randomUUID()}/map`];
  vi.stubGlobal("EventSource", vi.fn(function () { const stream = new Live(); streams.push(stream); return stream; }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("hands its one stream, and what it last said, to the tab taking over", async () => {
  await show("code");
  await emit("a", "b");
  await show("file");
  expect([at("code"), at("file")]).toEqual([["a,b", false, false], ["a,b", true, false]]);
  await emit("a");
  await show("code");
  expect([at("code"), at("file")]).toEqual([["a", true, false], ["a", false, false]]);
  expect([streams.length, streams[0].closed]).toEqual([1, false]);
});

it("closes it with the last tab, and the next one keeps what it saw until its own first snapshot", async () => {
  await show("code", "file");
  await emit("a");
  await show("code");
  expect(streams.map(({ closed }) => closed)).toEqual([false]);
  await show();
  expect(streams.map(({ closed }) => closed)).toEqual([true]);
  await show("code");
  expect(streams.map(({ closed }) => closed)).toEqual([true, false]);
  expect(at("code")).toEqual(["a", false, false]);
  await fail(0);
  expect(at("code")).toEqual(["a", false, true]);
  await emit("c");
  expect(at("code")).toEqual(["c", true, false]);
});

it("keeps each helper's color when the stream starts over", async () => {
  await show("code");
  await emit("a", "b");
  const [a, b] = ["a", "b"].map(id => seen.get("code")!.color(id));
  expect(a).not.toBe(b);
  await show();
  await show("file");
  await emit("b", "a");
  expect(["a", "b"].map(id => seen.get("file")!.color(id))).toEqual([a, b]);
});

it("opens a refused stream again, lets a dropped one reconnect itself, and Retry starts a new one", async () => {
  vi.useFakeTimers();
  await show("code");
  await emit("a");
  await fail(0);
  expect([at("code"), vi.getTimerCount()]).toEqual([["a", false, true], 0]);
  await emit("a");
  expect(at("code")).toEqual(["a", true, false]);
  await fail(2);
  await act(async () => { vi.advanceTimersByTime(5_000); });
  expect(streams).toHaveLength(2);
  await fail(2);
  await act(async () => seen.get("code")!.retry());
  expect([streams.length, streams[1].closed, vi.getTimerCount()]).toEqual([3, true, 0]);
  await fail(2);
  await show();
  expect(vi.getTimerCount()).toBe(0);
});
