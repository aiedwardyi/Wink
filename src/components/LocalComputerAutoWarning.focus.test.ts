// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";

let host: HTMLDivElement;
let root: Root;
const onCancel = vi.fn();
const onConfirm = vi.fn();
// the settings panel passes fresh callbacks on every render
const show = () => act(async () => root.render(createElement(LocalComputerAutoWarning, { open: true, onCancel: () => onCancel(), onConfirm: () => onConfirm() })));
const button = (label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === label)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onCancel.mockClear();
  onConfirm.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens on Cancel, so a stray Enter never turns Auto on", async () => {
  await show();
  expect(document.activeElement).toBe(button("Cancel"));
  await act(async () => (document.activeElement as HTMLElement).click());
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

it("gives the focus back to the field it came from", async () => {
  const field = document.body.appendChild(document.createElement("input"));
  field.focus();
  await show();
  await act(async () => root.render(createElement(LocalComputerAutoWarning, { open: false, onCancel, onConfirm })));
  expect(document.activeElement === field).toBe(true);
  field.remove();
});

it("leaves the focus where the person moved it, and Escape cancels", async () => {
  await show();
  button("OK").focus();
  await show();
  expect(document.activeElement).toBe(button("OK"));
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
  expect(onCancel).toHaveBeenCalledTimes(1);
});
