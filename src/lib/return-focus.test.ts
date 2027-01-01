// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { holdFocus } from "./return-focus";

const add = <K extends keyof HTMLElementTagNameMap>(tag: K, into: Element = document.body) => into.appendChild(document.createElement(tag));
let touch = false;

beforeEach(() => {
  touch = false;
  vi.spyOn(window, "matchMedia").mockImplementation((media) => ({ matches: touch && media === "(pointer: coarse)", media }) as MediaQueryList);
});
afterEach(() => {
  (document.activeElement as HTMLElement).blur();
  document.body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function open() {
  const panel = add("div");
  const back = holdFocus(panel);
  const field = add("input", panel);
  field.focus();
  return { panel, field, back };
}
function composer() {
  const box = add("textarea");
  box.setAttribute("data-orbit-composer", "");
  return box;
}
// What a mouse press on a button leaves: the button has the cursor, marked by focus-ring.
function pressed(into?: Element) {
  const button = add("button", into);
  button.setAttribute("data-pointer-focused", "");
  button.focus();
  return button;
}

it.each(["input", "textarea"] as const)("gives the cursor back to the %s it came from", (tag) => {
  composer();
  const field = add(tag);
  field.focus();
  open().back();
  expect(document.activeElement === field).toBe(true);
});

it("goes past a clicked button and a menu that is gone to the field before them", () => {
  composer();
  const terminal = add("textarea");
  terminal.focus();
  pressed();
  const menu = add("div");
  pressed(menu);
  menu.setAttribute("inert", "");
  open().back();
  expect(document.activeElement === terminal).toBe(true);
});

it("goes back to a button reached by keyboard", () => {
  composer().focus();
  const button = add("button");
  button.focus();
  open().back();
  expect(document.activeElement === button).toBe(true);
});

it("looks past the window's own field that had the cursor first", () => {
  composer();
  const search = add("input");
  search.focus();
  const panel = add("div");
  add("input", panel).focus();
  holdFocus(panel)();
  expect(document.activeElement === search).toBe(true);
});

it.each(["removed", "disabled", "inert"])("gives it to the message box when the field is %s", (how) => {
  const box = composer();
  const field = add("input", add("div"));
  field.focus();
  const { back } = open();
  if (how === "removed") field.remove();
  else if (how === "disabled") field.disabled = true;
  else field.parentElement!.setAttribute("inert", "");
  back();
  expect(document.activeElement === box).toBe(true);
});

it("gives it to the message box after a press beside every field, never to the terminal left before", () => {
  const box = composer();
  const terminal = add("textarea");
  terminal.focus();
  terminal.blur();
  document.body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  open().back();
  expect(document.activeElement === box).toBe(true);
});

it("leaves the cursor where the person moved it meanwhile", () => {
  composer().focus();
  const { back } = open();
  const other = add("input");
  other.focus();
  back();
  expect(document.activeElement === other).toBe(true);
});

it("raises no phone keyboard that was not up", () => {
  touch = true;
  composer().focus();
  pressed();
  const { field, back } = open();
  field.blur();
  back();
  expect(document.activeElement === document.body).toBe(true);
});
