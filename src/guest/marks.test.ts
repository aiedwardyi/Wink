// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EXTENDED_REACTIONS } from "../../shared/reactions";
import { NO_FEED, takeFrame } from "./feed";
import { Marks } from "./Marks";
import { type GuestDoor, Room } from "./room";

const ME = "visitor-1";
const react = vi.fn(async () => {});
let room: Room;
let host: HTMLElement;
let unmount: () => Promise<void>;
const chips = () => [...host.querySelectorAll<HTMLButtonElement>(".mark:not(.mark-add)")];
const picker = () => document.querySelector<HTMLElement>(".mark-picker");
const tap = (button: Element) => act(async () => (button as HTMLButtonElement).click());

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  react.mockClear();
  room = new Room({ react } as unknown as GuestDoor, ME);
  const person = (kind: "host" | "visitor", id: string, name: string) => ({ kind, id, name });
  room["set"]({ feed: takeFrame(NO_FEED, { kind: "marks", lines: [{ id: "l1", marks: [
    { emoji: "👍", by: person("host", "host", "Eddie") }, { emoji: "🔥", by: person("visitor", "visitor-2", "Lee") }, { emoji: "👍", by: person("visitor", "visitor-3", "Eddie") },
  ] }] }) });
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Marks, { lineId: "l1", room })));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
});
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

it("shows each emoji once with its count and who it was, a guest told apart from the team", () => {
  expect(chips().map((chip) => [chip.querySelector("img")!.alt, chip.textContent, chip.title, chip.ariaPressed ?? chip.getAttribute("aria-pressed")])).toEqual([
    ["👍", "2", "Eddie, Eddie (guest)", "false"], ["🔥", "1", "Lee (guest)", "false"],
  ]);
});

it("puts a guest's own on with a tap on a chip and takes it back with the next", async () => {
  await tap(chips()[1]!);
  expect([chips()[1]!.textContent, chips()[1]!.title, chips()[1]!.getAttribute("aria-pressed")]).toEqual(["2", "Lee (guest), you", "true"]);
  await tap(chips()[1]!);
  expect(chips()[1]!.getAttribute("aria-pressed")).toBe("false");
  expect(react.mock.calls).toEqual([[{ lineId: "l1", emoji: "🔥", on: true }], [{ lineId: "l1", emoji: "🔥", on: false }]]);
});

it("offers the members' own set, and closes on a pick, on Escape and on a tap beside it", async () => {
  const add = host.querySelector(".mark-add")!;
  await tap(add);
  expect([...picker()!.querySelectorAll("img")].map((each) => each.alt)).toEqual([...EXTENDED_REACTIONS]);
  await tap(picker()!.querySelector('[aria-label="🎉"]')!);
  expect(picker()).toBeNull();
  expect(chips().at(-1)!.title).toBe("you");
  for (const close of [() => new KeyboardEvent("keydown", { key: "Escape", bubbles: true }), () => new PointerEvent("pointerdown", { bubbles: true })]) {
    await tap(add);
    expect(picker()).not.toBeNull();
    await act(async () => void document.body.dispatchEvent(close()));
    expect(picker()).toBeNull();
  }
  await tap(add);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => void document.body.dispatchEvent(escape));
  expect(escape.defaultPrevented, "the side pane would close as well").toBe(true);
});
