// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, Group, Message } from "@/state/store";
import type { RoomJoin } from "@/state/store-types";

const storeState = vi.hoisted(() => ({ bots: [], instances: [], config: {} }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({ state: storeState, dispatch: () => undefined }),
    useStoreDispatch: () => () => undefined,
  };
});

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { forgetTranslations } from "@/lib/room-translate";
import { closeShow, groupTabKind, lastShown } from "@/lib/show-pane";
import { friendHelloId } from "../../shared/visitors";
import { bubbleBot } from "./ChatBubble";
import { Transcript } from "./GroupView";

const here = dirname(fileURLToPath(import.meta.url));
const groupView = readFileSync(join(here, "GroupView.tsx"), "utf8");

const day = Date.UTC(2026, 10, 12, 3);
const mine: Message = { id: "u1", role: "user", kind: "text", at: day, text: "Morning", author: { kind: "host", id: "host", name: "Host" }, roomEntryId: "e1" };
const theirs: Message = { id: "u2", role: "user", kind: "text", at: day + 60_000, text: "Hi all", author: { kind: "person", id: "p1", name: "Seo-yeon Park" }, roomEntryId: "e2" };
const group = { id: "room-1", name: "Room", threadId: "t1", memberIds: [], messages: [], hosted: { roomId: "r1" } } as unknown as Group;

let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  forgetTranslations();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root?.unmount());
  root = null;
  applyLocale("en");
  localStorage.clear();
  document.body.innerHTML = "";
});

async function show(messages: Message[], joins?: RoomJoin[], readOnly = false, onMessageMenu: () => void = () => undefined) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(Transcript, {
    group, members: [], messages, transcript: messages, streamingMessage: null, dock: null, onReply: () => undefined, onMessageMenu, workers: [], joins, readOnly,
  }))));
  return host;
}

describe("people in a shared group's chat", () => {
  it("keeps both invite choices after copying the current short link and opening Members", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const shortUrl = "https://wink.test/team";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.endsWith("/guest-link") ? { url: "https://wink.test/long", shortUrl, guests: [] } : {})));
    const hello: Message = { id: "b1", role: "bot", kind: "text", at: day, text: "We're in!", from: { botId: "bot-1", name: "Mira", color: "blue" }, roomEntryId: friendHelloId("r1") };
    group.visitors = { since: 1, here: 0 };
    try {
      const host = await show([hello, { ...hello, id: "b2", roomEntryId: "other" }]);
      const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".orbit-question-card button")];
      expect(buttons()).toHaveLength(2);
      expect(host.querySelector('[data-mid="b2"] .orbit-question-card')).toBeNull();
      await act(async () => buttons()[0].click());
      expect(writeText).toHaveBeenCalledWith(shortUrl);
      await act(async () => buttons()[1].click());
      expect(groupTabKind(group.threadId)).toBe("people");
      expect(buttons().map(button => button.disabled)).toEqual([false, false]);
    } finally {
      delete group.visitors;
      closeShow();
    }
  });

  it("marks a teammate's bubble as a peer and counts joined room rows from the room in Modal", async () => {
    const host = await show([{ ...theirs, id: "m-peer", text: "Hello from teammate" }]);
    expect.soft(host.querySelector('[data-mid="m-peer"] [data-orbit-message]')?.getAttribute("data-orbit-message")).toBe("peer");
    const css = readFileSync(join(here, "../skins/tool-skins.css"), "utf8");
    const modal = css.slice(css.indexOf('@scope ([data-skin="modal"])'));
    expect.soft(modal).toMatch(/main\s*\{[\s\S]*?counter-reset:\s*modal-line/);
    expect.soft(modal).toContain("[data-team-room-row]");
  });

  it("shows a teammate's line on the left under their name, never as you", async () => {
    const host = await show([mine, theirs]);
    const rows = [...host.querySelectorAll<HTMLElement>("[data-orbit-message]")];
    expect(rows[0]!.className).toContain("items-end");
    expect(rows[1]!.className).toContain("items-start");
    expect(rows[1]!.querySelector("[data-orbit-message-content]")!.className).not.toContain("bg-bubble-user");
    expect(host.querySelector('[data-mid="u2"]')!.textContent).toContain("Seo-yeon Park");
    expect(host.querySelector('[data-mid="u1"]')!.textContent).not.toContain("Host");
  });

  it("shows a teammate's picture and file the way the room does", async () => {
    const files = [{ id: "f1", name: "board.png", type: "image/png", bytes: 10 }, { id: "f2", name: "plan.pdf", type: "application/pdf", bytes: 20 }];
    const host = await show([{ ...theirs, text: "", roomFiles: files }]);
    const row = host.querySelector('[data-mid="u2"]')!;
    expect(row.querySelector("img[alt='board.png']")?.getAttribute("src")).toBe("/api/rooms/r1/files/f1/preview");
    await act(async () => row.querySelector<HTMLButtonElement>("[data-room-file]")!.click());
    expect(lastShown("t1")).toStrictEqual({ threadId: "t1", path: "plan.pdf", kind: "pdf", src: "/api/rooms/r1/files/f2" });
  });

  it("opens a file a bot named without a folder from its own workspace when the group has none", async () => {
    vi.stubGlobal("ogb", {});
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const bot = { id: "b1", name: "Wink", threadId: "tb", cwd: null, workspaceDir: "C:\\bots\\b1", messages: [] } as unknown as Bot;
    expect(bubbleBot(bot).botFolder).toBe("C:\\bots\\b1");
    const answer: Message = { id: "a1", role: "bot", kind: "text", at: day, text: "See [the plan](trip/plan.md) now", from: { botId: "b1", name: "Wink" } } as Message;
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(Transcript, {
      group: { ...group, pinnedCwd: null } as Group, members: [bot], messages: [answer], transcript: [answer], streamingMessage: null, dock: null, onReply: () => undefined, onMessageMenu: () => undefined, workers: [],
    }))));
    expect(host.querySelector("[data-file-link]")?.getAttribute("title")).toBe("C:\\bots\\b1\\trip\\plan.md");
  });

  it("names a teammate on a reaction, not as a bot", async () => {
    const host = await show([{ ...mine, reactions: [{ emoji: "👍", by: "person:p1" }] }, theirs]);
    expect(host.querySelector('[data-mid="u1"] [data-message-reactions] button')?.getAttribute("title")).toBe("Seo-yeon Park");
  });

  it("puts each first join where it happened, in the divider style", async () => {
    const host = await show([mine, theirs], [{ personId: "p1", name: "Seo-yeon Park", at: day + 30_000 }, { personId: "p2", name: "Mina", at: day + 120_000 }]);
    const lines = [...host.querySelectorAll<HTMLElement>("[data-room-join]")];
    expect(lines.map((line) => line.querySelector("[data-join-text]")?.textContent)).toEqual(["Seo-yeon Park joined", "Mina joined"]);
    expect(lines[0]!.querySelector("strong")?.textContent).toBe("Seo-yeon Park");
    expect(lines[0]!.querySelector("[aria-hidden]")?.textContent).toBe("SP");
    expect(lines[0]!.closest("[data-mid]")?.getAttribute("data-mid")).toBe("u2");
    expect(lines[1]!.closest("[data-mid]")).toBeNull();
  });

  it("keeps the pill between the same two messages when their times tie", async () => {
    const host = await show([mine, { ...theirs, at: day }], ["Mina", "Kim", "Lee", "Park"].map((name) => ({ personId: name, name, at: day, afterId: "e1" })));
    expect(host.querySelectorAll("[data-room-join]")).toHaveLength(1);
    expect(host.querySelector('[data-mid="u2"] [data-join-text]')?.textContent).toBe("Mina, Kim and 2 others joined");
  });

  it("keeps last night's join above the next day's heading", async () => {
    const host = await show([mine, { ...theirs, at: day + 86_400_000 }], [{ personId: "p1", name: "Mina", at: day + 1, afterId: "e1" }]);
    expect([...host.querySelectorAll("[data-day-separator], [data-room-join]")].map((row) => row.hasAttribute("data-room-join"))).toEqual([false, true, false]);
  });

  it("translates a teammate's line for the host, never the host's own, and links web addresses", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => new Response(JSON.stringify(
      url === "/api/rooms/r1/translate" ? { available: true } : url === "/api/rooms/r1/entries/e2/translate" && init?.method === "POST" ? { text: "Hi everyone" } : {},
    ), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const host = await show([{ ...mine, text: "안녕 https://example.com/a" }, { ...theirs, text: "다들 안녕 https://example.com/b" }]);
    expect(host.querySelector('[data-mid="u1"] [data-room-translate]')).toBeNull();
    expect(host.querySelector('[data-mid="u1"] a')?.getAttribute("href")).toBe("https://example.com/a");
    expect(host.querySelector('[data-mid="u2"] a')?.getAttribute("href")).toBe("https://example.com/b");
    const button = host.querySelector<HTMLButtonElement>('[data-mid="u2"] [data-room-translate]')!;
    await act(async () => button.click());
    expect(host.querySelector('[data-mid="u2"] [data-room-translation]')?.textContent).toBe("Hi everyone");
  });

  it("says the join line in Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const host = await show([mine], [{ personId: "p1", name: "서연", at: day + 1 }]);
    expect(host.querySelector("[data-join-text]")?.textContent).toBe("서연 님이 참여했어요");
  });

  it.each([undefined, "p1"])("translates a bot line with owner %s and keeps its Markdown", async (owner) => {
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(
      url === "/api/rooms/r1/translate" ? { available: true } : { text: "The launch is ready. (For Eddie: ready)" },
    )));
    vi.stubGlobal("fetch", fetch);
    const bot: Message = { id: "b1", role: "bot", kind: "text", at: day, text: "**출시 준비를 모두 마쳤어요.** (For Eddie: ready)", author: { kind: "bot", id: "bot-1", name: "Rando", ...(owner ? { owner } : {}) }, from: { botId: "bot-1", name: "Rando", color: "blue" }, roomEntryId: "e3" };
    const host = await show([bot, { ...bot, id: "b2", roomEntryId: "e4", text: "The checklist is ready." }]);
    const row = host.querySelector('[data-mid="b1"]')!;
    expect(row.querySelector("strong")?.textContent).toBe("출시 준비를 모두 마쳤어요.");
    const button = row.querySelector<HTMLButtonElement>("[data-room-translate]");
    expect(button).not.toBeNull();
    expect(host.querySelector('[data-mid="b2"] [data-room-translate]')).toBeNull();
    await act(async () => button!.click());
    expect(row.querySelector("[data-room-translation]")?.textContent).toBe("The launch is ready. (For Eddie: ready)");
    expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/entries/m-b1/translate", expect.objectContaining({ body: '{"lang":"en"}' }));
    expect(row.querySelector("strong")?.textContent).toBe("출시 준비를 모두 마쳤어요.");
  });

  it("puts every room line's actions in one row under the bubble, translate last", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ available: true }))));
    const bot: Message = { id: "b1", role: "bot", kind: "text", at: day, text: "출시 준비를 모두 마쳤어요.", from: { botId: "bot-1", name: "Rando", color: "blue" } };
    const host = await show([mine, { ...theirs, text: "다들 안녕" }, bot]);
    const labels = (id: string) => [...host.querySelectorAll(`[data-mid="${id}"] [data-message-hover-actions] button`)].map((button) => button.getAttribute("aria-label"));
    for (const id of ["u1", "u2", "b1"]) {
      const row = host.querySelector<HTMLElement>(`[data-mid="${id}"] [data-message-hover-actions]`)!;
      expect(row.className).toContain("bottom-0");
      expect(row.className).not.toMatch(/left-full|right-full|top-1\/2/);
    }
    expect(labels("u1")).toEqual(["Copy message", "Reply to message"]);
    expect(labels("u2")).toEqual(["More reactions", "Copy message", "Reply to message", "Translate"]);
    expect(labels("b1")).toEqual(["More reactions", "Copy message", "Play", "Reply to message", "Translate"]);
    expect(host.querySelectorAll("[data-orbit-message-content] [data-room-translate]")).toHaveLength(0);
  });

  it("translates an earlier Korean bubble when the committed turn ends in English", async () => {
    const fetch = vi.fn(async (path: string) => new Response(JSON.stringify(path.endsWith("/entries/m-b1/translate") ? { text: "The launch is ready." } : { available: true })));
    vi.stubGlobal("fetch", fetch);
    const first: Message = { id: "b1", role: "bot", kind: "text", at: day, text: "출시 준비를 모두 마쳤어요.", from: { botId: "bot-1", name: "Rando", color: "blue" } };
    const host = await show([first, { ...first, id: "b2", text: "For Eddie: ready.", roomEntryId: "turn-entry" }]);
    expect(host.querySelector('[data-mid="b1"] [data-room-translate]')).not.toBeNull();
    expect(host.querySelector('[data-mid="b2"] [data-room-translate]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-mid="b1"] [data-room-translate]')!.click());
    expect(host.querySelector('[data-mid="b1"] [data-room-translation]')?.textContent).toBe("The launch is ready.");
    expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/entries/m-b1/translate", expect.objectContaining({ body: '{"lang":"en"}' }));
  });
});

describe("an older task of a shared group", () => {
  it("swaps the composer for the read-only bar and drops join lines", () => {
    expect(groupView).toMatch(/\{archive \? \(\s*<GroupArchiveBar \/>\s*\) : \(/);
    expect(groupView).toContain("joins={archive ? undefined : roomJoins(group)}");
    expect(groupView).toContain("readOnly={Boolean(archive)}");
  });

  it("offers no reply, reaction, pin or menu on its lines", async () => {
    const menu = vi.fn();
    const reacted = { ...theirs, reactions: [{ emoji: "👍", by: "user" }] };
    const host = await show([mine, reacted], undefined, true, menu);
    expect(host.querySelector("[data-message-hover-actions]")).toBeNull();
    expect(host.querySelector("[data-orbit-message-body]")!.className).not.toContain("pb-8");
    for (const row of host.querySelectorAll("[data-orbit-message]")) row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(menu).not.toHaveBeenCalled();
    const chip = host.querySelector("[data-mid=\"u2\"] [data-orbit-message-body] button");
    expect(chip?.closest(".pointer-events-none")).not.toBeNull();
  });
});
