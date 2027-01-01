// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { makeLine } from "../../shared/app-maker";
import { chatNeedsYou } from "./open-question";
import { beginStartFlow, endStartFlows, hasLanded, landStart, patchStartFlow, roomStartFlow, startFlow, startLanding, tickStartFlow, wroteHere } from "./start-flow";

afterEach(() => {
  vi.restoreAllMocks();
  endStartFlows();
  localStorage.clear();
});
/** The same browser after a restart. */
async function later() {
  vi.resetModules();
  return import("./start-flow");
}

it("remembers what was started, not what only this window showed", async () => {
  beginStartFlow("nova", "model");
  tickStartFlow("nova", "model");
  beginStartFlow("nova", "build", { after: "row-1", open: true, sign: "allow", asks: "sign-in" });
  expect(startFlow("nova")).toMatchObject({ open: true, sign: "allow", asks: "sign-in" });
  expect((await later()).startFlow("nova")).toEqual({ line: "build", done: ["model"], after: "row-1" });
});

it("changes nothing where no line was started", () => {
  patchStartFlow("nova", { open: true });
  expect(startFlow("nova")).toBeUndefined();
  tickStartFlow("nova", "duo");
  roomStartFlow("nova", "nova", "duo", { id: "r", threadId: "room" });
  expect(startFlow("room")).toBeUndefined();
  beginStartFlow("nova", "duo");
  const before = startFlow("nova");
  patchStartFlow("nova", { done: [] });
  expect(startFlow("nova")).toBe(before);
});

it.each([["blocked", ["getItem", "setItem", "removeItem"]], ["full", ["setItem"]]] as const)("goes on in this window when storage is %s", (_, calls) => {
  for (const call of calls) vi.spyOn(Storage.prototype, call).mockImplementation(() => { throw new DOMException("no", "SecurityError"); });
  expect(startFlow("nova")).toBeUndefined();
  beginStartFlow("nova", "build");
  tickStartFlow("nova", "build");
  expect(startFlow("nova")).toMatchObject({ done: ["build"] });
  endStartFlows();
  expect(startFlow("nova")).toBeUndefined();
});

it("knows the chat of the scanned code until a line starts there", async () => {
  landStart("nova");
  expect([hasLanded("nova"), hasLanded("mira"), startFlow("nova")]).toEqual([true, false, undefined]);
  expect((await later()).hasLanded("nova")).toBe(true);
  beginStartFlow("mira", "build");
  expect(hasLanded("nova")).toBe(true);
  beginStartFlow("nova", "build");
  expect(hasLanded("nova")).toBe(false);
  expect((await later()).hasLanded("nova")).toBe(false);
});

it("keeps a no in its chat after the page was closed for good, not where nobody saw the question", async () => {
  for (const chat of ["nova", "mira"]) landStart(chat);
  landStart("nova", "asked");
  for (const chat of ["nova", "mira"]) beginStartFlow(chat, "build");
  endStartFlows();
  expect((await later()).startLanding("nova")).toBe("no");
  expect(startLanding("mira")).toBeUndefined();
});

it("holds a no where storage takes nothing", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  landStart("nova", "no");
  expect(startLanding("nova")).toBe("no");
});

it("begins a line with nothing of the one before but the other ticks", () => {
  beginStartFlow("nova", "duo", { after: "row-1", open: true });
  roomStartFlow("nova", "nova", "duo", { id: "r", threadId: "room" });
  expect(startFlow("nova")).toMatchObject({ room: "r", open: true });
  wroteHere("nova", "own-line");
  expect(startFlow("nova")?.written).toEqual(["own-line"]);
  patchStartFlow("nova", { open: true });
  tickStartFlow("nova", "duo");
  tickStartFlow("nova", "model");
  beginStartFlow("nova", "duo", { after: "row-2" });
  expect(startFlow("nova")).toEqual({ line: "duo", done: ["model"], after: "row-2", open: true });
});

it("leaves an order only for another line, not for the six after a second scan", () => {
  beginStartFlow("nova", "build");
  patchStartFlow("nova", { sendId: "mine" });
  beginStartFlow("nova", undefined, { open: true });
  expect(startFlow("nova")?.left).toBeUndefined();
  patchStartFlow("nova", { sendId: "mine" });
  beginStartFlow("nova", "phone");
  expect(startFlow("nova")?.left).toEqual(["mine"]);
});

it("lets a chat glow for another screen's question, not while the code stands in it", () => {
  const messages: Message[] = [
    { id: "make", at: 1, role: "user", kind: "text", text: makeLine.en, sendId: "app-maker-phone-1" },
    { id: "asks", at: 2, parentId: "make", role: "bot", kind: "options", card: { title: "Q", subtitle: "What is your business called?", options: [], askUser: true, staysOpen: true } },
  ];
  const chat = { id: "nova", threadId: "nova", messages };
  expect(chatNeedsYou(chat)).toBe(true);
  beginStartFlow("nova", "phone", { after: "asks", sign: "scan" });
  expect(chatNeedsYou(chat)).toBe(false);
  expect(chatNeedsYou({ ...chat, threadId: "mira" })).toBe(true);
  beginStartFlow("nova", "model", { after: "asks" });
  expect(chatNeedsYou(chat)).toBe(true);
});

it("ends in every chat at once", async () => {
  beginStartFlow("nova", "friend");
  roomStartFlow("nova", "nova", "friend", { id: "r", threadId: "room" });
  expect(startFlow("room")).toEqual({ line: "friend", done: [], bot: "nova" });
  endStartFlows();
  expect(startFlow("nova")).toBeUndefined();
  expect(startFlow("room")).toBeUndefined();
  expect((await later()).startFlow("room")).toBeUndefined();
});

it.each(["{", "null", '{"nova":{"line":"unknown"}}', '{"nova":null}'])("reads %s as nothing started", (kept) => {
  localStorage.setItem("omb-start-flow", kept);
  expect(startFlow("nova")).toBeUndefined();
});
