// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { forgetTranslations, useTranslationAvailable } from "@/lib/room-translate";
import type { RoomLine } from "@/lib/team-rooms";
import * as language from "../../shared/message-language";

import { AutoTranslateRow } from "./RoomAlertsRow";
import { RoomLineTranslation, RoomTranslateButton, RoomTranslationText, TeamRoomTranscript } from "./TeamRoomRow";

const readiness = vi.hoisted(() => ({ instances: [] as unknown[], config: null as unknown }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: readiness }),
}));

const lines: RoomLine[] = [
  { id: "mirror-1", entryId: "e1", at: 1, author: { kind: "person", id: "mina", name: "Mina Park" }, text: "자료를 정리했어요.\n함께 확인해 주세요.", files: [] },
  { id: "mirror-2", entryId: "e2", at: 2, author: { kind: "person", id: "daniel", name: "Daniel Cho" }, text: "The checklist is ready.", files: [] },
  { id: "mirror-3", entryId: "e3", at: 3, author: { kind: "host", id: "host", name: "Edward" }, text: "고마워요!", files: [] },
];
let host: HTMLDivElement;
let root: Root;
let available = true;
let generate: () => Promise<Response>;
const fetch = vi.fn((path: string, init?: RequestInit) => path.includes("/entries/") && path.endsWith("/translate") && init?.method === "POST"
  ? generate() : Promise.resolve(new Response(JSON.stringify({ available }))));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetch);
  fetch.mockClear();
  forgetTranslations();
  readiness.instances = [];
  readiness.config = null;
  available = true;
  generate = async () => new Response(JSON.stringify({ text: "The materials are ready.\nPlease review them together." }));
  applyLocale("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  applyLocale("en");
  vi.unstubAllGlobals();
});

async function render(shown = lines, base = "/api/rooms/r1") {
  await act(async () => root.render(createElement(TeamRoomTranscript, { onReply: () => {}, lines: shown, mine: (line) => line.author.kind === "host", base, label: "Launch week" })));
}

const button = () => host.querySelector<HTMLButtonElement>('button[data-room-translate]');

describe("teammate translation", () => {
  it("builds one name search for 200 rows and a new one when the roster changes", async () => {
    const build = vi.spyOn(language, "translationNames");
    const messages = Array.from({ length: 200 }, (_, i) => ({ ...lines[0]!, id: String(i), entryId: String(i), text: `@총무실장 ready ${i}` }));
    const draw = async (reactionNames: Map<string, string>) => act(async () => root.render(createElement(TeamRoomTranscript, {
      base: "/api/rooms/r1", label: "Planning", lines: messages, mine: () => false, onReply: () => {}, reactionNames,
    })));
    try {
      const names = new Map([["bot:b", "총무실장"]]);
      await draw(names);
      expect(host.querySelectorAll("[data-team-room-content]")).toHaveLength(200);
      expect(button()).toBeNull();
      expect(build).toHaveBeenCalledTimes(1);
      await draw(names);
      expect(build).toHaveBeenCalledTimes(1);
      await draw(new Map());
      expect(build).toHaveBeenCalledTimes(2);
      expect(button()).not.toBeNull();
    } finally {
      build.mockRestore();
    }
  });

  it("drops a local bubble's translation when its source text changes", async () => {
    const props = { base: "/api/rooms/r1", entryId: "m-b1", canTranslate: true, children: (translation: Parameters<typeof RoomTranslationText>[0]["translation"] | null) => translation && [
      createElement(RoomTranslateButton, { key: "button", translation }),
      createElement(RoomTranslationText, { key: "text", translation, markdown: false }),
    ] };
    await act(async () => root.render(createElement(RoomLineTranslation, { ...props, text: "준비됐어요." })));
    await act(async () => button()!.click());
    expect(host.querySelector("[data-room-translation]")).not.toBeNull();
    await act(async () => root.render(createElement(RoomLineTranslation, { ...props, text: "내용을 수정했어요." })));
    expect(host.querySelector("[data-room-translation]")).toBeNull();
    await act(async () => button()!.click());
    expect(fetch.mock.calls.filter(([path]) => path.includes("/entries/"))).toHaveLength(2);
  });

  it.each([undefined, "me", "mina"])("translates a bot with owner %s on the joined side", async (owner) => {
    const bot: RoomLine = { id: "mirror-bot", entryId: "bot-entry", at: 1, author: { kind: "bot", id: "b1", name: "Rando", ...(owner ? { owner } : {}) }, text: "출시 준비를 모두 마쳤어요. (For Eddie: ready)", files: [] };
    await render([bot, { ...bot, id: "english", entryId: "english-entry", text: "The checklist is ready." }], "/api/joined/rooms/r1");
    expect(host.querySelectorAll("[data-room-translate]")).toHaveLength(1);
    await act(async () => button()!.click());
    expect(host.querySelector("[data-room-translation]")?.textContent).toContain("The materials are ready.");
    expect(fetch).toHaveBeenCalledWith("/api/joined/rooms/r1/entries/bot-entry/translate", expect.objectContaining({ body: '{"lang":"en"}' }));
    expect(host.textContent).toContain(bot.text);
  });

  it.each(["instances", "config"] as const)("refreshes availability after %s changes without focus", async (field) => {
    available = false;
    await render();
    expect(button()).toBeNull();
    available = true;
    if (field === "instances") readiness.instances = [{ ready: true }];
    else readiness.config = { gemini: { configured: true } };
    await render();
    expect(button()).not.toBeNull();
    available = false;
    if (field === "instances") readiness.instances = [];
    else readiness.config = { gemini: { configured: false } };
    await render();
    expect(button()).toBeNull();
  });

  it("keeps a host row's shown translation while an engine recheck is in flight, and skips the recheck on a usage report", async () => {
    const engine = { instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available" }, models: { default: "", options: [] } };
    const HostRow = () => createElement(RoomLineTranslation, { base: "/api/rooms/r1", entryId: "m-b1", text: "준비됐어요.", canTranslate: useTranslationAvailable("/api/rooms/r1"), children: (translation) => translation && [
      createElement(RoomTranslateButton, { key: "button", translation }),
      createElement(RoomTranslationText, { key: "text", translation, markdown: true }),
    ] });
    readiness.instances = [engine];
    await act(async () => root.render(createElement(HostRow)));
    await act(async () => button()!.click());
    const shown = () => host.querySelector("[data-room-translation]")?.textContent ?? "";
    const checks = () => fetch.mock.calls.filter(([path]) => path === "/api/rooms/r1/translate").length;
    let answer!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const engines = [engine, { ...engine, instanceId: "codex", driverKind: "codex" }];
    readiness.instances = engines;
    await act(async () => root.render(createElement(HostRow)));
    expect(shown()).toContain("The materials are ready.");
    await act(async () => answer(new Response(JSON.stringify({ available: true }))));
    expect(shown()).toContain("The materials are ready.");
    const before = checks();
    readiness.instances = engines.map((row) => ({ ...row, rateLimits: { windows: [], observedAt: "2026-11-16T00:00:00Z" } }));
    await act(async () => root.render(createElement(HostRow)));
    expect(checks()).toBe(before);
    expect(shown()).toContain("The materials are ready.");
    expect(button()).not.toBeNull();
  });

  it("shows only the other-language button and keeps the original through show and hide", async () => {
    await render();
    expect(host.querySelectorAll("button[data-room-translate]")).toHaveLength(1);
    expect([...button()!.closest("[data-message-hover-actions]")!.querySelectorAll("button")].map((item) => item.getAttribute("aria-label"))).toEqual(["Copy message", "Reply to message", "Translate"]);
    expect(host.querySelector("[data-team-room-content] button")).toBeNull();
    expect(button()?.getAttribute("aria-label")).toBe("Translate");
    await act(async () => button()!.click());
    expect(host.textContent).toContain("The materials are ready.");
    expect(host.textContent).toContain(lines[0]!.text);
    expect(button()?.getAttribute("aria-label")).toBe("Show original");
    expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/entries/e1/translate", expect.objectContaining({ body: '{"lang":"en"}' }));
    await act(async () => button()!.click());
    expect(host.textContent).not.toContain("The materials are ready.");
    expect(host.textContent).toContain(lines[0]!.text);
    await act(async () => button()!.click());
    expect(fetch.mock.calls.filter(([path, init]) => path.includes("/entries/") && init?.method === "POST")).toHaveLength(1);
  });

  it("shows translating, permits hiding while pending, and renders output as plain text", async () => {
    let release!: (response: Response) => void;
    generate = () => new Promise((resolve) => { release = resolve; });
    await render();
    await act(async () => button()!.click());
    expect(host.textContent).toContain("Translating…");
    await act(async () => button()!.click());
    await act(async () => release(new Response(JSON.stringify({ text: '<img src=x onerror="alert(1)">Ready' }))));
    expect(host.textContent).not.toContain("<img");
    await act(async () => button()!.click());
    expect(host.textContent).toContain('<img src=x onerror="alert(1)">Ready');
    expect(host.querySelector("img")).toBeNull();
  });

  it("switches target language and offers retry text in Korean", async () => {
    await render();
    await act(async () => button()!.click());
    applyLocale("ko");
    await render();
    expect(host.textContent).not.toContain("The materials are ready.");
    expect(host.querySelectorAll("button[data-room-translate]")).toHaveLength(1);
    expect(button()?.getAttribute("aria-label")).toBe("번역");
    generate = async () => new Response('{}', { status: 502 });
    await act(async () => button()!.click());
    expect(host.textContent).toContain("번역하지 못했어요. 탭해서 다시 시도하세요.");
    generate = async () => new Response(JSON.stringify({ text: "체크리스트가 준비됐어요." }));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-room-translation] button')!.click());
    expect(host.textContent).toContain("체크리스트가 준비됐어요.");
  });

  it("renders a bot line's translation through Markdown like its original", async () => {
    const bot: RoomLine = { id: "mirror-bot", entryId: "bot-entry", at: 1, author: { kind: "bot", id: "b1", name: "Rando" }, text: "Status:\n\n- **Workers** are done\n- Tests pass", files: [] };
    generate = async () => new Response(JSON.stringify({ text: "상태:\n\n- **작업자**가 끝났어요\n- 테스트 통과" }));
    applyLocale("ko");
    await render([bot]);
    await act(async () => button()!.click());
    const translated = host.querySelector("[data-room-translation]")!;
    expect([...translated.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["작업자가 끝났어요", "테스트 통과"]);
    expect(translated.querySelector("strong")?.textContent).toBe("작업자");
    expect(translated.textContent).not.toContain("**");
  });

  it("renders HTML in a bot line's translation as text", async () => {
    const bot: RoomLine = { id: "mirror-bot", entryId: "bot-entry", at: 1, author: { kind: "bot", id: "b1", name: "Rando" }, text: "All set.", files: [] };
    generate = async () => new Response(JSON.stringify({ text: '<img src=x onerror="alert(1)">준비됐어요' }));
    applyLocale("ko");
    await render([bot]);
    await act(async () => button()!.click());
    const translated = host.querySelector("[data-room-translation]")!;
    expect(translated.querySelector("img, script")).toBeNull();
    expect(translated.textContent).toContain("준비됐어요");
  });

  it("keeps a person line's translation as linked plain text", async () => {
    generate = async () => new Response(JSON.stringify({ text: "- **not bold**\nhttps://example.com" }));
    await render();
    await act(async () => button()!.click());
    const translated = host.querySelector("[data-room-translation]")!;
    expect(translated.querySelector("li, strong")).toBeNull();
    expect(translated.textContent).toContain("- **not bold**");
    expect(translated.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
  });

  describe("what stays and what comes by itself", () => {
    type Saved = Record<string, { text: string; shown: boolean }>;
    type Asked = { lang: string; ids: string[]; auto?: boolean };
    let saved: Saved;
    let auto: boolean;
    let translated: (ids: string[]) => Promise<Response>;
    const asked = () => fetch.mock.calls.filter(([path, init]) => path.endsWith("/r1/translate") && init?.method === "POST").map(([, init]): Asked => JSON.parse(String(init!.body)));
    const shown = () => [...host.querySelectorAll("[data-room-translation]")].map((item) => item.textContent);
    const line = (id: string, text: string): RoomLine => ({ id: `mirror-${id}`, entryId: id, at: 10, author: { kind: "person", id: "mina", name: "Mina Park" }, text, files: [] });
    const leave = () => act(async () => root.render(null));
    beforeEach(() => {
      saved = {};
      auto = false;
      translated = async (ids) => {
        for (const id of ids) saved[id] = { text: `Translated ${id}`, shown: true };
        return Response.json({ lines: saved });
      };
      fetch.mockImplementation((path, init) => {
        if (init?.method === "PUT") return Promise.resolve(Response.json({}));
        if (path.includes("/entries/")) return generate();
        if (init?.method !== "POST") return Promise.resolve(Response.json({ available, auto: auto || undefined }));
        const body: Asked = JSON.parse(String(init.body));
        if (body.auto) return translated(body.ids);
        return Promise.resolve(Response.json({ lines: Object.fromEntries(Object.entries(saved).filter(([id]) => body.ids.includes(id))), wanted: auto ? body.ids.filter((id) => !saved[id]) : [] }));
      });
    });

    it("hides an old translation and its button as soon as the joined roster arrives", async () => {
      const text = "@법률 · 강아지 @법률 · 김채송화 @비서실장 Please check with 유진 and 민서.";
      const message = { ...line("old", text), author: { kind: "person" as const, id: "past", name: "민서" } };
      saved.old = { text: "Old English copy", shown: true };
      const draw = async (reactionNames?: Map<string, string>) => act(async () => root.render(createElement(TeamRoomTranscript, {
        base: "/api/joined/rooms/r1", label: "Planning", lines: [message], mine: () => false, onReply: () => {}, reactionNames,
      })));
      await draw();
      expect(shown()).toEqual(["Old English copy"]);
      await draw(new Map([["bot:short", "법률"], ["bot:b", "법률 · 강아지"], ["bot:c", "법률 · 김채송화"], ["bot:d", "비서실장"], ["person:p", "유진"]]));
      expect(shown()).toEqual([]);
      expect(button()).toBeNull();
    });

    it.each([["en", "Thanks @법률 · 강아지 and 비서실장!"], ["ko", "@Share of Model Chief of Staff 확인했어요."], ["ko", "@Share of Model Chief of Staff에게 전달해 주세요."]] as const)("skips a hosted line in %s with foreign names", async (lang, text) => {
      applyLocale(lang);
      const props = { base: "/api/rooms/r1", entryId: "old", text, withoutNames: language.translationNames(null, ["법률", "법률 · 강아지", "비서실장", "Share of Model Chief of Staff"]).without, canTranslate: true };
      await act(async () => root.render(createElement(RoomLineTranslation, { ...props, children: (translation) => translation && createElement(RoomTranslateButton, { translation }) })));
      expect(button()).toBeNull();
      expect(asked()).toEqual([]);
    });

    it.each([false, true])("shows only the English @everyone line's translation in Korean: joined=%s", async (joined) => {
      applyLocale("ko");
      const messages = [line("old", "@everyone 확인 부탁드려요"), line("new", "@everyone please check")];
      saved.old = { text: "Duplicate", shown: true };
      saved.new = { text: "@everyone 확인해 주세요.", shown: true };
      if (joined) {
        await render(messages, "/api/joined/rooms/r1");
      } else {
        await act(async () => root.render(messages.map(({ text, entryId }) => createElement(RoomLineTranslation, {
          key: entryId, base: "/api/rooms/r1", entryId, text, canTranslate: true, children: (translation) => translation && [
            createElement(RoomTranslateButton, { key: "button", translation }),
            createElement(RoomTranslationText, { key: "text", translation, markdown: false }),
          ],
        }))));
      }
      expect(host.querySelectorAll("[data-room-translate]")).toHaveLength(1);
      expect(shown()).toEqual(["@everyone 확인해 주세요."]);
      expect(asked().flatMap(({ ids }) => ids)).toEqual(["new"]);
    });

    it.each([
      "@계약 · 이보라 @총무실장 PR merge 해주세요",
      "@총무실장 ```\nls\n```",
      "@계약 · 이보라 @총무실장 https://a.kr",
    ].flatMap((text) => [false, true].map((joined) => ({ text, joined }))))("keeps readable Korean lines button-free: $text joined=$joined", async ({ text, joined }) => {
      applyLocale("ko");
      const names = ["계약", "계약 · 이보라", "총무실장"];
      saved.old = { text: "PR을 병합해 주세요.", shown: true };
      if (joined) {
        await act(async () => root.render(createElement(TeamRoomTranscript, {
          base: "/api/joined/rooms/r1", label: "Planning", lines: [line("old", text)], mine: () => false, onReply: () => {},
          reactionNames: new Map(names.map((name, i) => [`bot:${i}`, name])),
        })));
      } else {
        const props = { base: "/api/rooms/r1", entryId: "old", text, withoutNames: language.translationNames(null, names).without, canTranslate: true };
        await act(async () => root.render(createElement(RoomLineTranslation, { ...props, children: (translation) => translation && createElement(RoomTranslateButton, { translation }) })));
      }
      expect(button()).toBeNull();
      expect(shown()).toEqual([]);
      expect(asked()).toEqual([]);
    });

    it("shows a translation at once after another chat, and the original stays chosen", async () => {
      await render();
      await act(async () => button()!.click());
      await leave();
      act(() => root.render(createElement(TeamRoomTranscript, { onReply: () => {}, lines, mine: (each) => each.author.kind === "host", base: "/api/rooms/r1", label: "Launch week" })));
      expect(shown()).toEqual(["The materials are ready.\nPlease review them together."]);
      await act(async () => button()!.click());
      expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/entries/e1/translate", expect.objectContaining({ method: "PUT", body: '{"lang":"en","shown":false}' }));
      await leave();
      await render();
      expect(shown()).toEqual([]);
      expect(button()?.getAttribute("aria-label")).toBe("Translate");
      expect(fetch.mock.calls.filter(([path, init]) => path.includes("/entries/") && init?.method === "POST")).toHaveLength(1);
    });

    it("shows what this PC saved after a restart, also with no AI to ask", async () => {
      available = false;
      saved = { e1: { text: "The materials are ready.", shown: true } };
      await render();
      expect(shown()).toEqual(["The materials are ready."]);
      expect(button()?.getAttribute("aria-label")).toBe("Show original");
      expect(asked()).toEqual([{ lang: "en", ids: ["e1"] }]);
      forgetTranslations();
      saved.e1!.shown = false;
      await leave();
      await render();
      expect(shown()).toEqual([]);
      expect(button()?.getAttribute("aria-label")).toBe("Translate");
      expect(fetch.mock.calls.some(([path]) => path.includes("/entries/"))).toBe(false);
    });

    it("drops a line's translation when its text changes", async () => {
      await render();
      await act(async () => button()!.click());
      expect(shown()).toHaveLength(1);
      await render([{ ...lines[0]!, text: "내용을 수정했어요." }, ...lines.slice(1)]);
      expect(shown()).toEqual([]);
    });

    it("asks for every line of an opened chat together", async () => {
      await render([line("a", "하나예요."), line("b", "둘이에요."), line("c", "Three."), line("d", "넷이에요.")]);
      expect(asked()).toEqual([{ lang: "en", ids: ["a", "b", "d"] }]);
      expect(shown()).toEqual([]);
    });

    it("translates new lines by itself when the switch is on, with the original one tap away", async () => {
      auto = true;
      await render([line("a", "하나예요."), line("b", "둘이에요.")]);
      expect(shown()).toEqual(["Translated a", "Translated b"]);
      expect(asked()).toEqual([{ lang: "en", ids: ["a", "b"] }, { lang: "en", ids: ["a", "b"], auto: true }]);
      await act(async () => button()!.click());
      expect(shown()).toEqual(["Translated b"]);
      expect(host.textContent).toContain("하나예요.");
    });

    it("puts lines that come while it works into one next request", async () => {
      auto = true;
      const answers: Array<() => void> = [];
      const finish = translated;
      translated = (ids) => new Promise((resolve) => answers.push(() => resolve(finish(ids))));
      let all = [line("a", "하나예요.")];
      await render(all);
      for (const id of ["b", "c", "d"]) await render(all = [...all, line(id, `${id} 준비됐어요.`)]);
      expect(host.textContent).not.toContain("Translating…");
      expect(asked().filter((each) => each.auto)).toEqual([{ lang: "en", ids: ["a"], auto: true }]);
      await act(async () => answers.shift()!());
      await act(async () => answers.shift()!());
      expect(asked().filter((each) => each.auto).map((each) => each.ids)).toEqual([["a"], ["b", "c", "d"]]);
      expect(shown()).toEqual(["Translated a", "Translated b", "Translated c", "Translated d"]);
    });

    it("leaves Show original chosen on a line that waits its turn, whatever Auto translate brings", async () => {
      auto = true;
      const answers: Array<() => void> = [];
      const finish = translated;
      translated = (ids) => new Promise((resolve) => answers.push(() => resolve(finish(ids))));
      let tapped!: (response: Response) => void;
      generate = () => new Promise((resolve) => { tapped = resolve; });
      await render([line("a", "하나예요.")]);
      await render([line("a", "하나예요."), line("b", "둘이에요.")]);
      const second = () => host.querySelectorAll<HTMLButtonElement>("button[data-room-translate]")[1]!;
      await act(async () => second().click());
      await act(async () => second().click());
      await act(async () => answers.shift()!());
      await act(async () => answers.shift()!());
      expect(shown()).toEqual(["Translated a"]);
      await act(async () => tapped(Response.json({ text: "Translated b" })));
      expect(shown()).toEqual(["Translated a"]);
      expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/entries/b/translate", expect.objectContaining({ method: "PUT", body: '{"lang":"en","shown":false}' }));
      await act(async () => second().click());
      expect(shown()).toEqual(["Translated a", "Translated b"]);
    });

    it("leaves Show original chosen while the PC still has to save it, and saves the last choice last", async () => {
      await render();
      await act(async () => button()!.click());
      saved = { e1: { text: "The materials are ready.\nPlease review them together.", shown: true } };
      const choices: Array<{ shown: boolean; done: () => void }> = [];
      const others = fetch.getMockImplementation()!;
      fetch.mockImplementation((path, init) => init?.method !== "PUT" ? others(path, init)
        : new Promise((resolve) => choices.push({ shown: JSON.parse(String(init.body)).shown, done: () => resolve(Response.json({})) })));
      await act(async () => button()!.click());
      await leave();
      await render();
      expect(shown()).toEqual([]);
      await act(async () => button()!.click());
      await act(async () => button()!.click());
      expect(choices.map((each) => each.shown)).toEqual([false]);
      for (let each = 0; each < 3; each++) await act(async () => choices[each]!.done());
      expect(choices.map((each) => each.shown)).toEqual([false, true, false]);
      expect(shown()).toEqual([]);
    });

    it("forgets what left the screen long ago, and shows it again from what the PC saved", async () => {
      auto = true;
      const chat = (number: number) => Array.from({ length: 40 }, (_, index) => line(`c${number}-${index}`, `${number}번 방 ${index}번 준비됐어요.`));
      const pinned = createElement(RoomLineTranslation, { base: "/api/rooms/r1", entryId: "pinned", text: "공지예요.", canTranslate: true, children: (translation) => createElement("i", null, translation?.text) });
      const open = (number: number) => act(async () => root.render([
        createElement("div", { key: "pinned" }, pinned),
        createElement(TeamRoomTranscript, { key: number, onReply: () => {}, lines: chat(number), mine: () => false, base: "/api/rooms/r1", label: "Launch week" }),
      ]));
      for (let number = 0; number < 30; number++) await open(number);
      expect(host.querySelector("i")?.textContent).toBe("Translated pinned");
      const asks = asked().filter((each) => each.auto).length;
      const others = fetch.getMockImplementation()!;
      const looks: Array<() => void> = [];
      fetch.mockImplementation((path, init) => init?.method === "POST" ? new Promise((resolve) => looks.push(() => resolve(others(path, init)))) : others(path, init));
      await open(28);
      expect(shown()).toHaveLength(40);
      await open(0);
      expect(shown()).toEqual([]);
      await act(async () => { for (const answer of looks) answer(); });
      expect(shown()).toHaveLength(40);
      expect(asked().filter((each) => each.auto)).toHaveLength(asks);
    });

    it("keeps the normal button and says nothing when the AI is out of usage", async () => {
      auto = true;
      translated = async () => Response.json({ lines: {} });
      const all = [line("a", "하나예요."), line("b", "둘이에요.")];
      await render(all);
      expect(shown()).toEqual([]);
      expect([...host.querySelectorAll("button[data-room-translate]")].map((each) => each.getAttribute("aria-label"))).toEqual(["Translate", "Translate"]);
      await leave();
      await render(all);
      expect(asked().filter((each) => each.auto)).toHaveLength(1);
      await act(async () => button()!.click());
      expect(shown()).toEqual(["The materials are ready.\nPlease review them together."]);
    });
  });

  it("has no translate button without an engine", async () => {
    available = false;
    await render();
    expect(button()).toBeNull();
    expect(host.querySelector("[data-room-translate-gutter]")).toBeNull();
  });
});

describe("the Auto translate switch", () => {
  let auto: boolean;
  let refuse: boolean;
  const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]');
  /** A chat asks whether it can translate; its details show the switch. */
  function Chat({ base }: { base: string }) {
    useTranslationAvailable(base);
    return createElement(AutoTranslateRow, { base });
  }
  const open = (base: string) => act(async () => root.render(createElement(Chat, { base })));
  beforeEach(() => {
    auto = false;
    refuse = false;
    fetch.mockImplementation(async (_path, init) => init?.method === "PUT" && refuse ? new Response("{}", { status: 500 }) : Response.json({ available, auto: auto || undefined }));
  });

  it.each([["en", "Auto translate"], ["ko", "자동 번역"]] as const)("is off at first and saves a tap for this group only, in %s", async (locale, label) => {
    applyLocale(locale);
    await open("/api/joined/rooms/r1");
    expect(host.textContent).toContain(label);
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle()!.click());
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    expect(fetch).toHaveBeenLastCalledWith("/api/joined/rooms/r1/translate", expect.objectContaining({ method: "PUT", body: '{"auto":true}' }));
    await open("/api/rooms/r2");
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await act(async () => { auto = true; window.dispatchEvent(new Event("focus")); });
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
  });

  it("goes back when the PC did not save it", async () => {
    refuse = true;
    await open("/api/rooms/r1");
    await act(async () => toggle()!.click());
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  });

  describe.each(["/api/rooms/r1", "/api/joined/rooms/r1"])("what it shows for %s", (base) => {
    const state = () => toggle()!.getAttribute("aria-checked");
    const press = () => act(async () => toggle()!.click());
    /** Answers to status questions and saves, each held until the test lets it go. */
    let saves: Array<(result?: "refused" | "lost") => Promise<void>>;
    beforeEach(() => {
      saves = [];
      fetch.mockImplementation((_path, init) => {
        if (init?.method !== "PUT") return Promise.resolve(Response.json({ available, auto: auto || undefined }));
        const next: boolean = JSON.parse(String(init.body)).auto;
        return new Promise((resolve, reject) => saves.push((result) => act(async () => {
          if (result !== "refused") auto = next;
          if (result === "lost") reject(new TypeError("Failed to fetch"));
          else resolve(result ? new Response("{}", { status: 500 }) : Response.json({ available, auto: auto || undefined }));
        })));
      });
    });

    it.each([false, true])("stays as pressed when an older status answer comes late, on at first: %s", async (first) => {
      auto = first;
      await open(base);
      for (const lateAfterSave of [true, false]) {
        const before = state() === "true";
        let late!: () => void;
        const old = Response.json({ available, auto: before || undefined });
        fetch.mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve(old); }));
        await act(async () => { window.dispatchEvent(new Event("focus")); });
        await press();
        if (lateAfterSave) await saves.at(-1)!();
        await act(async () => late());
        expect(state()).toBe(String(!before));
        if (!lateAfterSave) await saves.at(-1)!();
        expect([state(), auto]).toEqual([String(!before), !before]);
      }
    });

    it.each([false, true])("ends as the last of two quick presses, here and on the PC, on at first: %s", async (first) => {
      auto = first;
      await open(base);
      await press();
      await press();
      expect(state()).toBe(String(first));
      expect(saves).toHaveLength(1);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await saves[0]!();
      expect(state()).toBe(String(first));
      await saves[1]!();
      expect([state(), auto]).toEqual([String(first), first]);
    });

    it.each([false, true])("goes back to what the PC has when a save fails, on at first: %s", async (first) => {
      auto = first;
      await open(base);
      await press();
      await press();
      await saves[0]!();
      await saves[1]!("refused");
      expect([state(), auto]).toEqual([String(!first), !first]);
      await press();
      await saves[2]!("lost");
      expect([state(), auto]).toEqual([String(first), first]);
      await press();
      await press();
      await press();
      await saves[3]!("refused");
      expect(state()).toBe(String(!first));
      await saves[4]!();
      await saves[5]!();
      expect([state(), auto]).toEqual([String(!first), !first]);
    });
  });

  it("is not there with no AI to translate, unless it is on", async () => {
    available = false;
    await open("/api/rooms/r1");
    expect(toggle()).toBeNull();
    auto = true;
    await open("/api/rooms/r2");
    expect(toggle()).not.toBeNull();
  });
});
