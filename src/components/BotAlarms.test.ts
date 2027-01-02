import "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider, persistPreference } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { formatTime } from "@/state/store";
import { BotAlarms } from "./BotAlarms";

const here = dirname(fileURLToPath(import.meta.url));
let root: Root | undefined;
let host: HTMLDivElement;

function routine(partial: Partial<Routine>): Routine {
  return {
    id: "r1", name: "Morning brief", prompt: "brief me", botId: "atlas", runOn: "maus", enabled: true,
    schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
    durationMinutes: 10, nextRunAt: null, createdAt: 1, updatedAt: 1, ...partial,
  };
}

function render(routines: Routine[], locale: "en" | "ko" = "en", onDelete: (routineId: string) => void = () => undefined) {
  persistPreference(locale);
  applyLocale(locale);
  act(() => root!.render(createElement(I18nProvider, null, createElement(BotAlarms, { routines, onDelete }))));
}

const toggle = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]");
const start = () => host.querySelector<HTMLButtonElement>('form [role="combobox"]')!;
const lines = () => [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"]:not([data-closing]) [role="option"]')];
const press = (key: string) => {
  const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => void document.activeElement!.dispatchEvent(event));
  return event;
};
const time = () => host.querySelector<HTMLInputElement>('form input[role="combobox"]')!;
const openTimes = () => act(() => { time().focus(); time().click(); });
const chosen = () => lines().find((line) => line.getAttribute("aria-selected") === "true")?.textContent;
const write = (field: HTMLInputElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, text);
  for (const type of ["input", "change"]) field.dispatchEvent(new window.Event(type, { bubbles: true }));
});

// The button, not a submit event: only that way the browser checks the fields first.
async function save(form: HTMLFormElement) {
  form.querySelector("input")!.value = "Check";
  form.querySelector("textarea")!.value = "Read it";
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
}

async function savedTime(form: HTMLFormElement, onCreate: ReturnType<typeof vi.fn>) {
  await save(form);
  const { schedule, ...rest } = onCreate.mock.lastCall![0];
  expect(rest).toEqual({ name: "Check", prompt: "Read it" });
  expect(schedule).toEqual({ type: "daily", time: schedule.time, weekdays: [0, 1, 2, 3, 4, 5, 6] });
  return schedule.time;
}

function openForm(onCreate: Parameters<typeof BotAlarms>[0]["onCreate"], locale: "en" | "ko" = "en", botId?: string) {
  persistPreference(locale);
  applyLocale(locale);
  act(() => root!.render(createElement(I18nProvider, null, createElement(BotAlarms, { botId, routines: [], onDelete: vi.fn(), onCreate }))));
  act(() => toggle()!.click());
  act(() => host.querySelector<HTMLButtonElement>("button:not([aria-expanded])")!.click());
  return host.querySelector("form")!;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("FormData", window.FormData);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  persistPreference("en");
  applyLocale("en");
  vi.unstubAllGlobals();
});

describe("Alarms line in Bot details", () => {
  it("shows nothing when the bot has no routines", () => {
    render([]);
    expect(host.textContent).toBe("");
  });

  it("shows the count and opens the bot's routines on tap", () => {
    const at = new Date(2026, 10, 20, 15, 0).getTime();
    render([
      routine({}),
      routine({ id: "r2", name: "Standup", enabled: false, schedule: { type: "daily", time: "10:30", weekdays: [1, 3, 5] } }),
      routine({ id: "r3", name: "Dentist", schedule: { type: "once", at } }),
    ]);
    expect(toggle()!.textContent).toContain("Alarms");
    expect(toggle()!.textContent).toContain("3");
    expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("Morning brief");
    act(() => toggle()!.click());
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    const rows = [...host.querySelectorAll("[data-alarm]")].map((row) => row.textContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("Morning brief");
    expect(rows[0]).toContain("Every day");
    expect(rows[0]).toMatch(/9:00/);
    expect(rows[1]).toContain("Standup");
    expect(rows[1]).toContain("Mon, Wed, Fri");
    expect(rows[1]).toMatch(/10:30/);
    expect(rows[1]).toContain("Paused");
    expect(rows[0]).not.toContain("Paused");
    expect(rows[2]).toContain("Dentist");
    expect(rows[2]).toContain("Nov 20");
    expect(rows[2]).toMatch(/3:00/);
  });

  it.each([
    ["en", ["Every minute", "Every 45 minutes", "Every hour", "Every 2 hours · Mon, Fri"]],
    ["ko", ["1분마다", "45분마다", "1시간마다", "2시간마다 · 월, 금"]],
  ] as const)("says how often an interval runs in %s", (locale, words) => {
    const every = [0, 1, 2, 3, 4, 5, 6];
    render([[1, every], [45, every], [60, every], [120, [5, 1]]].map(([minutes, weekdays], i) =>
      routine({ id: `i${i}`, name: "Check", schedule: { type: "interval", minutes: minutes as number, weekdays: weekdays as number[] } })), locale);
    act(() => toggle()!.click());
    expect([...host.querySelectorAll("[data-alarm]")].map((row) => row.textContent)).toEqual(words.map((word) => `Check${word}`));
  });

  it("offers clock and pull request starts even before the first alarm", async () => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    const pick = (name: string) => {
      act(() => start().click());
      act(() => lines().find((line) => line.textContent === name)!.click());
      expect(start().textContent).toBe(name);
    };
    act(() => start().click());
    expect(lines().map((line) => line.textContent)).toEqual(["Every day", "Pull request opened", "Pull request checks finished", "Pull request comment or review"]);
    act(() => start().click());
    pick("Pull request checks finished");
    expect(form.textContent).toContain("from this PC's GitHub account don't start it");
    pick("Pull request opened");
    expect(form.textContent).not.toContain("GitHub account");
    pick("Pull request checks finished");
    form.querySelector("input")!.value = "Check";
    form.querySelector("textarea")!.value = "Explain failures";
    form.querySelector<HTMLInputElement>('[name="repo"]')!.value = "org/app";
    await act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    expect(onCreate).toHaveBeenCalledWith({ name: "Check", prompt: "Explain failures", schedule: { type: "github", event: "checks", repo: "org/app" } });
  });

  it.each([["refused", "a time"], ["refused", "a pull request"], ["left", "a time"], ["left", "a pull request"]])("opens a %s alarm again with %s as its start", async (how, what) => {
    const daily = what === "a time";
    const onCreate = vi.fn().mockRejectedValue(new Error("Try again"));
    const open = () => openForm(onCreate, "en", `${how} ${what}`);
    const form = open();
    const send = () => act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    write(form.querySelector("input")!, "Check");
    if (daily) {
      act(() => time().focus());
      write(time(), "17:45");
      act(() => time().blur());
    } else {
      act(() => start().click());
      act(() => lines().find((line) => line.textContent === "Pull request checks finished")!.click());
      write(form.querySelector<HTMLInputElement>('[name="repo"]')!, "org/app");
    }
    form.querySelector("textarea")!.value = "Read it";
    act(() => void form.querySelector("textarea")!.dispatchEvent(new window.Event("input", { bubbles: true })));
    if (how === "refused") await send();
    act(() => root!.unmount());
    root = createRoot(host);
    open();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(how === "refused" ? "Try again" : undefined);
    await send();
    expect(onCreate).toHaveBeenCalledTimes(how === "refused" ? 2 : 1);
    for (const [sent] of onCreate.mock.calls) expect(sent).toEqual({ name: "Check", prompt: "Read it",
      schedule: daily ? { type: "daily", time: "17:45", weekdays: [0, 1, 2, 3, 4, 5, 6] } : { type: "github", event: "checks", repo: "org/app" } });
  });

  it("keeps the time and the repository while the start goes back and forth", () => {
    const form = openForm(vi.fn());
    const pick = (name: string) => {
      act(() => start().click());
      act(() => lines().find((line) => line.textContent === name)!.click());
    };
    act(() => time().focus());
    write(time(), "17:45");
    act(() => time().blur());
    pick("Pull request opened");
    write(form.querySelector<HTMLInputElement>('[name="repo"]')!, "org/app");
    pick("Every day");
    expect(new window.FormData(form).get("time")).toBe("17:45");
    pick("Pull request comment or review");
    expect(new window.FormData(form).get("repo")).toBe("org/app");
  });

  it.each([["en", "Start"], ["ko", "시작 조건"]] as const)("saves the start picked by keyboard in %s", async (locale, label) => {
    const onCreate = vi.fn();
    const form = openForm(onCreate, locale);
    expect(start().getAttribute("aria-label")).toBe(label);
    start().focus();
    press("End");
    press("Enter");
    expect(form.querySelector('[name="time"]')).toBeNull();
    form.querySelector("input")!.value = "Check";
    form.querySelector("textarea")!.value = "Read it";
    form.querySelector<HTMLInputElement>('[name="repo"]')!.value = "org/app";
    await act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    expect(onCreate).toHaveBeenCalledWith({ name: "Check", prompt: "Read it", schedule: { type: "github", event: "comment", repo: "org/app" } });
  });

  it("closes only the list on Escape, not the form or the panel around it", () => {
    const panel = vi.fn();
    const form = openForm(vi.fn());
    form.querySelector("input")!.value = "Check";
    window.addEventListener("keydown", panel);
    try {
      act(() => start().click());
      press("Escape");
      expect(lines()).toEqual([]);
      expect(panel).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(start());
      expect(host.querySelector("form input")).toHaveProperty("value", "Check");
      press("Escape");
      expect(panel).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", panel);
    }
  });

  it("scrolls each part that opens into view once it is full height, and nothing when it closes", () => {
    const shown: Element[] = [];
    const spy = vi.spyOn(window.Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { shown.push(this); });
    const unfolded = () => act(() => void host.querySelector("[data-fold]")!.dispatchEvent(Object.assign(new window.Event("animationend", { bubbles: true }), { animationName: "fold-open" }) as unknown as Event));
    try {
      act(() => root!.render(createElement(I18nProvider, null, createElement(BotAlarms, { routines: [routine({})], onDelete: vi.fn(), onCreate: vi.fn() }))));
      act(() => toggle()!.click());
      expect(shown).toEqual([]);
      unfolded();
      expect(shown.splice(0)).toEqual([host.firstElementChild]);
      act(() => [...host.querySelectorAll<HTMLButtonElement>("button")].at(-1)!.click());
      const form = host.querySelector("form");
      expect(shown.splice(0)).toEqual([form]);
      act(() => start().click());
      act(() => lines()[2].click());
      expect(shown.splice(0)).toEqual([form]);
      act(() => toggle()!.click());
      expect(shown).toEqual([]);
      act(() => toggle()!.click());
      expect(shown).toEqual([]);
      unfolded();
      expect(shown).toEqual([host.firstElementChild]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([["en", "Every day"], ["ko", "매일"]] as const)("reads the time as the app writes it in %s, over the day in quarter hours", async (locale, label) => {
    const onCreate = vi.fn();
    const form = openForm(onCreate, locale);
    const nine = formatTime(new Date(2026, 0, 4, 9).getTime(), locale);
    expect(time().value).toBe(nine);
    expect(time().getAttribute("aria-label")).toBe(label);
    openTimes();
    expect(lines()).toHaveLength(96);
    expect(chosen()).toBe(nine);
    expect(await savedTime(form, onCreate)).toBe("09:00");
  });

  it.each([
    ["7:40", "07:40"], ["740", "07:40"], ["7:40 pm", "19:40"], ["19:40", "19:40"], ["오후 7:40", "19:40"],
    ["7:4", "07:04"], ["7:5 pm", "19:05"], ["오후 7시 5분", "19:05"],
  ])("takes %s on Enter and on leaving the field", async (text, at) => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    const reads = formatTime(new Date(`2026-01-04T${at}`).getTime(), "en");
    openTimes();
    write(time(), text);
    expect(time().value).toBe(text);
    expect(press("Enter").defaultPrevented).toBe(true);
    expect(lines()).toEqual([]);
    expect(time().value).toBe(reads);
    expect(press("Enter").defaultPrevented).toBe(false);
    openTimes();
    expect(lines()).toHaveLength(97);
    expect(chosen()).toBe(reads);
    expect(await savedTime(form, onCreate)).toBe(at);
    act(() => host.querySelector<HTMLButtonElement>("button:not([aria-expanded])")!.click());
    act(() => time().focus());
    write(time(), text);
    act(() => time().blur());
    expect(time().value).toBe(reads);
  });

  it("saves the time that stands in the field, also before the field is left", async () => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    act(() => time().focus());
    write(time(), "7:40");
    expect(await savedTime(form, onCreate)).toBe("07:40");
  });

  it.each(["7:", "7.5", "24:00", "25:00", "7:60", "soon", ""])("keeps %j in the field and saves nothing until a time stands there", async (text) => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    act(() => time().focus());
    write(time(), "8:10");
    press("Enter");
    expect(time().getAttribute("aria-invalid")).toBeNull();
    write(time(), text);
    act(() => time().blur());
    expect(time().value).toBe(text);
    expect(time().getAttribute("aria-invalid")).toBe("true");
    await save(form);
    expect(onCreate).not.toHaveBeenCalled();
    expect(time().value).toBe(text);
    act(() => time().focus());
    write(time(), "7:5 pm");
    expect(time().getAttribute("aria-invalid")).toBeNull();
    act(() => time().blur());
    expect(await savedTime(form, onCreate)).toBe("19:05");
  });

  it("closes the list on Enter over an unreadable text, and leaves the next Enter to the form", () => {
    openForm(vi.fn());
    openTimes();
    write(time(), "soon");
    expect(press("Enter").defaultPrevented).toBe(true);
    expect(lines()).toEqual([]);
    expect(document.activeElement).toBe(time());
    expect(time().value).toBe("soon");
    expect(press("Enter").defaultPrevented).toBe(false);
    expect(time().value).toBe("soon");
  });

  it("ends an unreadable text with a line of the list, or with Escape from the field and from the list", async () => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    const well = (reads: RegExp) => {
      expect(lines()).toEqual([]);
      expect(time().value).toMatch(reads);
      expect(time().getAttribute("aria-invalid")).toBeNull();
    };
    const mistype = () => {
      act(() => time().focus());
      write(time(), "soon");
      act(() => time().blur());
      openTimes();
      expect(time().value).toBe("soon");
      expect(chosen()).toMatch(/^9:00\sAM$/);
    };
    mistype();
    press("Escape");
    well(/^9:00\sAM$/);
    mistype();
    press("ArrowDown");
    expect(document.activeElement).toBe(lines()[37]);
    expect(time().value).toBe("soon");
    press("Escape");
    well(/^9:00\sAM$/);
    mistype();
    act(() => lines()[36].click());
    well(/^9:00\sAM$/);
    mistype();
    act(() => lines()[37].click());
    well(/^9:15\sAM$/);
    expect(await savedTime(form, onCreate)).toBe("09:15");
  });

  it("opens with the time in the middle and follows what is typed, but stays put while that reads as none", () => {
    const sizes = [
      vi.spyOn(window.HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) { return lines().findIndex((line) => line === this) * 40; }),
      vi.spyOn(window.HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40),
      vi.spyOn(window.HTMLElement.prototype, "clientHeight", "get").mockReturnValue(280),
    ];
    try {
      openForm(vi.fn());
      openTimes();
      const list = lines()[0].parentElement!;
      expect(list.scrollTop).toBe(36 * 40 - 120);
      for (const [text, line] of [["7", 28], ["7:", 28], ["7:4", 29], ["7:40", 31]] as const) {
        write(time(), text);
        expect(list.scrollTop).toBe(line * 40 - 120);
      }
    } finally {
      for (const size of sizes) size.mockRestore();
    }
  });

  it("walks the times by keyboard, and types again from inside the list", async () => {
    const onCreate = vi.fn();
    const form = openForm(onCreate);
    act(() => time().focus());
    press("ArrowDown");
    expect(chosen()).toMatch(/^9:00\sAM$/);
    expect(document.activeElement).toBe(time());
    press("ArrowDown");
    expect(document.activeElement!.textContent).toMatch(/^9:15\sAM$/);
    press("End");
    expect(document.activeElement).toBe(lines().at(-1));
    press("Home");
    expect(document.activeElement).toBe(lines()[0]);
    press("1");
    expect(document.activeElement).toBe(time());
    write(time(), "10:05");
    press("ArrowUp");
    expect(document.activeElement!.textContent).toMatch(/^10:00\sAM$/);
    press("ArrowDown");
    expect(document.activeElement!.textContent).toMatch(/^10:05\sAM$/);
    press("ArrowDown");
    press("Enter");
    expect(lines()).toEqual([]);
    expect(document.activeElement).toBe(time());
    expect(await savedTime(form, onCreate)).toBe("10:15");
  });

  it("drops typed text on Escape and closes only the time list", () => {
    const panel = vi.fn();
    openForm(vi.fn());
    window.addEventListener("keydown", panel);
    try {
      openTimes();
      write(time(), "7:40");
      press("Escape");
      expect(lines()).toEqual([]);
      expect(time().value).toMatch(/^9:00\sAM$/);
      write(time(), "7:40");
      press("Escape");
      expect(time().value).toMatch(/^9:00\sAM$/);
      expect(panel).not.toHaveBeenCalled();
      press("Escape");
      expect(panel).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", panel);
    }
  });

  describe("alarm time on a touch screen", () => {
    const field = () => host.querySelector<HTMLButtonElement>('form button[aria-haspopup="dialog"]')!;
    const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const open = () => {
      expect(field()).toBeTruthy();
      act(() => field().click());
      return [...sheet()!.querySelectorAll<HTMLElement>('[role="spinbutton"]')];
    };
    const done = () => act(() => [...sheet()!.querySelectorAll("button")].at(-1)!.click());
    const values = () => [...sheet()!.querySelectorAll('[role="spinbutton"]')].map(wheel => wheel.getAttribute("aria-valuetext"));
    const finger = (target: Element, type: string, y: number, x = 0) => act(() => void target.dispatchEvent(new window.PointerEvent(type, {
      bubbles: true, pointerType: "touch", isPrimary: true, pointerId: 1, clientY: y, clientX: x,
    })));
    const phone = (region = "en-US") => {
      const media = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation(query => media(query.includes("coarse") ? "all" : query));
      const clock = new Intl.DateTimeFormat(region, { hour: "numeric" });
      vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(clock.resolvedOptions());
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it("opens Wink's time wheels without a native time field", () => {
      phone();
      const form = openForm(vi.fn());
      expect(form.querySelector('input[type="time"]')).toBeNull();
      expect(field().getAttribute("aria-label")).toMatch(/Every day.*9:00\sAM/);
      const wheels = open();
      expect(wheels.map(wheel => wheel.getAttribute("aria-label"))).toEqual(["Hour", "Minute", "AM/PM"]);
      expect(values()).toEqual(["9", "00", "AM"]);
      expect(document.activeElement).toBe(wheels[0]);
    });

    it("takes an exact minute only on Done, then saves the same daily schedule", async () => {
      phone();
      const onCreate = vi.fn();
      const form = openForm(onCreate);
      const [hour, minute, period] = open();
      hour.focus();
      press("ArrowDown");
      press("ArrowDown");
      minute.focus();
      press("PageUp");
      period.focus();
      press("ArrowUp");
      expect(values()).toEqual(["7", "05", "PM"]);
      expect(new window.FormData(form).get("time")).toBe("09:00");
      done();
      expect(document.activeElement).toBe(field());
      expect(field().textContent).toMatch(/^7:05\sPM$/);
      expect(onCreate).not.toHaveBeenCalled();
      open();
      expect(values()).toEqual(["7", "05", "PM"]);
      press("ArrowUp");
      press("Escape");
      expect(sheet()).toBeNull();
      expect(await savedTime(form, onCreate)).toBe("19:05");
    });

    it("uses the phone's 24-hour clock with Korean labels, including midnight", async () => {
      phone("en-GB");
      const onCreate = vi.fn();
      const form = openForm(onCreate, "ko");
      expect(field()?.textContent).toBe("09:00");
      const wheels = open();
      expect(wheels.map(wheel => wheel.getAttribute("aria-label"))).toEqual(["시", "분"]);
      press("End");
      wheels[1].focus();
      press("End");
      expect(values()).toEqual(["23", "59"]);
      done();
      expect(field().textContent).toBe("23:59");
      const [hour, minute] = open();
      hour.focus();
      press("ArrowUp");
      minute.focus();
      press("ArrowUp");
      done();
      expect(await savedTime(form, onCreate)).toBe("00:00");
    });

    it("stops at the nearest minute when the finger lifts and ignores later moves", async () => {
      phone();
      const onCreate = vi.fn();
      const form = openForm(onCreate);
      const [, minute] = open();
      finger(minute, "pointerdown", 500);
      finger(minute, "pointermove", 417);
      expect(values()[1]).toBe("02");
      finger(minute, "pointerup", 372);
      finger(minute, "pointermove", 100);
      expect(values()[1]).toBe("03");
      done();
      expect(await savedTime(form, onCreate)).toBe("09:03");
    });

    it("ignores a tap on empty space past PM and takes a tap on PM", () => {
      phone();
      openForm(vi.fn());
      const [, , period] = open();
      const tap = (row: Element) => {
        finger(row, "pointerdown", 500);
        finger(period, "pointerup", 500);
      };
      tap(period.lastElementChild!);
      expect(values()[2]).toBe("AM");
      tap([...period.children].find(row => row.textContent === "PM")!);
      expect(values()[2]).toBe("PM");
    });

    it("does not take a sideways swipe for a tap or a turn", () => {
      phone();
      openForm(vi.fn());
      const [, minute] = open();
      const next = [...minute.children].find(row => row.textContent === "01")!;
      for (const y of [500, 470]) {
        finger(next, "pointerdown", 500);
        finger(minute, "pointermove", y, 60);
        finger(minute, "pointerup", y, 120);
        expect(values()[1]).toBe("00");
      }
    });

    it.each([false, true])("ends an active drag when dismissed, immediate reopen %s", (reopen) => {
      phone();
      openForm(vi.fn());
      const [, minute] = open();
      finger(minute, "pointerdown", 500);
      finger(minute, "pointermove", 412);
      expect(values()[1]).toBe("02");
      press("Escape");
      if (reopen) open();
      finger(minute, "pointermove", 368);
      finger(minute, "pointerup", 368);
      if (reopen) expect(values()[1]).toBe("00");
      else expect(sheet()).toBeNull();
    });

    it("keeps the browser from swallowing the tap after a fast swipe", () => {
      phone();
      openForm(vi.fn());
      const [, minute] = open();
      const move = new window.Event("touchmove", { bubbles: true, cancelable: true });
      minute.dispatchEvent(move);
      expect(move.defaultPrevented).toBe(true);
    });

    it.each([["Home", "오전", "00:00"], ["End", "오후", "12:00"]])("names the Korean period at %s and saves twelve correctly", async (key, name, time) => {
      phone();
      const onCreate = vi.fn();
      const form = openForm(onCreate, "ko");
      const [period, hour] = open();
      period.focus();
      press(key);
      hour.focus();
      press("End");
      expect(values()).toEqual([name, "12", "00"]);
      expect(period.getAttribute("aria-description")).toBe(name);
      done();
      expect(await savedTime(form, onCreate)).toBe(time);
    });

    it("drops each draft on Back, an outside tap or Close, even on a quick reopen", () => {
      phone();
      openForm(vi.fn());
      let back: (() => void) | undefined;
      const record = (event: WindowEventMap["orbit:back-layer"]) => { back = event.detail.close; };
      window.addEventListener("orbit:back-layer", record);
      try {
        for (const dismiss of [() => back!(), () => sheet()!.parentElement!.click(), () => sheet()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click()]) {
          open();
          expect(values()).toEqual(["9", "00", "AM"]);
          press("End");
          expect(values()[0]).toBe("12");
          act(dismiss);
          expect(sheet()).toBeNull();
          expect(back).toBeUndefined();
          expect(document.activeElement).toBe(field());
          expect(field().textContent).toMatch(/^9:00\sAM$/);
        }
      } finally {
        window.removeEventListener("orbit:back-layer", record);
      }
    });
  });

  it.each([
    ["missing", "isn't installed"], ["signin", "isn't signed in"], ["slow", "slow down"],
    ["unread", "Can't read"], ["device", "Delete it and add it again here"], ["elsewhere", "remove that PC under Devices"],
  ] as const)("says in one sentence why a GitHub start is %s", (githubError, sentence) => {
    render([routine({ schedule: { type: "github", repo: "org/app", event: "comment" }, githubError })]);
    act(() => toggle()!.click());
    expect(host.textContent).toContain("org/app");
    expect(host.textContent).toContain(sentence);
  });

  it("leaves out a bot's self-set wakes", () => {
    render([routine({}), routine({ id: "w1", name: "Wake", wake: true, schedule: { type: "once", at: Date.now() + 60_000 } })]);
    expect(toggle()!.textContent).toContain("1");
    act(() => toggle()!.click());
    expect([...host.querySelectorAll("[data-alarm]")].map((row) => row.textContent)).toEqual([expect.stringContaining("Morning brief")]);
    render([routine({ id: "w1", name: "Wake", wake: true, schedule: { type: "once", at: Date.now() + 60_000 } })]);
    expect(host.textContent).toBe("");
  });

  it("speaks Korean", () => {
    render([routine({ enabled: false })], "ko");
    expect(toggle()!.textContent).toContain("알람");
    act(() => toggle()!.click());
    const row = host.querySelector("[data-alarm]")!.textContent!;
    expect(row).toContain("매일");
    expect(row).toContain("일시 중지됨");
  });

  it("deletes a routine from its trash button, no confirm step", () => {
    const onDelete = vi.fn();
    render([routine({}), routine({ id: "r2", name: "Standup" })], "en", onDelete);
    act(() => toggle()!.click());
    const trash = host.querySelectorAll<HTMLButtonElement>("[data-alarm] button");
    expect(trash).toHaveLength(2);
    expect(trash[1].getAttribute("aria-label")).toBe("Delete Standup");
    act(() => trash[1].click());
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("r2");
  });

  it("ignores another click on a trash button until its delete settles", async () => {
    let settle!: () => void;
    const onDelete = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    render([routine({})], "en", onDelete);
    act(() => toggle()!.click());
    const trash = host.querySelector<HTMLButtonElement>("[data-alarm] button")!;
    act(() => { trash.click(); trash.click(); });
    expect(onDelete).toHaveBeenCalledOnce();
    await act(async () => settle());
    act(() => trash.click());
    expect(onDelete).toHaveBeenCalledTimes(2);
  });

  it("reveals the trash on hover and focus, always on touch", () => {
    render([routine({})]);
    act(() => toggle()!.click());
    const cls = host.querySelector("[data-alarm] button")!.className;
    expect(cls).toContain("opacity-0");
    expect(cls).toContain("group-hover:opacity-100");
    expect(cls).toContain("focus-visible:opacity-100");
    expect(cls).toContain("pointer-coarse:opacity-100");
  });

  it("is fed from this bot's routines in Bot details, with no sidebar entry", () => {
    const panel = readFileSync(join(here, "SettingsPanel.tsx"), "utf8");
    expect(panel).toContain("routines={state.routines.filter((each) => each.botId === bot.id)}");
    expect(panel).toContain("`/api/routines/${routineId}`, { method: \"DELETE\" }");
    expect(readFileSync(join(here, "Sidebar.tsx"), "utf8")).not.toMatch(/BotAlarms|bot\.alarms/);
  });
});
