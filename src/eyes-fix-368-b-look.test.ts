// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Bubble, bubbleBot, versionProps } from "@/components/ChatBubble";
import { Sidebar, UpdateButton } from "@/components/Sidebar";
import { UpdateBanner } from "@/components/UpdateBanner";
import { resetAiUpdates } from "@/lib/ai-updates";
import { endEdit, startEdit, type EditDraft } from "@/lib/drafts";
import { I18nProvider, localeTag, persistPreference, translate } from "@/lib/i18n";
import type { UpdaterState } from "@/lib/updater";
import { StoreProvider, type Bot, type Message } from "@/state/store";

class Stream {
  static last: Stream;
  constructor() { Stream.last = this; }
  onmessage = (_event: { data: string; lastEventId: string }) => {};
  close() {}
}

let host: HTMLDivElement;
let root: Root;
const bot: Bot = {
  id: "atlas", threadId: "t1", name: "Atlas", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "m" }, messages: [],
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  persistPreference("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetAiUpdates();
  Reflect.deleteProperty(window, "ogb");
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a downloaded update", () => {
  async function later(iconOnly: boolean) {
    const install = vi.fn();
    const updater = { install, onState: (show: (state: UpdaterState) => void) => {
      show({ status: "downloaded", version: "1.2.3" });
      return () => {};
    } };
    Object.assign(window, { ogb: { platform: "win32", updater } });
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdateButton, { iconOnly }), createElement(UpdateBanner))));
    const dismiss = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Later");
    await act(async () => dismiss()!.click());
    expect(!!dismiss()).toBe(false);
    const small = host.querySelector("button")!;
    const hint = small.title || small.ariaLabel || "";
    await act(async () => small.click());
    expect(!!dismiss()).toBe(true);
    expect(install.mock.calls.length === 0).toBe(true);
    return hint;
  }

  it("opens the card again after Later", async () => { await later(false); });
  it.each([true, false])("the hint describes opening updates, icon only %s", async (iconOnly) => {
    const hint = await later(iconOnly);
    expect(hint).toMatch(/update/i);
    expect(hint).not.toMatch(/restart|install now/i);
  });
});

describe("closing while a bot works", () => {
  const load = createRequire(import.meta.url);
  const { translate: native } = load("../electron/i18n.mjs");
  const { createCloseGuard } = load("../electron/close-guard.mjs");
  const main = readFileSync("electron/main.mjs", "utf8");
  const start = main.indexOf("const closeGuard = createCloseGuard(");
  const guard = main.slice(start, main.indexOf("\n});", start) + 4);

  async function close(locale: string) {
    const name = load("../package.json").name;
    let shown = { title: name, message: "", detail: "", buttons: ["", ""] };
    // Run only the close handler. Windows uses the app name when the dialog has no explicit title.
    const active = runInNewContext(guard + "\ncloseGuard", {
      createCloseGuard, process: { platform: "win32" }, mainWindow: null, botBusy: true,
      app: { name, getName: () => name }, keepDownloadedUpdate: vi.fn(), updateUnderway: vi.fn(),
      terminalHost: { liveWorkerCount: () => 0, closingScript: () => false },
      nativeText: (key: string) => native(locale, key),
      dialog: { showMessageBox: async (_parent: unknown, options: object) => {
        shown = { ...shown, ...options };
        return { response: 1 };
      } },
    });
    expect(await active.handleClose({ preventDefault: vi.fn() }, vi.fn())).toBe("keep");
    return shown;
  }

  it.each(["en", "ko"])("names Wink in the window title in %s", async (locale) => {
    expect((await close(locale)).title).toMatch(/\bWink\b/);
  });

  it.each(["en", "ko"])("still explains the interruption and accepts Cancel in %s", async (locale) => {
    const prompt = await close(locale);
    expect(prompt.detail).toBe(native(locale, "close.bot"));
    expect(prompt.buttons[1]).toBe(native(locale, "close.cancel"));
  });
});

describe.each(["en", "ko"] as const)("chat list in %s", (locale) => {
  const row = (id: string) => host.querySelector(`[data-sidebar-row-id="${id}"]`)?.textContent ?? "";
  const now = new Date(2026, 8, 17, 23, 59, 59);
  const yesterday = translate(locale, "chat.yesterday");
  const clock = new Intl.DateTimeFormat(localeTag(locale), { hour: "numeric", minute: "2-digit" });

  async function list(at: number) {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    persistPreference(locale);
    const messages = [{ id: "m", role: "bot", kind: "text", text: "News", at }];
    const group = { id: "room", threadId: "t2", name: "Design", memberIds: ["atlas"], messages, createdAt: at, setupCompletedAt: at };
    vi.stubGlobal("fetch", async (url: string) => url.startsWith("/api/bots?")
      ? Response.json({ bots: [{ ...bot, messages }], groups: [group] }) : new Promise(() => {}));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null,
      createElement(Sidebar, { open: false, onClose: vi.fn() })))));
    await act(async () => Stream.last.onmessage({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
    expect(row("atlas")).toContain("Atlas");
    expect(row("room")).toContain("Design");
  }

  it.each([0, 1, 7, 365])("dates a bot and a group %i days ago", async (days) => {
    const date = new Date(2026, 8, 17 - days, 9, 36);
    const at = date.getTime();
    await list(at);
    for (const id of ["atlas", "room"]) {
      const text = row(id);
      if (!days) expect(text).toContain(clock.format(at));
      else if (days === 1) expect(text).toContain(yesterday);
      else {
        expect(text).not.toContain(clock.format(at));
        expect(text).toContain(String(date.getDate()));
        expect(text).toMatch(locale === "ko" ? /9월|9[./-]/ : /Sep|9[./-]/);
      }
    }
  });

  it.each(["atlas", "room"])("changes %s from a clock to yesterday across midnight without another message", async (id) => {
    const at = new Date(2026, 8, 17, 9, 36).getTime();
    await list(at);
    expect(row(id)).toContain(clock.format(at));
    setInterval(() => Stream.last.onmessage({ data: JSON.stringify({ kind: "ping" }), lastEventId: "" }), 10_000);
    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    expect(row(id)).toContain(yesterday);
  });
});

describe("pencil under my message", () => {
  const sent = vi.fn();
  const message: Message = { id: "mine", kind: "text", role: "user", text: "my answer", at: Date.now() };
  let opened: EditDraft;
  function Mine() {
    const [editing, edit] = useState<EditDraft | false>(false);
    return createElement(Bubble, {
      ...bubbleBot(bot), ...versionProps([message], message), message, editing, pinned: false, isLastBotText: false,
      onStartEdit: () => edit(opened = startEdit(bot.threadId, message)),
      onCancelEdit: () => edit(false), onSubmitEdit: sent, onReply: vi.fn(), onMessageMenu: vi.fn(),
    });
  }

  beforeEach(async () => {
    sent.mockClear();
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Mine))));
  });
  afterEach(() => { if (opened) endEdit(opened); });

  async function press(target: Element, kind: string, detail: number, at: number) {
    await act(async () => {
      if (kind === "keyboard") {
        target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
        target.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter" }));
      } else {
        for (const type of ["pointerdown", "pointerup"]) {
          const event = new PointerEvent(type, { bubbles: true, pointerType: kind, clientX: 90, clientY: 100 });
          Object.defineProperty(event, "timeStamp", { value: at });
          target.dispatchEvent(event);
        }
      }
      for (const type of detail ? ["mousedown", "mouseup", "click"] : ["click"]) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
      }
    });
  }

  const pencil = () => host.querySelector('[aria-label="Edit message"]')!;
  const send = () => [...host.querySelectorAll("button")].find((item) => item.textContent === "Send")!;
  it.each(["mouse", "touch"])("the second %s press hits Send in the same place but does nothing", async (kind) => {
    await press(pencil(), kind, 1, 1000);
    expect(host.querySelector("textarea")?.value).toBe(message.text);
    await press(send(), kind, kind === "mouse" ? 2 : 1, 1100);
    expect(sent.mock.calls.length === 0).toBe(true);
    expect(host.querySelector("textarea")?.value).toBe(message.text);
  });

  it.each(["mouse", "touch", "keyboard"])("allows a separate %s press on Send", async (kind) => {
    const detail = kind === "keyboard" ? 0 : 1;
    await press(pencil(), kind, detail, 1000);
    await press(send(), kind, detail, kind === "touch" ? 1410 : 1100);
    expect(sent.mock.calls.map(([, text]) => text).join("|")).toBe(message.text);
  });
});
