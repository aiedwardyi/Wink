// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlayBar } from "./PlayBar";
import { closeReading, currentReading, playReading } from "@/lib/tts/reading";

const item = { thread: "t", message: "m", name: "Wink", text: "Hello there, this is a reading." };

let host: HTMLDivElement;
let root: Root;
let players: HTMLAudioElement[];

function barElement() {
  return host.querySelector<HTMLElement>("[data-play-bar]")!;
}

function trackElement() {
  return barElement().querySelector<HTMLElement>('[role="slider"], button[aria-label="Back 10 seconds"]')!;
}

function mockTrackRect(el: HTMLElement, left = 100, width = 200) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: left, y: 0, left, top: 0, right: left + width, bottom: 32, width, height: 32, toJSON: () => ({}),
  });
}

async function startReady(duration = 40, initialTime = 3) {
  await act(async () => {
    playReading(item);
    await vi.waitFor(() => expect(currentReading()?.ready).toBe(true));
  });
  const player = players[0];
  Object.defineProperty(player, "duration", { value: duration, configurable: true });
  player.currentTime = initialTime;
  await act(async () => {
    player.dispatchEvent(new Event("durationchange"));
    player.dispatchEvent(new Event("timeupdate"));
  });
  return player;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  players = [];
  vi.stubGlobal("Audio", function () {
    const audio = document.createElement("audio");
    audio.play = vi.fn(async () => { audio.dispatchEvent(new Event("playing")); });
    audio.pause = vi.fn(() => audio.dispatchEvent(new Event("pause")));
    audio.load = vi.fn();
    players.push(audio);
    return audio;
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ total: 320_000, length: 40_000 })));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => { root.render(createElement(PlayBar)); });
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  closeReading();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("jumps to the clicked spot on the bar instead of restarting", async () => {
  const player = await startReady(40, 3);
  const track = trackElement();
  mockTrackRect(track, 100, 200);

  // Click at 75% across the bar (100 + 150 = 250 -> 30 s).
  await act(async () => {
    track.dispatchEvent(new PointerEvent("pointerdown", { clientX: 250, button: 0, pointerId: 1, bubbles: true }));
    track.dispatchEvent(new PointerEvent("pointerup", { clientX: 250, button: 0, pointerId: 1, bubbles: true }));
    track.dispatchEvent(new MouseEvent("click", { clientX: 250, button: 0, bubbles: true }));
  });

  expect(player.currentTime).toBeCloseTo(30, 1);
  expect(currentReading()?.position).toBeCloseTo(30, 1);
});

it("drags smoothly across the bar and seeks on release, including into an unrendered part", async () => {
  const player = await startReady(40, 2);
  const track = trackElement();
  mockTrackRect(track, 100, 200);

  // Start dragging at 40% (16 s), drag to 85% (34 s, well past the rendered bytes), then release.
  await act(async () => {
    track.dispatchEvent(new PointerEvent("pointerdown", { clientX: 180, button: 0, pointerId: 2, bubbles: true }));
    track.dispatchEvent(new PointerEvent("pointermove", { clientX: 270, button: 0, pointerId: 2, bubbles: true }));
  });
  // While dragging, audio has not seeked yet and the bar previews 85% (0:06 left).
  expect(player.currentTime).toBe(2);
  expect(barElement().textContent).toContain("0:06");

  await act(async () => {
    track.dispatchEvent(new PointerEvent("pointerup", { clientX: 270, button: 0, pointerId: 2, bubbles: true }));
  });
  expect(player.currentTime).toBeCloseTo(34, 1);
  expect(currentReading()?.position).toBeCloseTo(34, 1);

  // Simulate waiting on unrendered bytes: stays parked at 34 s, never resets to 0.
  await act(async () => {
    player.dispatchEvent(new Event("seeking"));
    player.dispatchEvent(new Event("waiting"));
  });
  expect(currentReading()?.position).toBeCloseTo(34, 1);
  expect(currentReading()?.ready).toBe(true);

  await act(async () => {
    player.dispatchEvent(new Event("seeked"));
    player.dispatchEvent(new Event("playing"));
  });
  expect(player.currentTime).toBeCloseTo(34, 1);
  expect(currentReading()?.position).toBeCloseTo(34, 1);
});

it("keeps the same two buttons (play/pause and close) with no extra buttons", async () => {
  await startReady(40, 2);
  expect(barElement().querySelectorAll("button").length).toBeLessThanOrEqual(2);
});

it("supports keyboard seeking on the bar", async () => {
  const player = await startReady(40, 10);
  const track = trackElement();
  await act(async () => {
    track.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(player.currentTime).toBeCloseTo(15, 1);
  await act(async () => {
    track.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  });
  expect(player.currentTime).toBeCloseTo(10, 1);
  await act(async () => {
    track.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  });
  expect(player.currentTime).toBe(0);
});
