// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { useSidebarLayout, type HeldSidebarLayout } from "./use-sidebar-layout";

let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function sidebar() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const panel = document.body.appendChild(document.createElement("aside"));
  const search = panel.appendChild(document.createElement("div"));
  search.dataset.sidebarSearch = "";
  const input = search.appendChild(document.createElement("input"));
  const list = panel.appendChild(document.createElement("div"));
  list.dataset.sidebarList = "";
  let reads = 0, draws = 0;
  const rows = Array.from({ length: 32 }, (_, i) => {
    const row = list.appendChild(document.createElement("button"));
    row.dataset.sidebarRow = "";
    row.dataset.sidebarRowId = i < 28 ? "b" + i : "g" + i;
    row.getBoundingClientRect = () => {
      reads++;
      return new DOMRect(0, 88 + 50 * i, 320, 50);
    };
    return row;
  });
  const order = {}, folded = new Set<string>();
  function Probe() {
    const aside = useRef(panel);
    const held = useRef<HeldSidebarLayout<string> | null>(null);
    useSidebarLayout(aside, held, "layout", "", "normal", folded, order, null);
    draws++;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(Probe)));
  const down = (target: HTMLElement, pointerId: number) => act(async () => {
    target.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId, bubbles: true }));
  });
  const up = (target: HTMLElement, pointerId: number) => act(async () => {
    target.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId, bubbles: true }));
    target.click();
  });
  const pinned = () => rows.filter((row) => row.style.height).length;
  return { input, row: rows[0], down, up, pinned, counts: () => ({ reads, redraws: draws - 1 }) };
}

it("skips conversation layout work when a phone user taps search", async () => {
  const { input, down, up, pinned, counts } = await sidebar();
  await down(input, 1);
  const held = pinned();
  await up(input, 1);
  expect({ held, ...counts() }).toEqual({ held: 0, reads: 0, redraws: 0 });
});

it("keeps a pressed conversation steady through another finger's search tap", async () => {
  const { input, row, down, up, pinned } = await sidebar();
  await down(row, 1);
  await down(input, 2);
  await up(input, 2);
  expect(pinned()).toBe(32);
  await up(row, 1);
  expect(pinned()).toBe(0);
});
