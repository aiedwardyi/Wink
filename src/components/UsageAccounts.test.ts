// @vitest-environment happy-dom
// The engine header's account picker: passive inspection by name and number, keyed by id. The old paged account columns are now the desk's rows.
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { AccountPicker } from "./UsageAccounts";

const accounts = [
  { id: "acct-1", name: "Claude 1" },
  { id: "acct-2", name: "Claude 2" },
  { id: "acct-3", name: "Studio" },
  { id: "acct-4", name: "Claude 4" },
];
let root: Root;
let host: HTMLDivElement;
let picked: string[];
const picker = () => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
const items = () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
const openMenu = () => host.querySelector('[role="menu"]:not([data-closing])');
const stubMedia = (word?: string) => {
  const media = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: !!word && query.includes(word), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  onTestFinished(() => media.mockRestore());
};

function Harness({ list = accounts }: { list?: typeof accounts }) {
  const [viewed, setViewed] = useState("acct-1");
  return createElement("div", null,
    createElement(AccountPicker, { accounts: list, viewedId: viewed, select: (id: string) => { picked.push(id); setViewed(id); } }),
    createElement("button", { type: "button", "data-after": "" }, "After"));
}
async function render(list = accounts) {
  await act(async () => root.render(createElement(I18nProvider, null, createElement(Harness, { list }))));
}

beforeEach(() => {
  persistPreference("en");
  picked = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it("names accounts only and reports picks by id", async () => {
  await render();
  expect(picker().textContent).toBe("Claude 1");
  await act(async () => picker().click());
  expect(items().map((item) => item.textContent)).toEqual(["Claude 1", "Claude 2", "Studio", "Claude 4"]);
  expect(host.querySelector("[data-tile]")).toBeNull();
  expect(host.querySelector('[role="menu"] svg')).toBeNull();
  expect(items().map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
  await act(async () => items()[2]!.click());
  expect(picked).toEqual(["acct-3"]);
  expect(picker().textContent).toBe("Studio");
  expect(document.activeElement).toBe(picker());
});

it("tags Main in the list in English and Korean", async () => {
  const list = accounts.map((account) => ({ ...account, main: account.id === "acct-2" }));
  for (const [locale, main] of [["en", "Main"], ["ko", "기본"]] as const) {
    persistPreference(locale);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(list);
    await act(async () => picker().click());
    expect(items().map((item) => item.textContent)).toEqual(["Claude 1", `Claude 2${main}`, "Studio", "Claude 4"]);
    expect(items()[1]!.getAttribute("aria-label")).toBe(`Claude 2 ${main}`);
  }
});

it("supports menu arrow keys, Home, End, Escape, outside dismissal and focus return", async () => {
  await render();
  await act(async () => picker().click());
  expect(host.querySelector('[role="menu"]')!.id).toBe(picker().getAttribute("aria-controls"));
  expect(document.activeElement).toBe(items()[0]);
  await act(async () => items()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(document.activeElement).toBe(items()[1]);
  await act(async () => items()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
  expect(document.activeElement).toBe(items()[0]);
  await act(async () => items()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
  expect(document.activeElement).toBe(items()[3]);
  await act(async () => items()[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
  expect(document.activeElement).toBe(items()[0]);
  await act(async () => items()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
  expect(document.activeElement).toBe(items()[3]);
  await act(async () => items()[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(openMenu()).toBeNull();
  expect(document.activeElement).toBe(picker());
  await act(async () => picker().click());
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(openMenu()).toBeNull();
  expect(picked).toEqual([]);
});

it("closes an open menu when its trigger is pressed again", async () => {
  await render();
  await act(async () => picker().click());
  await act(async () => {
    picker().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    picker().focus();
  });
  expect(picker().getAttribute("aria-expanded")).toBe("true");
  await act(async () => picker().click());
  expect(picker().getAttribute("aria-expanded")).toBe("false");
  expect(openMenu()).toBeNull();
});

it.each([false, true])("closes once on a second full press of its trigger and scales only while no menu is mounted (reduced motion=%s)", async (reduce) => {
  vi.useFakeTimers();
  stubMedia(reduce ? "reduce" : undefined);
  await render();
  const box = picker().parentElement!;
  const scales = () => box.classList.contains("has-[>button:active]:scale-[0.97]");
  expect(scales()).toBe(true);
  await act(async () => picker().click());
  expect(picker().getAttribute("aria-expanded")).toBe("true");
  expect(scales()).toBe(false);
  const flips: (string | null)[] = [];
  const watch = new MutationObserver((records) => flips.push(...records.map((record) => record.oldValue)));
  watch.observe(picker(), { attributeFilter: ["aria-expanded"], attributeOldValue: true });
  const seen: string[] = [];
  for (const press of [
    () => picker().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    () => picker().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })),
    () => picker().focus(),
    () => picker().dispatchEvent(new PointerEvent("pointerup", { bubbles: true })),
    () => picker().dispatchEvent(new MouseEvent("mouseup", { bubbles: true })),
    () => picker().click(),
  ]) {
    await act(async () => { press(); });
    seen.push(`${picker().getAttribute("aria-expanded")}:${scales()}`);
  }
  expect(seen).toEqual(["true:false", "true:false", "true:false", "true:false", "true:false", `false:${reduce}`]);
  expect(openMenu()).toBeNull();
  expect(host.querySelector('[role="menu"]') === null).toBe(reduce);
  await act(async () => { vi.advanceTimersByTime(PRESENCE_EXIT_MS); });
  expect(host.querySelector('[role="menu"]')).toBeNull();
  expect(scales()).toBe(true);
  flips.push(...watch.takeRecords().map((record) => record.oldValue));
  watch.disconnect();
  expect(flips).toEqual(["true"]);
  expect(picker().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(picker());
});

it("keeps the menu open on blur without a related target", async () => {
  await render();
  await act(async () => picker().click());
  await act(async () => items()[0]!.blur());
  expect(document.activeElement).toBe(document.body);
  expect(picker().getAttribute("aria-expanded")).toBe("true");
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(picker().getAttribute("aria-expanded")).toBe("false");
});

it.each([false, true])("closes on Tab out of the menu with shift=%s", async (shift) => {
  await render();
  await act(async () => picker().click());
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true });
  await act(async () => items()[0]!.dispatchEvent(event));
  await act(async () => (shift ? picker() : host.querySelector<HTMLButtonElement>("[data-after]")!).focus());
  expect(event.defaultPrevented).toBe(false);
  expect(picker().getAttribute("aria-expanded")).toBe("false");
});

it("falls back to the first account when the viewed id is gone", async () => {
  await render(accounts.slice(1));
  expect(picker().textContent).toBe("Claude 2");
});

it("names the trigger for screen readers in Korean", async () => {
  persistPreference("ko");
  await render();
  expect(picker().getAttribute("aria-label")).toContain("Claude 1");
  expect(picker().getAttribute("aria-label")).not.toBe("Claude 1");
});

it("portals a settings field with its own label, icon and current check", async () => {
  await act(async () => root.render(createElement(AccountPicker, {
    accounts: [{ id: "one", name: "One", icon: createElement("img", { src: "/one.png", alt: "One" }) }, { id: "two", name: "Two" }],
    viewedId: "one", select: (id: string) => picked.push(id), field: true, label: "Who answers", className: "flex-1", triggerClassName: "bg-inset",
  })));
  expect(picker().getAttribute("aria-label")).toBe("Who answers");
  expect(document.getElementById(picker().getAttribute("aria-describedby")!)?.textContent).toBe("One");
  expect(picker().classList.contains("bg-inset")).toBe(true);
  await act(async () => picker().click());
  const menu = document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])')!;
  expect(menu.parentElement).toBe(document.body);
  expect(menu.getAttribute("aria-label")).toBe("Who answers");
  expect(menu.querySelector('[aria-checked="true"] img')).not.toBeNull();
  expect(menu.querySelector('[aria-checked="true"] svg.lucide-check')).not.toBeNull();
  await act(async () => menu.querySelectorAll<HTMLButtonElement>("button")[1]!.click());
  expect(picked).toEqual(["two"]);
  expect(document.activeElement).toBe(picker());
});

it("keeps an empty settings field disabled without adding a label", async () => {
  await act(async () => root.render(createElement(AccountPicker, {
    accounts: [], viewedId: "missing", select: (id: string) => picked.push(id), field: true, label: "Change model",
  })));
  expect(picker().disabled).toBe(true);
  expect(picker().textContent).toBe("");
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("returns field focus before Tab moves to the next control", async () => {
  await act(async () => root.render(createElement(AccountPicker, {
    accounts, viewedId: "acct-1", select: (id: string) => picked.push(id), field: true, label: "Change model",
  })));
  await act(async () => picker().click());
  const option = document.querySelector<HTMLButtonElement>('[role="menu"] [aria-checked="true"]')!;
  const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => option.dispatchEvent(event));
  expect(document.querySelector('[role="menu"]:not([data-closing])')).toBeNull();
  expect(document.activeElement).toBe(picker());
  expect(event.defaultPrevented).toBe(false);
  expect(picked).toEqual([]);
});

const starts = ["Every day", "Pull request opened", "Pull request checks finished", "Pull request comment or review"].map((name, i) => ({ id: `start-${i}`, name }));
const box = () => host.querySelector<HTMLButtonElement>('[role="combobox"]')!;
const list = () => document.querySelector<HTMLElement>('[role="listbox"]:not([data-closing])');
const lines = () => [...list()!.querySelectorAll<HTMLElement>('[role="option"]')];
const line = () => lines().findIndex((each) => each === document.activeElement);
let clock = 1000;
const press = async (key: string, { after = 100, ...init }: KeyboardEventInit & { after?: number } = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "timeStamp", { value: (clock += after) });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  return event;
};
async function renderList() {
  await act(async () => root.render(createElement("div", null,
    createElement(AccountPicker, { accounts: starts, viewedId: "start-0", select: (id: string) => picked.push(id), field: "combobox", label: "Start" }),
    createElement("button", { type: "button", "data-after": "", onClick: () => picked.push("after") }, "After"))));
}

it("reads to a screen reader as the browser list it replaces", async () => {
  await renderList();
  expect(box().getAttribute("aria-label")).toBe("Start");
  expect(box().textContent).toBe("Every day");
  expect(["aria-haspopup", "aria-expanded", "aria-describedby"].map((name) => box().getAttribute(name))).toEqual(["listbox", "false", null]);
  await act(async () => box().click());
  expect(box().getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(box().getAttribute("aria-controls")!)).toBe(list());
  expect(list()!.getAttribute("aria-label")).toBe("Start");
  expect(lines().map((each) => [each.textContent, each.getAttribute("aria-selected"), each.getAttribute("aria-checked")]))
    .toEqual(starts.map(({ name }, i) => [name, String(i === 0), null]));
});

it("jumps to a line by its letters, from the closed field too, and picks on Enter", async () => {
  await renderList();
  box().focus();
  await press("p");
  expect(line()).toBe(1);
  await press("p");
  await press("P", { shiftKey: true });
  expect(line()).toBe(3);
  await press("p");
  expect(line()).toBe(1);
  await press("p", { after: 1500 });
  expect(line()).toBe(2);
  for (const letter of "ull request co") expect((await press(letter)).defaultPrevented).toBe(true);
  expect(line()).toBe(3);
  await press("e", { after: 1500 });
  expect(line()).toBe(0);
  await press("z", { after: 1500 });
  expect((await press("p", { after: 1500, ctrlKey: true })).defaultPrevented).toBe(false);
  expect(line()).toBe(0);
  await press("p", { after: 1500 });
  expect(picked).toEqual([]);
  await press("Enter");
  expect(picked).toEqual(["start-1"]);
  expect(list()).toBeNull();
  expect(document.activeElement).toBe(box());
});

it.each([["Home", 0], ["End", 3], ["ArrowDown", 0], ["ArrowUp", 0]])("opens from the closed field on %s", async (key, at) => {
  await renderList();
  box().focus();
  expect((await press(key)).defaultPrevented).toBe(true);
  expect(line()).toBe(at);
});

it.each([["touch", []], ["mouse", ["after"]]])("closes on a %s press beside it, which reaches the page only from a mouse", async (pointerType, reached) => {
  await renderList();
  await act(async () => box().click());
  const after = host.querySelector<HTMLButtonElement>("[data-after]")!;
  const tap = () => act(async () => {
    for (const type of ["pointerdown", "pointerup"]) after.dispatchEvent(new PointerEvent(type, { pointerType, bubbles: true, cancelable: true }));
    after.click();
  });
  await tap();
  expect(list()).toBeNull();
  expect(picked).toEqual(reached);
  await tap();
  expect(picked).toEqual([...reached, "after"]);
});

it("opens inside a full-screen view, which draws nothing beside itself", async () => {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => host });
  onTestFinished(() => void Reflect.deleteProperty(document, "fullscreenElement"));
  await renderList();
  await act(async () => box().click());
  expect(host.contains(list())).toBe(true);
});

it("stands right above a field at the bottom, though its names wrap until it is as wide as the field", async () => {
  await renderList();
  for (const [name, value] of [["offsetWidth", 300], ["offsetHeight", 40]] as const) Object.defineProperty(box(), name, { configurable: true, value });
  box().getBoundingClientRect = () => new DOMRect(40, window.innerHeight - 60, 300, 40);
  const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.style.width === "300px" ? 160 : 180; });
  onTestFinished(() => tall.mockRestore());
  await act(async () => box().click());
  expect(list()!.style.top).toBe(`${window.innerHeight - 60 - 160 - 4}px`);
});

it("scrolls the page to all its lines as it opens there", async () => {
  const shown = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  onTestFinished(() => shown.mockRestore());
  await render();
  await act(async () => picker().click());
  expect(shown.mock.contexts).toEqual([openMenu()]);
});

async function renderPane(field: boolean | "combobox") {
  await act(async () => root.render(createElement("div", { "data-pane": "" }, createElement(AccountPicker, { accounts: starts, viewedId: "start-0", field, label: "Start" }))));
  const pane = host.querySelector<HTMLElement>("[data-pane]")!;
  const trigger = pane.querySelector("button")!;
  let top = 300;
  for (const [name, value] of [["offsetWidth", 300], ["offsetHeight", 40]] as const) Object.defineProperty(trigger, name, { configurable: true, value });
  trigger.getBoundingClientRect = () => new DOMRect(40, top, 300, 40);
  pane.getBoundingClientRect = () => new DOMRect(0, 100, 400, 600);
  const popup = () => document.querySelector<HTMLElement>('[role="listbox"]:not([data-closing]), [role="menu"]:not([data-closing])');
  return { trigger, popup, scrollTo: (next: number) => act(async () => { top = next; pane.dispatchEvent(new Event("scroll")); }) };
}

it.each(["combobox", true, false] as const)("travels with its field while the page scrolls, and closes once the field is out of sight (field=%s)", async (field) => {
  const { trigger, popup, scrollTo } = await renderPane(field);
  await act(async () => trigger.click());
  for (const top of [250, 61, 640, 300]) {
    await scrollTo(top);
    expect(popup()!.style.top).toBe(field ? `${top + 44}px` : "");
  }
  expect([...popup()!.classList]).toContain("overscroll-contain");
  await scrollTo(60);
  expect(popup()).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("keeps to its side of the field on the way, and turns only when that side runs out of room", async () => {
  const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
  onTestFinished(() => tall.mockRestore());
  const { trigger, popup, scrollTo } = await renderPane("combobox");
  await scrollTo(window.innerHeight - 60);
  await act(async () => trigger.click());
  expect(popup()!.style.top).toBe(`${window.innerHeight - 60 - 164}px`);
  for (const [top, at] of [[400, 236], [180, 16], [150, 194], [400, 444]]) {
    await scrollTo(top!);
    expect(popup()!.style.top).toBe(`${at}px`);
  }
});

it.each([[300, 300], [200, 248]])("hangs a %s px field's list %s px wide from its left edge, though a press still holds the field small", async (field, list) => {
  stubMedia("coarse");
  await renderList();
  for (const [name, value] of [["offsetWidth", field], ["offsetHeight", 40]] as const) Object.defineProperty(box(), name, { configurable: true, value });
  box().getBoundingClientRect = () => new DOMRect(40 + field * 0.015, 100.5, field * 0.97, 39);
  await act(async () => box().click());
  const { left, width, top } = document.querySelector<HTMLElement>('[role="listbox"]')!.style;
  expect([left, width, top]).toEqual(["40px", `${list}px`, "144px"]);
});
