// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CARD_BUTTON } from "@/lib/button-style";
import type { Message } from "@/state/store";
import { AskUserRecord } from "./AskUserRecord";
import { PendingQuestionPanel } from "./PendingQuestion";

const onPick = vi.fn();
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;

const asked = (options: string[], details?: string[]): Message => ({
  id: "look", at: 1, role: "bot", kind: "options",
  card: { title: "Question", subtitle: "Which design should we review first?", options, ...(details && { details }), askUser: true, staysOpen: true },
});
const screen = (phone: boolean) => vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
async function render(message: Message) {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(PendingQuestionPanel, { message, askerName: "Wink", count: 1, onPick, onDismiss: vi.fn() })));
}
const choices = () => [...host!.querySelectorAll<HTMLButtonElement>("[data-term-choices] > button")];

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = host = undefined;
  onPick.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("question card look", () => {
  it("keeps a desktop card's pills, showing the bot's pick as a Recommended chip inside its pill", async () => {
    screen(false);
    await render(asked(["A", "Neither (my pick)"], ["Detail a phone shows", "Another"]));
    expect(host!.querySelector("[data-choice-rows]")).toBeNull();
    expect(choices().map((choice) => choice.textContent)).toEqual(["A", "NeitherRecommended"]);
    expect(choices().every((choice) => choice.classList.contains(CARD_BUTTON) && !choice.classList.contains("w-full"))).toBe(true);
    const chip = choices()[1].lastElementChild!;
    expect(chip.className).toContain("bg-success/15");
    expect(chip.className).toContain("text-success");
    await act(async () => choices()[1].click());
    expect(onPick).toHaveBeenCalledWith("Neither (my pick)");
  });

  it("draws a phone card's choices as numbered rows across the card", async () => {
    screen(true);
    await render(asked(["A", "Neither (my pick)", "Keep both for now"]));
    expect(choices().map((row) => row.querySelector("[data-choice-number]")?.getAttribute("data-choice-number"))).toEqual(["1", "2", "3"]);
    expect(choices().every((row) => row.classList.contains("w-full"))).toBe(true);
    expect(choices().map((row) => row.textContent)).toEqual(["A", "NeitherRecommended", "Keep both for now"]);
    await act(async () => choices()[1].click());
    expect(onPick).toHaveBeenCalledWith("Neither (my pick)");
  });

  it("shows a phone row's detail line only when the bot sent one", async () => {
    screen(true);
    await render(asked(["Ship it as is", "Wait (my pick)", "Beta first"], ["Everyone gets the bigger installer today.", "", "  "]));
    expect(choices().map((row) => row.textContent)).toEqual(["Ship it as isEveryone gets the bigger installer today.", "WaitRecommended", "Beta first"]);
    expect(choices().map((row) => row.children.length)).toEqual([3, 2, 2]);
  });

  it("opens a phone card to six lines of a long question, keeping three when the composer has no more room", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-term-choices]") ? 100 : 0; });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? 400 : 0; });
    const fit = async (phone: boolean) => {
      screen(phone);
      await render(asked(["A", "B"]));
      const card = host!.querySelector<HTMLElement>('[role="region"]')!;
      const body = card.querySelector<HTMLElement>("[data-question-body]")!;
      const fit = { cap: card.style.maxHeight, kept: body.style.minHeight, fade: body.className };
      await act(async () => root!.unmount());
      root = undefined;
      return fit;
    };
    // 22px lines: choices 100 + the card's own 62 + the question's lines
    const desktop = await fit(false);
    expect(desktop).toMatchObject({ cap: "max(30dvh, 228px)", kept: "66px" });
    expect(desktop.fade).toContain("black_60%");
    const phone = await fit(true);
    expect(phone).toMatchObject({ cap: "max(30dvh, 294px)", kept: "66px" });
    // the fade takes only the last line shown
    expect(phone.fade).toContain("black_calc(100%_-_1lh)");
    expect(phone.fade).not.toContain("black_60%");
  });

  it("keeps five lines of a phone card's question when the composer runs out of room, and scrolls the rows under them", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    screen(true);
    const isPane = (el: Element) => el.matches("[data-composer-tray]");
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-term-choices]") ? 300 : this.matches('[role="region"]') ? 606 : 0; });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? 400 : isPane(this) ? 600 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? 400 : 0; });
    const tray = document.body.appendChild(document.createElement("div"));
    tray.setAttribute("data-composer-tray", "");
    host = tray.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(PendingQuestionPanel, { message: asked(["A", "B", "C", "D", "E"]), askerName: "Wink", count: 1, onPick, onDismiss: vi.fn() })));
    const card = host.querySelector<HTMLElement>('[role="region"]')!;
    // 606 tall, 200 over: 406 = the card's own 62, five 22px lines, and 234 of scrolling rows
    expect(card.style.maxHeight).toBe("406px");
    expect(card.querySelector<HTMLElement>("[data-question-body]")!.style.minHeight).toBe("110px");
    const rows = card.querySelector<HTMLElement>("[data-choice-rows]")!;
    expect([rows.style.maxHeight, rows.style.overflowY]).toEqual(["234px", "auto"]);
    await act(async () => root!.unmount());
    root = undefined;
    tray.remove();
  });

  it("fits a phone card's new rows after a rotation swaps them for pills and back", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let phone = true;
    const changes = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ get matches() { return phone && query.includes("max-width"); }, media: query, addEventListener: (_: string, flip: () => void) => changes.add(flip), removeEventListener: (_: string, flip: () => void) => changes.delete(flip) }) as unknown as MediaQueryList);
    const rotate = (to: boolean) => act(async () => {
      phone = to;
      for (const flip of [...changes]) flip();
      window.dispatchEvent(new Event("resize"));
    });
    const isPane = (el: Element) => el.matches("[data-composer-tray]");
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-term-choices]") ? 300 : this.matches('[role="region"]') ? 606 : 0; });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? 400 : isPane(this) ? 600 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? 400 : 0; });
    const tray = document.body.appendChild(document.createElement("div"));
    tray.setAttribute("data-composer-tray", "");
    host = tray.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(PendingQuestionPanel, { message: asked(["A", "B", "C", "D", "E"]), askerName: "Wink", count: 1, onPick, onDismiss: vi.fn() })));
    const first = host.querySelector("[data-choice-rows]");
    await rotate(false);
    expect(host.querySelector("[data-choice-rows]")).toBeNull();
    await rotate(true);
    const rows = host.querySelector<HTMLElement>("[data-choice-rows]")!;
    expect(rows).not.toBe(first);
    expect(host.querySelector<HTMLElement>('[role="region"]')!.style.maxHeight).toBe("406px");
    expect([rows.style.maxHeight, rows.style.overflowY]).toEqual(["234px", "auto"]);
    await act(async () => root!.unmount());
    root = undefined;
    tray.remove();
  });

  it("keeps a squeezed desktop card's pills on the bot's own words when the chip would push them to scroll", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    screen(false);
    const isPane = (el: Element) => el.matches("[data-composer-tray]");
    // with the chip the three pills wrap to two rows (78); with the bot's words they fit one (34)
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-term-choices]") ? (this.hasAttribute("data-plain") ? 34 : 78) : this.matches('[role="region"]') ? 329 : 0; });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? 400 : isPane(this) ? 600 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? 400 : 0; });
    const tray = document.body.appendChild(document.createElement("div"));
    tray.setAttribute("data-composer-tray", "");
    host = tray.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(PendingQuestionPanel, { message: asked(["Ship it as is", "Beta first (my pick)", "Split the release"]), askerName: "Wink", count: 1, onPick, onDismiss: vi.fn() })));
    const card = host.querySelector<HTMLElement>('[role="region"]')!;
    // 329 tall, 200 over: 129 = the card's own 62, a 22px line of the question and the 34px row of pills
    expect(card.style.maxHeight).toBe("129px");
    const pills = card.querySelector<HTMLElement>("[data-term-choices]")!;
    expect(pills.hasAttribute("data-plain")).toBe(true);
    expect([pills.style.maxHeight, pills.style.overflowY]).toEqual(["", ""]);
    expect(card.querySelector("[data-choice]")?.getAttribute("data-choice")).toBe("Beta first (my pick)");
    await act(async () => root!.unmount());
    root = undefined;
    tray.remove();
  });

  it("keeps the keyboard on the same choice when a resize swaps the pills for rows and back", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let phone = false;
    const changes = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ get matches() { return phone && query.includes("max-width"); }, media: query, addEventListener: (_: string, flip: () => void) => changes.add(flip), removeEventListener: (_: string, flip: () => void) => changes.delete(flip) }) as unknown as MediaQueryList);
    const resize = (to: boolean) => act(async () => {
      phone = to;
      for (const flip of [...changes]) flip();
      window.dispatchEvent(new Event("resize"));
    });
    await render(asked(["Today (my pick)", "Wait"]));
    choices()[1].focus();
    await resize(true);
    expect(host!.querySelector("[data-choice-rows]")).not.toBeNull();
    expect(document.activeElement).toBe(choices()[1]);
    await resize(false);
    expect(host!.querySelector("[data-choice-rows]")).toBeNull();
    expect(document.activeElement).toBe(choices()[1]);
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("Wait");
  });

  it("keeps the keyboard on an older question's choice when a resize swaps its pills for rows", async () => {
    let phone = false;
    const changes = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ get matches() { return phone && query.includes("max-width"); }, media: query, addEventListener: (_: string, flip: () => void) => changes.add(flip), removeEventListener: (_: string, flip: () => void) => changes.delete(flip) }) as unknown as MediaQueryList);
    const older: Message = { ...asked(["Today (my pick)", "Wait"]), id: "q1" };
    const newer: Message = { ...asked(["Prod", "Staging"]), id: "q2", card: { ...asked(["Prod", "Staging"]).card!, subtitle: "Which environment?" } };
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(AskUserRecord, { message: older, transcript: [older, newer], askerName: "Wink", onPick })));
    choices()[1].focus();
    await act(async () => {
      phone = true;
      for (const flip of [...changes]) flip();
      window.dispatchEvent(new Event("resize"));
    });
    expect(host!.querySelector("[data-choice-rows]")).not.toBeNull();
    expect(document.activeElement).toBe(choices()[1]);
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("Wait");
  });
});
