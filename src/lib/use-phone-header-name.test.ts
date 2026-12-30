// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePhoneHeaderNameFloor } from "./use-phone-header-name";

let root: Root;
let host: HTMLElement;
let available = 40;
let compactAvailable = 0;
let nameWidth = 120;
let phone = true;
let crowded: "cluster" | "child" | null = null;
let chipWidth = 132;
let toggleAt: number | null = null;

function Harness({ botName = "A long bot name", toggle = false, exact = false }: { botName?: string; toggle?: boolean; exact?: boolean }) {
  const cluster = useRef<HTMLDivElement>(null);
  const name = useRef<HTMLButtonElement>(null);
  usePhoneHeaderNameFloor(cluster, name, botName, false);
  return createElement("header", null,
    createElement("div", { ref: cluster, "data-cluster": true },
      createElement("button", { "data-avatar": true }),
      createElement("button", { ref: name, "data-name": true }, botName),
      exact && createElement("span", { "data-crown": true }),
    ),
    createElement("div", { "data-controls": true },
      exact && createElement("button", { "data-keep-going": true }),
      createElement("button", { "data-chip": true },
        createElement("span", { "data-model-label": true }, "Opus 5.5"),
        createElement("span", { "data-model-effort": true }, "Max"),
      ),
      toggle && createElement("button", { "data-toggle": true }),
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  available = 40;
  compactAvailable = 0;
  nameWidth = 120;
  phone = true;
  crowded = null;
  chipWidth = 132;
  toggleAt = null;
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const media = matchMedia(query);
    Object.defineProperty(media, "matches", { get: () => phone });
    return media;
  });
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    let left = 0;
    let width = 392;
    if (this.hasAttribute("data-name")) width = this.style.width === "max-content" ? nameWidth : Math.max(Math.min(64, nameWidth), Number.parseFloat(this.style.minWidth) || nameWidth);
    else if (this.hasAttribute("data-avatar")) width = 40;
    else if (this.hasAttribute("data-cluster")) width = 180;
    else if (this.hasAttribute("data-controls") || this.hasAttribute("data-chip")) {
      const overlaps = crowded === "cluster" && this.hasAttribute("data-controls") || crowded === "child" && this.hasAttribute("data-chip");
      const controls = this.hasAttribute("data-controls") ? this : this.parentElement;
      left = overlaps && !controls?.style.columnGap ? 150 : 260;
      width = this.hasAttribute("data-chip") ? chipWidth : 132;
      // With a toggle after it, a chip that may shrink ends 4px before the toggle; one pinned at max-content keeps its full width.
      if (toggleAt !== null && this.hasAttribute("data-chip") && this.style.minWidth !== "max-content") width = Math.max(Number.parseFloat(this.style.minWidth) || 0, toggleAt - 4 - left);
    }
    else if (this.hasAttribute("data-crown")) { left = 150; width = 14; }
    else if (this.hasAttribute("data-keep-going")) { left = 222; width = 30; }
    else if (this.hasAttribute("data-toggle")) { left = toggleAt ?? 362; width = 30; }
    else if (this.hasAttribute("data-model-label")) {
      const room = host.querySelector<HTMLElement>("[data-controls]")?.style.columnGap && compactAvailable ? compactAvailable : available;
      left = 392 - room;
      width = this.style.display === "none" ? 0 : this.style.minWidth === "max-content" ? 80 : Math.min(40, room);
    } else if (this.hasAttribute("data-model-effort")) { width = this.style.display === "none" ? 0 : 30; left = host.querySelector<HTMLElement>("[data-chip]")!.getBoundingClientRect().right - width; }
    return { x: left, y: 0, left, right: left + width, top: 0, bottom: 30, width, height: 30, toJSON() {} };
  });
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    const width = this.startContainer instanceof HTMLElement && this.startContainer.hasAttribute("data-name") ? nameWidth : 0;
    return { x: 0, y: 0, left: 0, right: width, top: 0, bottom: 30, width, height: 30, toJSON() {} } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-model-label") ? 80 : 0; });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-model-label") ? this.getBoundingClientRect().width : 0; });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("fits a phone header once until the space or its contents change", async () => {
  available = 100;
  await act(async () => root.render(createElement(Harness)));
  const box = vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockClear();
  for (const [paint] of vi.mocked(window.requestAnimationFrame).mock.calls.slice()) paint(0);
  expect(box).toHaveBeenCalledTimes(0);
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(box).toHaveBeenCalled();
});

it("keeps a positive model label width when only a truncated name fits", async () => {
  await act(async () => root.render(createElement(Harness)));
  const label = host.querySelector<HTMLElement>("[data-model-label]")!;
  expect(label.style.display).not.toBe("none");
  expect(label.style.textOverflow).toBe("ellipsis");
  expect(label.getBoundingClientRect().width).toBeGreaterThan(0);
});

it("shows the full short model name when the header has room", async () => {
  available = 100;
  await act(async () => root.render(createElement(Harness)));
  const label = host.querySelector<HTMLElement>("[data-model-label]")!;
  expect(label.style.display).not.toBe("none");
  expect(label.getBoundingClientRect().width).toBe(80);
  expect(host.querySelector("header")!.style.columnGap).toBe("");
  expect(host.querySelector<HTMLElement>("[data-controls]")!.style.columnGap).toBe("");
});

it("uses compact spacing before truncating the model beside a short bot name", async () => {
  nameWidth = 52;
  compactAvailable = 100;
  await act(async () => root.render(createElement(Harness, { botName: "Pokkey" })));
  const label = host.querySelector<HTMLElement>("[data-model-label]")!;
  expect(label.getBoundingClientRect().width).toBe(80);
  expect(label.style.textOverflow).toBe("clip");
  expect(host.querySelector<HTMLElement>("[data-name]")!.style.minWidth).toBe("52px");
});

it.each(["cluster", "child"] as const)("compacts an overlapping %s and restores spacing when it fits", async (overlap) => {
  crowded = overlap;
  await act(async () => root.render(createElement(Harness)));
  const header = host.querySelector("header")!;
  const controls = host.querySelector<HTMLElement>("[data-controls]")!;
  expect(header.style.columnGap).toBe("2px");
  expect(controls.style.columnGap).toBe("2px");
  expect(host.querySelector<HTMLElement>("[data-name]")!.style.minWidth).toBe("64px");
  expect(host.querySelector<HTMLElement>("[data-model-label]")!.getBoundingClientRect().width).toBeGreaterThan(0);
  crowded = null;
  available = 100;
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(header.style.columnGap).toBe("");
  expect(controls.style.columnGap).toBe("");
});

it("never writes a negative min-width when the chip is narrower than its label", async () => {
  chipWidth = 20;
  await act(async () => root.render(createElement(Harness)));
  expect(host.querySelector<HTMLElement>("[data-model-label]")!.style.textOverflow).toBe("ellipsis");
  expect(host.querySelector<HTMLElement>("[data-chip]")!.style.minWidth).toBe("max-content");
  expect(host.querySelector<HTMLElement>("[data-controls]")!.style.minWidth).toBe("");
});

it("keeps the model chip and its effort word clear of the side pane toggle", async () => {
  toggleAt = 330;
  available = 100;
  await act(async () => root.render(createElement(Harness, { toggle: true })));
  const chip = host.querySelector<HTMLElement>("[data-chip]")!.getBoundingClientRect();
  const toggle = host.querySelector<HTMLElement>("[data-toggle]")!.getBoundingClientRect();
  expect(chip.right).toBeLessThanOrEqual(toggle.left);
  expect(host.querySelector<HTMLElement>("[data-model-effort]")!.getBoundingClientRect().right).toBeLessThanOrEqual(toggle.left);
  expect(host.querySelector<HTMLElement>("[data-model-label]")!.style.textOverflow).toBe("ellipsis");
});

it("does not settle on a chip that spills under the toggle when the label itself fits", async () => {
  toggleAt = 330;
  available = 100;
  await act(async () => root.render(createElement(Harness, { toggle: true })));
  const chip = host.querySelector<HTMLElement>("[data-chip]")!.getBoundingClientRect();
  expect(chip.right).toBeLessThanOrEqual(host.querySelector<HTMLElement>("[data-toggle]")!.getBoundingClientRect().left);
});

it("keeps every control clear of the toggle for a chief with Agentic Mode on", async () => {
  toggleAt = 330;
  available = 100;
  await act(async () => root.render(createElement(Harness, { toggle: true, exact: true })));
  const rect = (selector: string) => host.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
  expect(rect("[data-crown]").right).toBeLessThanOrEqual(rect("[data-keep-going]").left);
  expect(rect("[data-keep-going]").right).toBeLessThanOrEqual(rect("[data-chip]").left);
  expect(rect("[data-chip]").right).toBeLessThanOrEqual(rect("[data-toggle]").left);
  expect(rect("[data-model-effort]").right).toBeLessThanOrEqual(rect("[data-toggle]").left);
});

it("leaves desktop sizing alone", async () => {
  phone = false;
  await act(async () => root.render(createElement(Harness)));
  for (const element of host.querySelectorAll<HTMLElement>("[data-name], [data-cluster], [data-chip], [data-model-label]")) {
    expect(element.getAttribute("style") ?? "").toBe("");
  }
});

it("clears phone fitting styles when the window becomes desktop width", async () => {
  await act(async () => root.render(createElement(Harness)));
  phone = false;
  await act(async () => window.dispatchEvent(new Event("resize")));
  for (const element of host.querySelectorAll<HTMLElement>("[data-name], [data-cluster], [data-controls], [data-chip], [data-model-label]")) {
    expect(element.getAttribute("style") ?? "").toBe("");
  }
});

it("refits the label when attention clears on the separate menu button", async () => {
  const menu = document.body.appendChild(document.createElement("button"));
  menu.dataset.phoneMenu = "";
  menu.className = "needs-you-glow";
  Object.defineProperty(menu, "getBoundingClientRect", { configurable: true, value: () => ({ x: 396, y: 0, left: 396, right: 426, top: 0, bottom: 30, width: 30, height: 30, toJSON() {} }) });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => computed(element));
  try {
    await act(async () => root.render(createElement(Harness)));
    expect(host.querySelector("header")!.getBoundingClientRect().width).toBe(392);
    const label = host.querySelector<HTMLElement>("[data-model-label]")!;
    expect(label.style.textOverflow).toBe("ellipsis");
    available = 100;
    await act(async () => {
      menu.classList.remove("needs-you-glow");
      await new Promise(done => setTimeout(done, 0));
    });
    expect(label.getBoundingClientRect().width).toBe(80);
    expect(label.style.textOverflow).toBe("clip");
  } finally {
    menu.remove();
  }
});
