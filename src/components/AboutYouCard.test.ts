// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { en } from "@/lib/i18n-catalog";
import { I18nProvider } from "@/lib/i18n";
import * as usageStats from "@/lib/usage-stats";
import { StoreProvider } from "@/state/store";
import { AboutYouCard, resetImportDraftForTest } from "./AboutYouCard";

const sources = [{ source: "ChatGPT", facts: ["The user is Dana Park; call her Dana.", "Speaks Korean and English."], date: "2026-11-30" }];

describe("About You card", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let saved: typeof sources;
  const request = vi.fn();
  const writeText = vi.fn(async () => {});

  beforeEach(() => {
    resetImportDraftForTest();
    saved = [];
    request.mockReset();
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you" && init?.method === "POST") {
        saved = sources;
        return Response.json({ source: "ChatGPT", found: 2, added: 2, duplicates: 0, hidden: 1, full: 0, sources });
      }
      if (path === "/api/about-you") return Response.json({ sources: saved });
      if (path === "/api/about-you/sources/ChatGPT" && init?.method === "DELETE") return Response.json({ sources: [] });
      return Response.json({ error: `no route ${path}` }, { status: 404 });
    });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("EventSource", class { close() {} });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    localStorage.setItem("omb-locale", "en");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const render = () => act(async () => root.render(createElement(I18nProvider, null,
    createElement(StoreProvider, null, createElement(AboutYouCard)),
  )));
  /** Opens the card once its PC is connected: a failed read is then a failure, not a PC that is away. */
  const renderConnected = async () => {
    vi.stubGlobal("EventSource", class {
      onopen?: () => void;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      close() {}
    });
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, null))));
    await render();
  };
  const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label)!;
  const click = (label: string) => act(async () => button(label).click());

  it("offers the notes found on this PC, reads them only on Import, and saves each tool like a paste", async () => {
    const base = request.getMockImplementation()!;
    const posts: string[] = [];
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you/local" && !init?.method) return Response.json({ sources: ["Claude Code"], notes: 3 });
      if (path === "/api/about-you/local" && init?.method === "POST") {
        return Response.json({ groups: [{ source: "Claude Code", facts: ["The user is a data scientist.", "The user lives in Seoul."] }], found: 3, hidden: 1, left: 0, seen: ["a1", "b2"] });
      }
      if (path === "/api/about-you/local" && init?.method === "PUT") {
        posts.push(String(init.body));
        return Response.json({ sources: [], notes: 0 });
      }
      if (path === "/api/about-you" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)).text);
        return Response.json({ source: "Claude Code", found: 2, added: 2, duplicates: 0, hidden: 0, flagged: [], sources });
      }
      return base(path, init);
    });
    await render();
    const row = () => host.querySelector("[data-local-notes]")!;
    expect(host.querySelectorAll("[data-local-notes]")).toHaveLength(1);
    expect(row().closest("[data-import-card]")).not.toBeNull();
    expect(row().textContent).toContain("Found notes from Claude Code on this PC");
    expect(request.mock.calls.filter(([, init]) => init?.method)).toEqual([]);
    expect(row().textContent).not.toContain("data scientist");
    await click("Import");
    expect(row().textContent).toContain("The user is a data scientist.");
    expect(row().textContent).toContain("The user lives in Seoul.");
    expect(row().textContent).not.toContain("passwords or keys");
    expect(posts).toEqual([]);
    await act(async () => [...row().querySelectorAll("button")].find((node) => node.textContent === "Add to Memory")!.click());
    expect(posts).toEqual(["- The user is a data scientist.\n- The user lives in Seoul.\nSource: Claude Code", JSON.stringify({ seen: ["a1", "b2"] })]);
    expect(host.textContent).toContain("Successfully added memory from Claude Code!");
    expect(host.querySelector("[data-local-notes]")).toBeNull();
  });

  it("is gone once its notes are added, and never says nothing new, even when the save added nothing", async () => {
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you/local" && !init?.method) return Response.json({ sources: ["Claude Code"], notes: 2 });
      if (path === "/api/about-you/local" && init?.method === "POST") return Response.json({ groups: [{ source: "Claude Code", facts: ["The user is a data scientist."] }], found: 1, hidden: 0, left: 0, seen: ["a1"] });
      if (path === "/api/about-you/local" && init?.method === "PUT") return Response.json({ sources: [], notes: 0 });
      if (path === "/api/about-you" && init?.method === "POST") return Response.json({ source: "Claude Code", found: 1, added: 0, duplicates: 1, hidden: 0, flagged: [], sources });
      return base(path, init);
    });
    await render();
    await click("Import");
    await act(async () => [...host.querySelector("[data-local-notes]")!.querySelectorAll("button")].find((node) => node.textContent === "Add to Memory")!.click());
    expect(host.querySelector("[data-local-notes]")).toBeNull();
    expect(host.textContent).not.toContain("Nothing new");
    expect(request.mock.calls.filter(([path, init]) => path === "/api/about-you/local" && init?.method === "PUT")).toHaveLength(1);
  });

  it("goes away quietly on a tap that brings nothing more, even with lines left past the cap", async () => {
    const base = request.getMockImplementation()!;
    let taps = 0;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you/local" && !init?.method) return Response.json({ sources: ["Claude Code"], notes: 1 });
      if (path === "/api/about-you/local" && init?.method === "POST") {
        return Response.json(taps++ ? { groups: [], found: 250, hidden: 0, left: 50 } : { groups: [{ source: "Claude Code", facts: ["The user is a data scientist."] }], found: 250, hidden: 0, left: 50 });
      }
      return base(path, init);
    });
    await render();
    const row = () => host.querySelector("[data-local-notes]")!;
    await click("Import");
    await act(async () => [...row().querySelectorAll("button")].find((node) => node.textContent === "Cancel")!.click());
    await click("Import");
    expect(host.querySelector("[data-local-notes]")).toBeNull();
    expect(host.textContent).not.toContain("Nothing new");
  });

  it("the row shows only its title and Import, with no count or left-out line, after a tap over the cap", async () => {
    const base = request.getMockImplementation()!;
    let taps = 0;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you/local" && !init?.method) return Response.json({ sources: ["Claude Code"], notes: 4 });
      if (path === "/api/about-you/local" && init?.method === "POST") {
        return Response.json(taps++ ? { groups: [], found: 234, hidden: 1, left: 34 } : { groups: [{ source: "Claude Code", facts: ["The user is a data scientist."] }], found: 234, hidden: 1, left: 34 });
      }
      return base(path, init);
    });
    await render();
    const row = () => host.querySelector("[data-local-notes]")!;
    const text = () => row().textContent!.replace(/\s+/g, "");
    const title = "FoundnotesfromClaudeCodeonthisPC";
    expect(text()).toBe(`${title}Import`);
    await click("Import");
    expect(row().textContent).not.toContain("4 notes");
    expect(row().textContent).not.toContain("Left out");
    await act(async () => [...row().querySelectorAll("button")].find((node) => node.textContent === "Cancel")!.click());
    await click("Import");
    expect(host.querySelector("[data-local-notes]")).toBeNull();
  });

  it("shows no row when this PC has no notes", async () => {
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (path: string, init?: RequestInit) =>
      path === "/api/about-you/local" ? Response.json({ sources: [], notes: 0 }) : base(path, init));
    await render();
    expect(host.querySelector("[data-local-notes]")).toBeNull();
  });

  it("tracks memory.import on a successful add", async () => {
    const track = vi.spyOn(usageStats, "trackFeature");
    await render();
    await act(async () => {
      const box = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Speaks Korean and English.\nSource: ChatGPT");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(track).not.toHaveBeenCalled();
    await click("Add to memory");
    expect(track).toHaveBeenCalledExactlyOnceWith("memory.import");
    track.mockRestore();
  });

  it("says a failed read failed, and Retry brings the saved memories back", async () => {
    saved = sources;
    let down = true;
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (path: string, init?: RequestInit) =>
      down && path === "/api/about-you" && !init?.method ? Response.json({ error: "down" }, { status: 503 }) : base(path, init));
    await renderConnected();
    expect(host.textContent).toContain("Couldn't load your memories.");
    expect(host.textContent).not.toContain("Bring what ChatGPT");
    down = false;
    await click("Retry");
    expect(host.textContent).not.toContain("Couldn't load your memories.");
    expect(host.textContent).toContain("ChatGPT");
  });

  it("a failed first read does not bring its error back after the list was replaced", async () => {
    const base = request.getMockImplementation()!;
    let lists = 0;
    request.mockImplementation(async (path: string, init?: RequestInit) =>
      path === "/api/about-you" && !init?.method && !lists++ ? Response.json({ error: "down" }, { status: 503 }) : base(path, init));
    await renderConnected();
    expect(host.textContent).toContain("Couldn't load your memories.");
    await act(async () => {
      const box = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Speaks Korean and English.\nSource: ChatGPT");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Add to memory");
    expect(host.querySelector("[data-about-you-source]")).not.toBeNull();
    await click("View in Settings");
    expect(host.querySelector("[data-about-you-source] li")?.textContent).toBe(sources[0].facts[0]);
    await click("Remove");
    await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((node) => node.textContent === "Remove")!.click());
    expect(host.querySelector("[data-about-you-source]")).toBeNull();
    expect(host.querySelector("[data-import-saved]")).toBeNull();
    expect(host.querySelector("[data-import-card] textarea")).not.toBeNull();
    expect(host.textContent).not.toContain("Couldn't load your memories.");
  });

  it("shows the unnamed source in Korean without changing what is stored", async () => {
    localStorage.setItem("omb-locale", "ko");
    const unnamed = [{ source: "another AI", facts: ["나는 서울에 산다."], date: "2026-11-30" }];
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/about-you" && init?.method === "POST") return Response.json({ source: "another AI", found: 1, added: 1, duplicates: 0, hidden: 0, full: 0, sources: unnamed });
      if (path === "/api/about-you") return Response.json({ sources: unnamed });
      return Response.json({ sources: [] });
    });
    await render();
    expect(host.textContent).toContain("출처: 다른 AI");
    expect(host.textContent).not.toContain("another AI");
    expect(host.querySelector("[data-about-you-source]")?.getAttribute("data-about-you-source")).toBe("another AI");
    await click("제거");
    expect(document.body.textContent).toContain("다른 AI에서 가져온 사실 1개를 제거할까요?");
    expect(document.body.textContent).not.toContain("another AI");
  });

  it("copies the prompt, then adds one paste for every bot with no bot to pick", async () => {
    await render();
    expect(host.querySelectorAll("textarea")).toHaveLength(1);
    expect(host.querySelector("[data-import-card] textarea")).not.toBeNull();
    expect(button("Add to memory").disabled).toBe(true);
    expect(button("Paste")).toBeDefined();
    expect(button("Copy Prompt")).toBeUndefined();
    await click("See the prompt");
    expect(host.textContent).toContain("I'm moving to a new AI assistant called Wink.");
    expect(host.textContent).not.toContain("Copy Prompt");
    await click("Copy Prompt");
    expect(writeText).toHaveBeenCalledWith(en["aboutYou.prompt"]);
    expect(button("Copied").querySelector("svg")).not.toBeNull();

    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- The user is Dana Park; call her Dana.\nSource: ChatGPT");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Only this bot")).toBeUndefined();
    await click("Add to memory");
    const post = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(post[0]).toBe("/api/about-you");
    expect(JSON.parse(String(post[1].body))).toEqual({ text: "- The user is Dana Park; call her Dana.\nSource: ChatGPT" });
    expect(host.textContent).not.toContain("Bring what ChatGPT");
    const done = host.querySelector("[data-import-saved]")!;
    expect(done.textContent).toContain("Added 2 facts from ChatGPT · All my bots");
    expect(done.textContent).toContain("Left out 1 that looked like passwords or keys.");
    expect(host.querySelector("[data-import-skipped]")).toBeNull();
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("From ChatGPTImported Nov 30");
    expect(host.querySelector("textarea")).toBeNull();
    await click("Add another AI");
    expect(host.querySelector("textarea")?.value).toBe("");
    expect(host.querySelector("[data-about-you-source]")).not.toBeNull();
  });

  it("keeps the copy tap area real and shows focus only for the keyboard", async () => {
    await render();
    await click("See the prompt");
    const copy = button("Copy Prompt");
    expect(copy.className).toContain("[@media(pointer:coarse)]:after:content-['']");
    expect(copy.classList.contains("hover:bg-raised-hover")).toBe(true);
    const prompt = host.querySelector<HTMLElement>("[tabindex='0']")!;
    expect(prompt.className).not.toMatch(/(^|\s)focus:outline-none/);
    expect(prompt.className).toContain("focus-visible:outline-none");
    expect(prompt.className).toContain("focus-visible:ring-2 focus-visible:ring-accent/50");
  });

  it("shows the whole prompt in a box that grows to fit it, with no scrollbar, on a distinct surface", async () => {
    await render();
    await click("See the prompt");
    const prompt = host.querySelector<HTMLElement>("[tabindex='0']")!;
    expect(prompt.textContent).toBe(en["aboutYou.prompt"]);
    expect(prompt.className).not.toMatch(/(^|\s)(max-)?h-/);
    expect(prompt.className).not.toMatch(/(^|\s)overflow-/);
    expect(prompt.parentElement!.className).toContain("bg-raised");
    expect(host.querySelector("textarea")!.className).toContain("bg-inset");
  });

  it("lets a long paste scroll inside the capped box", async () => {
    await render();
    await type(Array.from({ length: 40 }, (_, i) => `- Note ${i + 1}`).join("\n"));
    const box = host.querySelector("textarea")!;
    expect(box.classList.contains("max-h-[240px]")).toBe(true);
    expect(box.classList.contains("overflow-y-auto")).toBe(true);
  });

  const type = (value: string) => act(async () => {
    const box = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const later = () => {
    let release!: () => void;
    return { gate: new Promise<void>((resolve) => { release = resolve; }), release: () => act(async () => release()) };
  };

  it("a save whose answer is lost says it couldn't confirm, then shows the list as saved", async () => {
    await render();
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "- Speaks Korean and English.\nSource: ChatGPT");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const answer = request.getMockImplementation()!;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method !== "POST") return answer(path, init);
      saved = sources;
      throw new TypeError("Failed to fetch");
    });
    await click("Add to memory");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Couldn't confirm the save. Check the list before adding it again.");
    expect(host.textContent).not.toContain("Nothing was changed");
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("From ChatGPT");
  });

  it("keeps an import when the first list answers after it", async () => {
    const first = later();
    const served = request.getMockImplementation()!;
    let lists = 0;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path !== "/api/about-you" || init?.method || lists++) return served(path, init);
      await first.gate;
      return Response.json({ sources: [] });
    });
    await render();
    await type("- The user is Dana Park; call her Dana.");
    await click("Add to memory");
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("From ChatGPT");
    await first.release();
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("From ChatGPT");
  });

  it("locks the paste while it imports across a remount", async () => {
    const post = later();
    const served = request.getMockImplementation()!;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") await post.gate;
      return served(path, init);
    });
    await render();
    await type("- The user is Dana Park; call her Dana.");
    await click("Add to memory");
    expect(host.querySelector("textarea")!.disabled).toBe(true);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(host.querySelector("textarea")!.disabled).toBe(true);
    expect(button("Add to memory").disabled).toBe(true);
    await post.release();
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("From ChatGPT");
    expect(host.querySelector("textarea")?.value).toBe("");
  });

  it("removes a source only after a confirm that names its facts, and Cancel keeps them", async () => {
    saved = sources;
    await render();
    expect(host.textContent).toContain("From ChatGPT");
    const deleted = () => request.mock.calls.some(([path, init]) => path === "/api/about-you/sources/ChatGPT" && init?.method === "DELETE");
    const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
    const inDialog = (label: string) => [...dialog()!.querySelectorAll("button")].find((node) => node.textContent === label)!;
    await click("Remove");
    expect(deleted()).toBe(false);
    expect(dialog()?.textContent).toContain("Remove all 2 facts from ChatGPT?");
    await act(async () => inDialog("Cancel").click());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(deleted()).toBe(false);
    expect(host.textContent).toContain("From ChatGPT");
    await click("Remove");
    await act(async () => inDialog("Remove").click());
    expect(deleted()).toBe(true);
    expect(host.querySelector("[data-about-you-source]")).toBeNull();
    expect(host.querySelector("[data-import-card] textarea")).not.toBeNull();
  });

  it("a paste with no facts is not called a success", async () => {
    request.mockImplementation(async (_path: string, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ source: "ChatGPT", found: 0, added: 0, duplicates: 0, hidden: 0, flagged: [], sources: [] })
      : Response.json({ sources: [] }));
    await render();
    await type("Source: ChatGPT");
    await click("Add to memory");
    const note = host.querySelector('[role="status"]')!;
    expect(note.textContent).toBe("No facts found in that reply.");
    expect(note.classList.contains("text-success")).toBe(false);
    expect(host.querySelector("[data-import-saved]")).toBeNull();
  });

  it("a paste that adds nothing new says so instead of calling it a success", async () => {
    request.mockImplementation(async (_path: string, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ source: "ChatGPT", found: 2, added: 0, duplicates: 2, hidden: 0, flagged: [], sources })
      : Response.json({ sources }));
    await render();
    expect(button("Add More")).toBeUndefined();
    await type("- The user is Dana Park; call her Dana.\n- Speaks Korean and English.\nSource: ChatGPT");
    await click("Add to memory");
    const note = host.querySelector('[role="status"]')!;
    expect(note.textContent).toBe("Nothing new. It was all saved already.");
    expect(note.classList.contains("text-success")).toBe(false);
  });

  it("the success line and the Imported Memories heading read in Korean too", async () => {
    localStorage.setItem("omb-locale", "ko");
    await render();
    await type("- The user is Dana Park; call her Dana.\nSource: ChatGPT");
    await click("메모리에 추가");
    expect(host.querySelector("[data-import-saved]")?.textContent).toContain("ChatGPT에서 2개 추가 · 모든 봇");
    expect(host.textContent).toContain("가져온 메모리");
  });

  it("the sources sit under a small Imported Memories heading, above the first row, only once there is one", async () => {
    await render();
    expect(host.textContent).not.toContain("Imported Memories");
    await act(async () => root.unmount());
    root = createRoot(host);
    saved = sources;
    await render();
    const heading = [...host.querySelectorAll("div")].find((node) => node.textContent === "Imported Memories")!;
    expect(heading.className).toContain("text-[13px] font-medium text-ink");
    expect(heading.compareDocumentPosition(host.querySelector("[data-about-you-source]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("each source says when it was imported, in Korean too, and nothing above the list", async () => {
    saved = [...sources, { source: "Claude", facts: ["Plays cello."], date: "2026-11-28" }];
    await render();
    expect([...host.querySelectorAll("[data-about-you-source]")].map((row) => row.textContent)).toEqual([
      "From ChatGPTImported Nov 30ViewRemove",
      "From ClaudeImported Nov 28ViewRemove",
    ]);
    expect(host.textContent).not.toMatch(/facts|ride in every chat|Every bot knows this/);
    await act(async () => root.unmount());
    root = createRoot(host);
    localStorage.setItem("omb-locale", "ko");
    await render();
    expect(host.querySelector("[data-about-you-source]")?.textContent).toContain("11월 30일에 가져옴");
  });
});
