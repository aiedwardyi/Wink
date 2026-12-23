// @vitest-environment happy-dom
import { act, createElement, Fragment, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, useStoreDispatch, type Action } from "@/state/store";
import { AboutYouCard, resetImportDraftForTest } from "./AboutYouCard";
import { ImportMemoryCard } from "./ImportMemoryCard";
import { SettingsModal } from "./SettingsModal";

type Post = { path: string; body: { text?: string; keep?: string[]; source?: string } };

const PRIVATE = "- Keep my Friday appointment private.\nSource: ChatGPT";
const SHARED = "- Use metric units.\nSource: Claude";
const ALL = "/api/about-you";
const BOT = "/api/bots/atlas/memory/import";
const LABELS = {
  en: { only: "Only this bot", add: "Add to memory", paste: "Paste" },
  ko: { only: "이 봇만", add: "메모리에 추가", paste: "붙여넣기" },
} as const;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let posts: Post[];
let saved: { source: string; facts: string[] }[];
let answer: (post: Post) => Response | Promise<Response>;
let dispatch: (action: Action) => void;
const readText = vi.fn<() => Promise<string>>();

const added = ({ path, body }: Post) => {
  const source = /Source: (.*)/.exec(body.text ?? "")?.[1] ?? body.source ?? "ChatGPT";
  const result = { source, found: 1, added: 1, hidden: 0, flagged: [] };
  if (path !== ALL) return Response.json(result);
  saved = [...saved, { source, facts: ["A fact."] }];
  return Response.json({ ...result, sources: saved });
};

beforeEach(() => {
  resetImportDraftForTest();
  posts = [];
  saved = [];
  answer = added;
  readText.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "POST" && (path === ALL || path.endsWith("/memory/import"))) {
      const post: Post = { path, body: JSON.parse(String(init.body)) };
      posts.push(post);
      return answer(post);
    }
    return path === ALL ? Response.json({ sources: saved }) : Response.json({}, { status: 404 });
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
  localStorage.setItem("omb-locale", "en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Dispatch() {
  const send = useStoreDispatch();
  useEffect(() => {
    dispatch = send;
  }, [send]);
  return null;
}

const render = (...nodes: ReactNode[]) => act(async () => root.render(createElement(I18nProvider, null,
  createElement(StoreProvider, null, createElement(Dispatch), ...nodes),
)));
const chat = (botId = "atlas") => createElement("div", { key: `chat-${botId}`, id: "chat" }, createElement(ImportMemoryCard, { botId, onClose: () => {} }));
const settings = () => createElement("div", { key: "settings", id: "settings" }, createElement(AboutYouCard));
const at = (id: string) => host.querySelector<HTMLElement>(`#${id}`)!;
const box = (id: string) => at(id).querySelector("textarea")!;
const button = (id: string, label: string) => [...at(id).querySelectorAll("button")].find((each) => each.textContent === label);
const click = (id: string, label: string) => act(async () => button(id, label)!.click());
const openChat = () => act(async () => at("chat").querySelector<HTMLButtonElement>("[data-import-card] button[aria-expanded]")!.click());
const type = (id: string, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(id), text);
  box(id).dispatchEvent(new Event("input", { bubbles: true }));
});
function held<T>() {
  let release!: (value: T) => void;
  const gate = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { gate, release: (value: T) => act(async () => release(value)) };
}
async function slowPaste(id: string, label = "Paste") {
  const read = held<string>();
  readText.mockImplementationOnce(() => read.gate);
  await click(id, label);
  return read.release;
}

describe("a chat's private paste and Settings", () => {
  it.each(["en", "ko"] as const)("stay apart: each goes once to its own place (%s)", async (locale) => {
    localStorage.setItem("omb-locale", locale);
    const label = LABELS[locale];
    await render(chat(), settings());
    await openChat();
    await type("chat", PRIVATE);
    await click("chat", label.only);
    expect(box("settings").value).toBe("");
    await type("settings", SHARED);
    expect(box("chat").value).toBe(PRIVATE);
    expect(at("settings").querySelector("[role=radiogroup]")).toBeNull();
    expect(button("settings", label.only)).toBeUndefined();
    await click("chat", label.add);
    expect(box("settings").value).toBe(SHARED);
    await click("settings", label.add);
    expect(posts).toEqual([{ path: BOT, body: { text: PRIVATE } }, { path: ALL, body: { text: SHARED } }]);
    expect(at("settings").textContent).not.toContain("ChatGPT");
  });

  it.each(["en", "ko"] as const)("a slow Paste in an Only this bot chat never reaches Settings (%s)", async (locale) => {
    localStorage.setItem("omb-locale", locale);
    const label = LABELS[locale];
    await render(chat(), settings());
    await openChat();
    await type("chat", "- Draft.");
    await click("chat", label.only);
    const finish = await slowPaste("chat", label.paste);
    await type("settings", SHARED);
    await finish(PRIVATE);
    expect(box("chat").value).toBe(PRIVATE);
    expect(box("settings").value).toBe(SHARED);
    await click("chat", label.add);
    expect(posts).toEqual([{ path: BOT, body: { text: PRIVATE } }]);
  });

  it("a failed private Add keeps its bot on the retry, and Settings stays empty", async () => {
    answer = () => Response.json({ error: "down" }, { status: 500 });
    await render(chat(), settings());
    await openChat();
    await type("chat", PRIVATE);
    await click("chat", "Only this bot");
    await click("chat", "Add to memory");
    expect(box("chat").value).toBe(PRIVATE);
    expect(box("settings").value).toBe("");
    answer = added;
    await click("chat", "Add to memory");
    expect(posts.map(({ path }) => path)).toEqual([BOT, BOT]);
    expect(saved).toEqual([]);
  });

  it("a private paste left in one bot's chat follows neither to the next bot nor to Settings", async () => {
    await render(chat("atlas"));
    await openChat();
    await type("chat", PRIVATE);
    await click("chat", "Only this bot");
    const finish = await slowPaste("chat");
    await render(chat("luna"), settings());
    await finish(PRIVATE);
    await openChat();
    expect(box("chat").value).toBe("");
    expect(box("settings").value).toBe("");
    expect(posts).toEqual([]);
  });

  it.each([500, 200])("the chat keeps a bot picked while an Add came back unsaved (%i)", async (status) => {
    const first = held<Response>();
    answer = () => first.gate;
    await render(chat());
    await openChat();
    await type("chat", SHARED);
    await click("chat", "Add to memory");
    await click("chat", "Only this bot");
    await first.release(status === 500 ? Response.json({ error: "down" }, { status }) : Response.json({ source: "Claude", found: 0, added: 0, hidden: 1, flagged: [] }));
    expect(box("chat").value).toBe(SHARED);
    expect(button("chat", "Only this bot")!.getAttribute("aria-checked")).toBe("true");
    answer = added;
    await type("chat", PRIVATE);
    await click("chat", "Add to memory");
    expect(posts).toEqual([{ path: ALL, body: { text: SHARED } }, { path: BOT, body: { text: PRIVATE } }]);
  });
});

describe("a Settings paste goes to every bot, once", () => {
  it("a slow Paste lands in the box it was asked for and is saved once", async () => {
    await render(settings());
    const finish = await slowPaste("settings");
    await finish(SHARED);
    expect(box("settings").value).toBe(SHARED);
    await click("settings", "Add to memory");
    expect(posts).toEqual([{ path: ALL, body: { text: SHARED } }]);
  });

  it("a slow Paste that lands during Add neither unlocks the box nor saves twice", async () => {
    const post = held<Response>();
    answer = () => post.gate;
    await render(settings());
    await type("settings", SHARED);
    const finish = await slowPaste("settings");
    await click("settings", "Add to memory");
    await finish("- Late notes.");
    expect(box("settings").value).toBe(SHARED);
    expect(box("settings").disabled).toBe(true);
    expect(button("settings", "Add to memory")!.disabled).toBe(true);
    await click("settings", "Add to memory");
    await post.release(added(posts[0]!));
    expect(posts).toEqual([{ path: ALL, body: { text: SHARED } }]);
    await click("settings", "Add another AI");
    expect(box("settings").value).toBe("");
  });

  it("keeps edits made while a Paste is pending", async () => {
    await render(settings());
    const finish = await slowPaste("settings");
    await type("settings", "Edited notes");
    await finish("Late notes");
    expect(box("settings").value).toBe("Edited notes");
  });

  it("ignores a Paste that lands after Settings closed and opened again", async () => {
    await render(settings());
    await type("settings", "Shared notes");
    const finish = await slowPaste("settings");
    await render();
    await render(settings());
    await finish("Late notes");
    expect(box("settings").value).toBe("Shared notes");
  });

  it("uses only the newest Paste, whichever read ends first", async () => {
    await render(settings());
    const first = await slowPaste("settings");
    const second = await slowPaste("settings");
    await second("Second");
    await first("First");
    expect(box("settings").value).toBe("Second");
  });

  it("ignores an earlier Paste even when the newer read is denied", async () => {
    await render(settings());
    await type("settings", "Typed notes");
    const first = await slowPaste("settings");
    readText.mockRejectedValueOnce(new Error("Denied"));
    await click("settings", "Paste");
    await first("First");
    expect(box("settings").value).toBe("Typed notes");
  });

  it("a failed Add keeps the text, and the retry saves it once for every bot", async () => {
    answer = () => Response.json({ error: "down" }, { status: 500 });
    await render(settings());
    await type("settings", SHARED);
    await click("settings", "Add to memory");
    expect(at("settings").querySelector("[role=status]")?.textContent).toBe("Could not save. Nothing was changed.");
    expect(box("settings").value).toBe(SHARED);
    expect(saved).toEqual([]);
    answer = added;
    await click("settings", "Add to memory");
    expect(posts.map(({ path }) => path)).toEqual([ALL, ALL]);
    expect(saved).toHaveLength(1);
    expect(at("settings").querySelector("[data-import-saved]")?.textContent).toContain("Added 1 fact from Claude · All my bots");
  });

  it.each([true, false])("closing Settings while Add runs ends in one clear state (saved: %s)", async (ok) => {
    const post = held<Response>();
    answer = () => post.gate;
    await render(settings());
    await type("settings", SHARED);
    await click("settings", "Add to memory");
    await render();
    await post.release(ok ? added(posts[0]!) : Response.json({ error: "down" }, { status: 500 }));
    await render(settings());
    expect(box("settings").value).toBe(ok ? "" : SHARED);
    expect(box("settings").disabled).toBe(false);
    expect(at("settings").querySelectorAll("[data-about-you-source]")).toHaveLength(ok ? 1 : 0);
    expect(posts).toEqual([{ path: ALL, body: { text: SHARED } }]);
  });

  it("switching bots behind the open window changes neither the draft nor where it goes", async () => {
    const pick = (id: string) => act(async () => dispatch({ type: "select", id }));
    function Window() {
      const { state } = useStore();
      return createElement(Fragment, null, state.appSettingsOpen && createElement(SettingsModal), createElement("output", null, state.selectedId));
    }
    const post = held<Response>();
    answer = () => post.gate;
    await render(createElement("div", { key: "settings", id: "settings" }, createElement(Window)));
    const open = () => act(async () => dispatch({ type: "toggleAppSettings", open: true, section: "about-you" }));
    await pick("atlas");
    await open();
    await type("settings", SHARED);
    await pick("luna");
    expect(host.querySelector("output")?.textContent).toBe("luna");
    if (!host.querySelector("textarea")) await open();
    expect(box("settings").value).toBe(SHARED);
    await click("settings", "Add to memory");
    await pick("atlas");
    await post.release(added(posts[0]!));
    expect(posts).toEqual([{ path: ALL, body: { text: SHARED } }]);
  });

  it("held-back lines alone are no success, and Keep saves one for every bot", async () => {
    const PIN = "Office door PIN: 4417";
    answer = (post) => post.body.keep ? added(post) : Response.json({ source: "ChatGPT", found: 0, added: 0, hidden: 0, flagged: [PIN], sources: [] });
    await render(settings());
    await type("settings", `- ${PIN}\nSource: ChatGPT`);
    await click("settings", "Add to memory");
    expect(at("settings").querySelector("[role=status]")?.textContent).toBe("No facts found in that reply.");
    expect(at("settings").querySelector("[data-import-saved]")).toBeNull();
    expect(button("settings", "View in Settings")).toBeUndefined();
    await click("settings", "1 line looks like a password, skipped");
    await click("settings", "Keep");
    expect(posts.at(-1)).toEqual({ path: ALL, body: { keep: [PIN], source: "ChatGPT" } });
    expect(at("settings").querySelector("[data-import-saved]")?.textContent).toContain("Added 1 fact from ChatGPT · All my bots");
    expect(at("settings").querySelector("[data-about-you-source]")).not.toBeNull();
  });
});
