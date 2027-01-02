import "@/components/ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { BUILT_REMINDER } from "../../shared/pane-note";
import { shownWorkers, workerRuns, type WorkerShownState } from "@/lib/worker-runs";
import type { GroupJobsInput, JobLine } from "@/lib/group-jobs";
import { ProviderMark } from "./ProviderIcons";
import { applyLocale } from "@/lib/i18n";
import { PHONE_SHEET_MAX, SWIPE_MOTION_MS } from "@/lib/phone-swipe";
import { contrast, hex } from "@/lib/terminal-appearance";
import { PeoplePage, WORKER_STATUS, WorkerChip, WorkerPage, WorkerRow, listedFor, useSharedWorkers, useShareWorkers, useWorkerRows, type PeopleRoster, type ShownRun, type WorkerSource } from "./WorkerRows";
import { MediaViewer } from "./MediaViewer";
import { activeMemberWorkers } from "./MemberWorkers";
import { paint, PLAYWRIGHT } from "./paint.test-dom";
import { hostRoomBase, joinedRoomBase, roomPictureUrl } from "@/lib/team-rooms";

// round 1's crest read the whole store; this stand-in keeps the render count honest against it
const store = vi.hoisted(() => ({ state: null as null | { bots: unknown[]; groups: unknown[] }, listeners: new Set<() => void>() }));
vi.mock("@/state/store", async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { store.listeners.add(listener); return () => { store.listeners.delete(listener); }; };
  return { ...await original<typeof import("@/state/store")>(), useOptionalStore: () => { const state = useSyncExternalStore(subscribe, () => store.state); return state && { state }; } };
});
const faces = vi.hoisted(() => ({ drawn: 0 }));
vi.mock("./Avatar", async (original) => {
  const actual = await original<typeof import("./Avatar")>();
  const { createElement } = await import("react");
  return { ...actual, BotAvatar: (props: Parameters<typeof actual.BotAvatar>[0]) => { faces.drawn++; return createElement(actual.BotAvatar, props); } };
});

const run = (label: string) => {
  const launch: Message = { id: "l1", at: 1, role: "bot", kind: "launch", text: `Launched ${label}\nLabel: ${label}\nWorking folder: C:\\repo\nSession: aaaaaaaa-1` };
  return workerRuns([launch])[0]!;
};

const shown = (nick: string, state: ShownRun["state"], sessionId: string, at: number): ShownRun => {
  const base = run(`${nick} | Opus 5.5 | high`);
  return { run: { ...base, id: sessionId, nick, sessionId, at }, state };
};

describe("useShareWorkers", () => {
  it("keeps one shared source while the chat re-renders with the same workers", async () => {
    const runs: ShownRun[] = [];
    const seen = new Set<WorkerSource | undefined>();
    const readRoster = vi.fn((tick: number) => ({ name: `Crew ${tick}`, people: [], bots: [] }));
    function Host({ tick }: { tick: number }) {
      useShareWorkers("t-share", { name: "Scout", runs, readRoster: () => readRoster(tick) });
      seen.add(useSharedWorkers("t-share"));
      return createElement("i", null, tick);
    }
    const root = createRoot(document.createElement("div"));
    try {
      for (const tick of [1, 2, 3]) await act(async () => root.render(createElement(Host, { tick })));
      seen.delete(undefined);
      expect(seen.size).toBe(1);
      expect(readRoster).not.toHaveBeenCalled();
      expect([...seen][0]?.readRoster?.()?.name).toBe("Crew 3");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("useWorkerRows", () => {
  it("moves to a new note and keeps expansion when older messages mount", async () => {
    const launch: Message = { id: "l1", at: 1, role: "bot", kind: "launch", text: "Launched A | script\nSession: aaaaaaaa-1" };
    const note: Message = { id: "n1", at: 2, role: "bot", kind: "note", text: "[pane aaaaaaaa] [A | script] from Wink (a): BLOCKED A\nWaiting" };
    let current: ReturnType<typeof useWorkerRows>;
    function Rows({ messages, mounted = messages }: { messages: Message[]; mounted?: Message[] }) {
      current = useWorkerRows(workerRuns(messages).map((run) => ({ run, state: run.state })), mounted);
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(Rows, { messages: [launch] })));
      const id = current!.workerAt.get("l1")!.run.id;
      await act(async () => current!.toggle(id));
      await act(async () => root.render(createElement(Rows, { messages: [launch, note] })));
      expect(current!.workerAt.get("l1")).toBeNull();
      expect(current!.workerAt.get("n1")?.run.id).toBe(id);
      expect(current!.open.has(id)).toBe(true);
      await act(async () => root.render(createElement(Rows, { messages: [launch, note], mounted: [note] })));
      await act(async () => root.render(createElement(Rows, { messages: [launch, note] })));
      expect(current!.workerAt.get("n1")?.run.id).toBe(id);
      expect(current!.open.has(id)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("WorkerRow", () => {
  it("opens only the clicked worker on desktop so a missing pane leaves the chat in place", async () => {
    const media = vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
    const launch: Message = { id: "l-1", at: 1, role: "bot", kind: "launch", text: "Launched ROOT | Opus 5.5 | high\nSession: bbbbbbbb-gone" };
    const onOpenTerminalPane = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(WorkerRow, { run: workerRuns([launch])[0]!, state: "working", live: true, onOpenTerminalPane })));
      await act(async () => host.querySelector("button")!.click());
      expect(onOpenTerminalPane).toHaveBeenCalledWith("bbbbbbbb-gone", true);
    } finally {
      await act(async () => root.unmount());
      media.mockRestore();
    }
  });

  it.each([
    ["working", "Working", "text-accent"],
    ["waiting", "Waiting", "text-warning"],
    ["failed", "Didn't finish", "text-danger"],
    ["done", "Done", "text-success"],
    ["ended", "Ended", "text-ink-secondary"],
  ] as const)("shows %s as a drawn mark and a word in its theme color", (state: WorkerShownState, word, tone) => {
    const markup = renderToStaticMarkup(createElement(WorkerRow, { run: run("A | Opus 5.5 | high"), state, live: null }));
    expect(markup).toContain(`data-worker-state="${state}"`);
    expect(markup).toContain(tone);
    const page = document.createElement("div");
    page.innerHTML = markup;
    const status = page.querySelector(`[data-worker-state="${state}"]`)!;
    expect(status.textContent).toBe(word);
    const mark = status.querySelector("[data-worker-mark]")!;
    expect(mark.textContent).toBe("");
    expect(mark.firstElementChild).not.toBeNull();
    expect(WORKER_STATUS[state].text).toBe(tone);
  });

  it.each([
    ["Opus 5.5", "claudeAgent"], ["GPT-6 Astra", "codex"], ["Gemini 3.8", "geminiAgent"], ["Grok 4.7", "grokAgent"], ["Muse 1.3", "museAgent"],
  ])("draws the %s mark exactly as the model picker does", (model, driverKind) => {
    // gradient ids carry the useId of each tree position
    const plain = (markup: string) => markup.replace(/(mark)R\w+/g, "$1");
    const markup = renderToStaticMarkup(createElement(WorkerRow, { run: run(`A | ${model} | high`), state: "waiting", live: null }));
    expect(plain(markup)).toContain(plain(renderToStaticMarkup(createElement(ProviderMark, { driverKind, size: 14 }))));
  });

  it("spans the whole transcript column like a message", () => {
    const markup = renderToStaticMarkup(createElement(WorkerRow, { run: run("A | Opus 5.5 | high"), state: "working", live: null }));
    expect(markup).toMatch(/^<div data-worker-run="[^"]*" class="flex w-full flex-col">/);
  });

  it("hovers with a rounded, padded fill like a sidebar bot row, clear of the divider", () => {
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(createElement(WorkerRow, { run: run("A | Opus 5.5 | high"), state: "working", live: null }));
    const row = page.querySelector<HTMLElement>("[data-worker-run] > button")!;
    const fill = row.firstElementChild!;
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["group", "border-b"]));
    expect(row.className).not.toMatch(/(^|\s)(rounded|hover:bg-)/);
    expect(fill.className.split(" ")).toEqual(expect.arrayContaining(["rounded-xl", "px-3", "group-hover:bg-raised/50"]));
    expect(fill.className).not.toMatch(/(^|\s)border/);
    expect(fill.querySelector("[data-worker-state]")).not.toBeNull();
    expect(fill.lastElementChild!.getAttribute("class")).toContain("lucide-chevron-down");
  });

  it("gives a script a quiet scroll glyph, not a brand or terminal glyph", () => {
    const markup = renderToStaticMarkup(createElement(WorkerRow, { run: run("POST-166 | script"), state: "working", live: null }));
    expect(markup).toContain("lucide-scroll-text");
    expect(markup).not.toContain("lucide-square-terminal");
    expect(markup).not.toContain("#D97757");
  });

  it.each(["NOVA | Nova 2 | high", "DEV"])("gives an unknown model '%s' a neutral bot glyph, not the script scroll", (label) => {
    const markup = renderToStaticMarkup(createElement(WorkerRow, { run: run(label), state: "working", live: null }));
    expect(markup).toContain("lucide-bot");
    expect(markup).not.toContain("lucide-scroll-text");
  });

  it("shows the effort next to the model", async () => {
    applyLocale("en");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerRow, { run: run("SETTINGS-LIST | Muse 1.3 | max"), state: "working", live: null })));
    expect(host.textContent).toContain("Muse 1.3 · Max");
    await act(async () => root.unmount());
    host.remove();
  });

  it("shows no effort for a script run", async () => {
    applyLocale("en");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerRow, { run: run("LANE-189A | script | -"), state: "working", live: null })));
    expect(host.textContent).toContain("LANE-189A");
    expect(host.textContent).not.toContain("·");
    await act(async () => root.unmount());
    host.remove();
  });

  it("shows the effort in Korean", async () => {
    applyLocale("ko");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(WorkerRow, { run: run("SETTINGS-LIST | Muse 1.3 | max"), state: "working", live: null })));
      expect(host.textContent).toContain("Muse 1.3 · 최대");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      applyLocale("en");
    }
  });

  it.each([
    ["done", true, "Ran in C:\\repo"],
    ["failed", true, "Ran in C:\\repo"],
    ["ended", false, "Ran in C:\\repo"],
    ["working", true, "Running in C:\\repo"],
    ["waiting", false, "Folder: C:\\repo"],
    ["working", null, "Folder: C:\\repo"],
  ] as const)("opens a %s run with live=%s on '%s'", async (state: WorkerShownState, live, line) => {
    applyLocale("en");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerRow, { run: run("A | Opus 5.5 | high"), state, live })));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("[data-orbit-worker]")!.textContent).toContain(line);
    await act(async () => root.unmount());
    host.remove();
  });
});

describe("WorkerRow notes", () => {
  const LABEL = "GATE | Opus 5.5 | high";
  const launch: Message = { id: "l1", at: 1, role: "bot", kind: "launch", text: `Launched ${LABEL}\nLabel: ${LABEL}\nSession: aaaaaaaa-1` };
  const note = (id: string, at: number, text: string): Message => ({ id, at, role: "bot", kind: "note", text: `[pane aaaaaaaa] [${LABEL}] from Wink (b1): ${text}` });
  const stall = note("n1", 2, "STALLED: no screen change for 4 min and no report. It may be stuck on a usage limit, a menu or an error. terminal_read its pane, then act or tell the user. Last lines:\n> pnpm test");
  const opened = (messages: Message[], state: WorkerShownState) => {
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(createElement(WorkerRow, { run: workerRuns(messages)[0]!, state, live: null, open: true }));
    return page.querySelector<HTMLElement>("[data-orbit-worker]")!;
  };

  it("leads a report with its plain sentence and folds the codes under a closed Details", () => {
    const body = opened([launch, note("n2", 3, `DONE GATE branch=fix/x sha=f0fddea dirty=no\nPlain: Review passed. 1 thing to fix.\npr 2399 | f0fddea | gate y\n${BUILT_REMINDER}`)], "done");
    const details = body.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Details");
    expect(details.textContent).toContain("pr 2399 | f0fddea | gate y");
    expect(details.previousElementSibling!.textContent).toBe("Review passed. 1 thing to fix.");
    expect(body.textContent).not.toContain("Plain:");
    expect(body.textContent).not.toContain(BUILT_REMINDER);
  });

  it("keeps a report with no plain sentence as its status and text", () => {
    const body = opened([launch, note("n2", 3, `DONE GATE branch=fix/x sha=f0fddea dirty=no\npr 2402 | 0373f7f | green y\n${BUILT_REMINDER}`)], "done");
    expect(body.querySelector("details")).toBeNull();
    expect(body.textContent).toContain("Finishedpr 2402 | 0373f7f | green y");
    expect(body.textContent).not.toContain(BUILT_REMINDER);
  });

  it("stops calling a stall stuck once the pane reports or closes", () => {
    expect(opened([launch, stall], "waiting").textContent).toContain("No change on screen for 4 minutes. It might be stuck, so you can take a look.");
    for (const [messages, state] of [[[launch, stall, note("n2", 3, "DONE GATE branch=x sha=y dirty=no\nshipped")], "done"], [[launch, stall], "ended"]] as const) {
      const text = opened([...messages], state).textContent!;
      expect(text).toContain("No screen change for 4 minutes.");
      expect(text).not.toContain("stuck");
      expect(text).not.toContain("terminal_read");
    }
  });
});

describe("WorkerPage", () => {
  afterEach(() => { applyLocale("en"); store.state = null; });

  const runs: ShownRun[] = [];
  const faceOf: Record<string, WorkerSource["face"]> = {
    "t-bot": { bot: { name: "Scout", color: "blue", mascotStyle: "icon-35" } },
    "t-group": { picture: roomPictureUrl(hostRoomBase("r1"), "pic-1")! },
    "t-joined": { picture: roomPictureUrl(joinedRoomBase("j1"), "pic-9")!, retry: "link-1" },
  };
  function Host({ threadId }: { threadId: string }) {
    useShareWorkers(threadId, { name: "Scout", runs, face: faceOf[threadId] });
    return createElement(WorkerPage, { source: useSharedWorkers(threadId), maximized: false, onClose() {} });
  }

  it("tops the list with the chat's own bot, or the group's picture, and keeps the robot for a chat with no picture", async () => {
    const crest = async (threadId: string) => {
      const host = document.createElement("div");
      const root = createRoot(host);
      await act(async () => root.render(createElement(Host, { threadId })));
      const bar = host.querySelector(".show-frame-bar")!.firstElementChild as HTMLElement;
      const seen = { kind: bar.dataset.workerCrest, img: bar.querySelector("img")?.getAttribute("src"), robot: Boolean(bar.querySelector(".lucide-bot")) };
      await act(async () => root.unmount());
      return seen;
    };
    expect(await crest("t-bot")).toEqual({ kind: "bot", img: "/avatars/icon-35-wink-lavender.png", robot: false });
    expect(await crest("t-group")).toEqual({ kind: "group", img: roomPictureUrl(hostRoomBase("r1"), "pic-1"), robot: false });
    expect(await crest("t-joined")).toEqual({ kind: "group", img: "/api/joined/rooms/j1/picture?id=pic-9", robot: false });
    expect(await crest("t-elsewhere")).toEqual({ kind: undefined, img: undefined, robot: true });
  });

  it("hands a joined room's header picture to the crest", () => {
    const view = readFileSync(new URL("./JoinedRoomView.tsx", import.meta.url), "utf8");
    expect(view).toContain("<RoomPicture src={picture} retry={room?.link} />");
    expect(view).toContain("picture ? { picture, retry: room?.link } : undefined");
  });

  it("draws the crest once, not again on each unrelated store update or pane render", async () => {
    store.state = { bots: [{ id: "b1", threadId: "t-bot", name: "Scout", color: "blue", mascotStyle: "icon-35" }], groups: [] };
    let repaint = () => {};
    function Pane() {
      const [, setTick] = useState(0);
      repaint = () => setTick((tick) => tick + 1);
      return createElement(Host, { threadId: "t-bot" });
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(Pane)));
    expect(faces.drawn).toBeGreaterThan(0);
    faces.drawn = 0;
    for (let update = 0; update < 60; update++) {
      await act(async () => { store.state = { ...store.state!, groups: [{ id: `g${update}` }] }; for (const listener of store.listeners) listener(); });
    }
    const afterStore = faces.drawn;
    for (let update = 0; update < 60; update++) await act(async () => repaint());
    expect({ afterStore, afterPane: faces.drawn - afterStore }).toEqual({ afterStore: 0, afterPane: 0 });
    await act(async () => root.unmount());
  });

  const page = async (runs: ShownRun[], onOpenTerminalPane?: (sessionId: string) => void) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerPage, { source: { name: "Scout", runs, livePanes: new Set(runs.map((each) => each.run.sessionId!)), onOpenTerminalPane }, maximized: false, onClose() {} })));
    return { host, unmount: () => act(async () => root.unmount()) };
  };

  it.each([
    ["en", "Working", "Waiting", "Failed", "Done", "Ended"],
    ["ko", "작업 중", "대기 중", "실패", "완료", "종료됨"],
  ] as const)("shows the worker words and marks in %s without widening the status column", async (locale, working, waiting, failed, done, ended) => {
    applyLocale(locale);
    const states = ["waiting", "blocked", "failed", "helpers", "working", "done", "ended"] as const;
    const { host, unmount } = await page(states.map((state, i) => shown(state, state, `s-${i}`, i)));
    try {
      const tags = [...host.querySelectorAll<HTMLElement>("[data-worker-state]")];
      const words = [waiting, waiting, failed, working, working, done, ended];
      expect(tags.map(tag => tag.textContent)).toEqual(words);
      expect(new Set(tags[0]!.dataset.tagFit!.split("\n"))).toEqual(new Set(words));
      const marks = [".bg-current", ".bg-current", ".lucide-triangle-alert", ".bg-accent", ".bg-accent", ".lucide-check", ".border-current"];
      const tones = ["text-warning", "text-warning", "text-danger", "text-accent", "text-accent", "text-success", "text-ink-secondary"];
      for (const [i, tag] of tags.entries()) {
        expect(tag.querySelector(`[data-worker-mark] ${marks[i]}`)).not.toBeNull();
        expect(tag.classList.contains(tones[i]!)).toBe(true);
      }
    } finally {
      await unmount();
    }
  });

  it.each([["en", "Queued", "Unknown"], ["ko", "대기열", "확인 불가"]] as const)("keeps pending and unreachable group receipts separate in %s", (locale, queued, unknown) => {
    applyLocale(locale);
    const job = { botId: "b", bot: "Scout", since: 1 };
    const source: WorkerSource = { name: "Crew", runs: [], helpers: [
      { ...job, id: "helper:build", state: "queued" },
      { ...job, id: "helper:check", state: "unreachable" },
    ] };
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(WorkerPage, { source, maximized: false, onClose() {} }));
    expect([...host.querySelectorAll("[data-group-job] [data-worker-state]")].map(tag => tag.textContent)).toEqual([queued, unknown]);
    expect(host.querySelector("[data-tag-fit], .lucide-check")).toBeNull();
  });

  it.each(["en", "ko"] as const)("fits every status tag to the same labels in %s, so the tags line up", async (locale) => {
    applyLocale(locale);
    const { host, unmount } = await page([shown("MOCHI", "waiting", "s-1", 1), shown("NOVA", "failed", "s-2", 2), shown("PIXEL", "working", "s-3", 3), shown("COMET", "done", "s-4", 4)]);
    const tags = [...host.querySelectorAll<HTMLElement>("[data-worker-state]")];
    const fits = tags.map((tag) => tag.dataset.tagFit!.split("\n"));
    expect(tags).toHaveLength(4);
    expect(fits).toEqual(tags.map(() => fits[0]));
    expect(fits[0]).toHaveLength(Object.keys(WORKER_STATUS).length);
    for (const tag of tags) expect(fits[0]).toContain(tag.textContent);
    await unmount();
  });

  it("keeps Workers for helpers and never reads the group history", async () => {
    const line = (id: string, at: number, author: JobLine["author"], tie?: string): JobLine => ({ id, at, author, tie });
    const input: GroupJobsInput = {
      lines: [line("a1", 1, { kind: "host", id: "", name: "Me" }), line("r1", 2, { kind: "bot", id: "b3", name: "Juno" }, "a1")],
      bots: [{ id: "b1", name: "Vega" }, { id: "b2", name: "Lyra" }, { id: "b3", name: "Juno" }],
      people: [],
      host: "Me",
      me: { id: "me", host: true },
      working: [{ id: "b1", since: 1 }],
      queued: ["b2"],
    };
    const read = vi.fn(() => input);
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerPage, { source: { name: "Crew", runs: [], jobs: { read, onJump() {} } }, maximized: false, onClose() {} })));
    expect(read).not.toHaveBeenCalled();
    expect(host.querySelector("li")).toBeNull();
    expect(host.textContent).toContain("Workers show up here");
    await act(async () => root.unmount());
    const boxed = readFileSync("src/components/PaneTray.css", "utf8").split("\n").filter((rule) => /^\.show-workers \[data-(worker-state|worker-mark)/.test(rule));
    expect(boxed).toEqual([]);
  });

  it("keeps one short line per worker: a smaller mark, and the model cuts before the name", async () => {
    const { host, unmount } = await page([shown("ARGON-TEST-LANE1", "working", "s-1", 1)]);
    const row = host.querySelector("li > *")!;
    const [nick, model] = row.querySelectorAll("span.min-w-0 > span");
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["py-2", "items-center"]));
    expect(row.className).not.toMatch(/(^|\s)py-2\.5(\s|$)/);
    expect(row.firstElementChild!.className.split(" ")).toContain("size-5");
    expect(nick!.className.split(" ")).toEqual(expect.arrayContaining(["truncate", "grow"]));
    expect(nick!.className.split(" ")).not.toContain("flex-1");
    expect(model!.className.split(" ")).toEqual(expect.arrayContaining(["whitespace-nowrap", "max-w-max", "basis-[3ch]", "shrink-0", "grow-[999]"]));
    await unmount();
  });

  it.skipIf(!PLAYWRIGHT)("keeps same-prefix names distinct on phones and a short model visible beside a long name", async () => {
    const astra = (nick: string, id: string): ShownRun => ({ run: { ...run(`${nick} | GPT-6.2 Astra | high`), id, nick, sessionId: id, at: 1 }, state: "working" });
    const shortModel: ShownRun = { run: { ...run("ARGON-RELEASE-CANDIDATE-VALIDATION-WORKER-02 | o3 | high"), id: "s-3", sessionId: "s-3" }, state: "working" };
    const { host, unmount } = await page([astra("ARGON-TEST-LANE1", "s-1"), astra("ARGON-TEST-LANE2", "s-2"), shortModel]);
    const tab = await paint(`<div class="show-pane" style="display: flex; max-width: 500px">${host.innerHTML}</div>`);
    await unmount();
    const widths = [360, 375, 390, 1440];
    const models = [];
    for (const width of widths) {
      await tab.setViewportSize({ width, height: 800 });
      await tab.goto("http://wink.test/");
      await tab.evaluate(() => document.fonts.ready);
      const whole = await tab.$$eval(".show-workers li span.min-w-0 > span:first-child", (nicks: HTMLElement[]) => nicks.slice(0, 2).map((nick) => nick.scrollWidth <= nick.clientWidth));
      expect({ width, whole }).toEqual({ width, whole: [true, true] });
      const model = await tab.$eval(".show-workers li:last-child span.min-w-0 > span:nth-child(2)", (element: HTMLElement) => ({
        text: element.textContent,
        whole: element.clientWidth > 0 && element.scrollWidth <= element.clientWidth,
      }));
      models.push({ width, ...model });
    }
    expect(models).toEqual(widths.map((width) => ({ width, text: "o3", whole: true })));
  });

  const HELPERS = [["DREAM-NEXT-B-357 | Sonnet 5.6 | high", "Office West", true], ["DREAM-NEXT-B-357 | Sonnet 5.6 | high", "Office East", true], ["Review | GPT-6.3 Astra | high", "Office West", true], ["Review | GPT-6.3 Astra | high", "Office East", true], ["KIT | Opus 5.6 | max", "Gaming-Laptop", false]] as const;
  const PCS = ["Studio PC", ...HELPERS.map(([, pc]) => pc)];
  /** Window and list: the whole window on a phone, else the pane beside the chat. */
  const WIDTHS = [[320, 320], [360, 360], [390, 390], [400, 400], [768, 380], [1440, 500], [1440, 586]] as const;
  /** The same helpers in a bot's list and under their bot in a group, where one more is still to start. */
  const bothLists = (named: boolean) => {
    const runs = HELPERS.map(([label, pc, remote], i): ShownRun => ({ run: { ...run(label), id: `s-${i}`, sessionId: `s-${i}`, botId: "scout", remote, pc: named ? pc : undefined }, state: "working" }));
    const source: WorkerSource = { name: "Crew", runs, livePanes: new Set(["s-4"]), onOpenTerminalPane() {} };
    const helpers = [{ id: "helper:deploy-check", botId: "scout", bot: "Scout", pc: named ? "Studio PC" : null, state: "queued" as const, since: 1 }];
    const roster: PeopleRoster = { name: "Crew", bots: [], people: [{ id: "host", name: "Sam", kind: "you", here: true, bots: [{ id: "scout", name: "Scout", owner: "host", avatar: { name: "Scout", color: "blue" }, status: "idle", isLead: false }] }] };
    return [createElement(WorkerPage, { source, maximized: false, onClose() {} }), createElement(PeoplePage, { roster, workers: activeMemberWorkers({ ...source, helpers }), maximized: false })]
      .map((list) => `<div class="show-pane" style="display: flex">${renderToStaticMarkup(list)}</div>`).join("");
  };
  const paintLists = async (options = {}) => {
    const tab = await paint(bothLists(true) + bothLists(false), { reducedMotion: "reduce", ...options });
    /** Each list's helper rows: where all but the PC stands, and the PC's name with whatever keeps it from being read. */
    const read = (): Promise<{ still: number[][]; pc: string | null }[][]> => tab.evaluate(() => [...document.querySelectorAll(".show-workers")].map((list) => {
      type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;
      const from = list.getBoundingClientRect();
      const place = ({ left, right, top, bottom }: Box) => [left - from.left, right - from.left, top - from.top, bottom - from.top].map((n) => Math.round(n * 10) / 10);
      const pen = document.createElement("canvas").getContext("2d")!;
      /** The letters themselves, without the empty rim of their line. */
      const ink = (el: Element): Box => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const [text, box, { fontWeight, fontSize, fontFamily }] = [range.getBoundingClientRect(), el.getBoundingClientRect(), getComputedStyle(el)];
        // A small size is measured in whole pixels, so take it a hundred times as large. The line letters stand on is painted on a whole pixel.
        pen.font = `${fontWeight} ${parseFloat(fontSize) * 100}px ${fontFamily}`;
        const letters = pen.measureText(el.textContent!);
        const line = from.top + Math.round(text.top - from.top + Math.round(letters.fontBoundingBoxAscent / 100));
        return { left: text.left, right: Math.min(text.right, box.right), top: line - letters.actualBoundingBoxAscent / 100, bottom: line + letters.actualBoundingBoxDescent / 100 };
      };
      return [...list.querySelectorAll("li:not([data-room-bot]):has(> * > [data-worker-state])")].map((li) => {
        const row = li.firstElementChild!;
        const words = [...row.querySelectorAll("span")].filter((el) => el.firstChild?.nodeType === Node.TEXT_NODE);
        const pc = words.find((el) => el.matches("[data-job-pc]"));
        const [name, ...model] = words.filter((el) => el !== pc);
        const [frame, icon, status] = [row, row.firstElementChild!, row.querySelector("[data-worker-state]")!].map((el) => el.getBoundingClientRect());
        let shown: string | null = null;
        if (pc && Number(getComputedStyle(pc).opacity)) {
          const at = ink(pc);
          const line = [icon!, ink(name!), ...model.map(ink), status!];
          const room = Math.max(...line.slice(2).map((part, i) => part.left - line[i + 1]!.right));
          const { outlineStyle, outlineOffset } = getComputedStyle(row);
          const ring = outlineStyle === "none" ? 0 : Math.max(0, -parseFloat(outlineOffset));
          // less than a pixel is only a letter's soft edge
          const past = (n: number) => n > 1;
          const faults = {
            cut: pc.scrollWidth > pc.clientWidth,
            "on another part": line.some((part) => [at.right - part.left, part.right - at.left, at.bottom - part.top, part.bottom - at.top].every(past)),
            "on the row's edge": [frame!.top + ring - at.top, at.bottom - frame!.bottom + ring].some(past),
            "not beside the name": at.left < line[1]!.right && room > at.right - at.left + 24,
          };
          shown = [pc.textContent, ...Object.entries(faults).flatMap(([fault, is]) => is ? [fault] : [])].join(", ");
        }
        return { still: [frame!, icon!, ink(name!), ...model.map((el) => el.getBoundingClientRect()), status!].map(place), pc: shown };
      });
    }));
    /** Opens the lists anew at a width and reads them at rest, where a PC takes no room and shows nothing. */
    const open = async ([width, list]: readonly [number, number]) => {
      await tab.setViewportSize({ width, height: 1600 });
      await tab.goto("http://wink.test/");
      await tab.evaluate(async (px: number) => {
        await document.fonts.ready;
        for (const pane of document.querySelectorAll<HTMLElement>(".show-pane")) pane.style.width = `${px}px`;
      }, list);
      const rest = await read();
      expect(rest.slice(0, 2)).toEqual(rest.slice(2));
      return rest;
    };
    const rows = tab.locator(".show-pane:nth-child(2) [data-member-worker] > *");
    /** The PC of each row once `show` was done to it, while all else in the lists stands as at rest. */
    const each = async (show: (at: number) => Promise<void>, rest: Awaited<ReturnType<typeof read>>) => {
      const seen = [];
      for (let at = 0; at < PCS.length; at++) {
        await show(at);
        // a row that opens goes back from its press first
        seen.push(await vi.waitFor(async () => {
          const now = await read();
          const { pc } = now[1]![at]!;
          expect(now).toEqual(rest.map((list) => list.map((row) => row === rest[1]![at] ? { ...row, pc } : row)));
          return pc;
        }, { timeout: 5_000 }));
      }
      return seen;
    };
    return { tab, rows, open, each, read };
  };

  it.skipIf(!PLAYWRIGHT)("keeps Workers rows still and shows no PC name on hover", async () => {
    const { tab, open, read } = await paintLists();
    const pane = tab.locator("[data-worker-list]").first();
    for (const width of WIDTHS) {
      await tab.mouse.move(1, 1590);
      const rest = await open(width);
      await pane.locator("li").first().hover();
      expect(await pane.locator("[data-job-pc]").count()).toBe(0);
      expect(await read()).toEqual(rest);
    }
  });

  it.skipIf(!PLAYWRIGHT)("shows a helper's whole PC in Members on hover or keyboard focus without moving the list", { timeout: 120_000 }, async () => {
    const { tab, rows, open, each } = await paintLists();
    const seen = [];
    for (const width of WIDTHS) {
      await tab.mouse.move(1, 1590);
      const rest = await open(width);
      // low in the row, where the next one's PC reaches up
      const byMouse = await each((at) => rows.nth(at).hover({ position: { x: 100, y: 30 } }), rest);
      await tab.mouse.move(1, 1590);
      const byKey = await each(async (at) => {
        for (let i = 0; i < 9 && !(await rows.nth(at).evaluate((row: Element) => row === document.activeElement)); i++) await tab.keyboard.press("Tab");
      }, rest);
      seen.push({ width, byMouse, byKey });
    }
    expect(seen).toEqual(WIDTHS.map((width) => ({ width, byMouse: PCS, byKey: PCS })));
    // only a PC longer than the whole line ends in dots, before the status
    const rest = await open(WIDTHS[0]);
    const long = "Desktop-In-The-Living-Room-Next-To-The-Window-01";
    await tab.$$eval("[data-job-pc]", (pcs: Element[], text: string) => { for (const pc of pcs) pc.textContent = text; }, long);
    expect(await each((at) => rows.nth(at).hover(), rest)).toEqual(PCS.map(() => `${long}, cut`));
  });

  it.skipIf(!PLAYWRIGHT)("names the whole PC of a helper that opens nothing after a tap, until the next one", { timeout: 120_000 }, async () => {
    const { rows, open, each } = await paintLists({ hasTouch: true, isMobile: true });
    const seen = [];
    for (const width of WIDTHS) seen.push({ width, byTap: await each((at) => rows.nth(at).tap(), await open(width)) });
    // the one on this PC opens instead, and says its PC there
    expect(seen).toEqual(WIDTHS.map((width) => ({ width, byTap: PCS.map((pc) => pc === "Gaming-Laptop" ? null : pc) })));
  });

  it("lets focus reveal a PC on a helper that opens nothing only in Members", () => {
    const lists = (named: boolean) => {
      const host = document.createElement("div");
      host.innerHTML = bothLists(named);
      expect(host.querySelector("[data-worker-list] [data-job-pc], [data-worker-list] li > div[tabindex]")).toBeNull();
      return [...host.querySelectorAll("[data-member-worker] > div")].map((row) => row.getAttribute("tabindex"));
    };
    expect([lists(true), lists(false)]).toEqual([Array(5).fill("0"), Array(5).fill(null)]);
  });

  it.each(["chat", "group"] as const)("lists a %s's workers as flat rows with a hairline between them, not in slots", async (kind) => {
    const runs = [shown("MOCHI", "waiting", "s-1", 1), shown("NOVA", "working", "s-2", 2)];
    const input: GroupJobsInput = { lines: [], bots: [{ id: "b1", name: "Vega" }, { id: "b2", name: "Lyra" }], people: [], host: "Me", me: { id: "me", host: true }, working: [{ id: "b1", since: 1 }], queued: ["b2"] };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerPage, { source: { name: "Crew", runs, livePanes: new Set(["s-1", "s-2"]), jobs: kind === "group" ? { read: () => input, onJump() {} } : undefined }, maximized: false, onClose() {} })));
    const rows = [...host.querySelectorAll(".show-workers > ul > li > *")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className.split(" ")).toEqual(expect.arrayContaining(["border-b", "border-hairline/40"]));
      expect(row.className).not.toMatch(/slot/);
    }
    await act(async () => root.unmount());
    const css = readFileSync("src/components/PaneTray.css", "utf8");
    // Each row is its li's only child, so its own last:border-b-0 would hide every hairline.
    expect(css).toContain(".show-workers > ul > li:not(:last-child) > .border-b { border-bottom-width: 1px; }");
    expect(css).not.toContain("show-workers-slot");
  });

  it("sets the model and effort at the right end of the name's line, just before the status", async () => {
    const { host, unmount } = await page([shown("ARGON-TEST-LANE1", "working", "s-1", 1)]);
    const [, line, status] = host.querySelector("li > *")!.children;
    const [nick, model, effort] = line!.children;
    expect(line!.className.split(" ")).not.toContain("flex-col");
    expect([nick, model, effort].map((span) => span!.textContent)).toEqual(["ARGON-TEST-LANE1", "Opus 5.5", " · High"]);
    expect(line!.lastElementChild).toBe(effort);
    expect(line!.nextElementSibling).toBe(status);
    expect(status!.getAttribute("data-worker-state")).toBe("working");
    await unmount();
  });

  it("keeps a worker button's focus outline inside the scrolling list", () => {
    const css = readFileSync("src/components/PaneTray.css", "utf8");
    expect(css).toMatch(/\.show-workers > ul > li > button:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/);
  });

  // The backdrop samples include the tray's recess gradient behind the rendered labels.
  it.each([
    ["atelier", "working", "#f4eee4"],
    ["dim-sand", "working", "#bdaf94"],
    ["merlot", "working", "#0d0607"],
    ["vscode-dark", "working", "#1d1d1e"],
    ["messenger", "working", "#e8eaef"],
    ["messenger", "done", "#e8eaef"],
    ["astra", "working", "#e8eaef"],
    ["astra", "done", "#e8eaef"],
    ["code-review", "waiting", "#f1f3f6"],
    ["code-review", "done", "#f1f3f6"],
    ["midnight", "working", "#161616"],
    ["blueprint-gray", "working", "#373e47"],
    ["github-dimmed", "working", "#232830"],
    ["github-dimmed", "waiting", "#232830"],
  ] as const)("keeps %s's %s label at 4.5:1 on the flat worker list, at rest and under the hover fill", async (skin, state, surface) => {
    const palettes = ["src/styles.css", "src/skins/fresh-dark.css"].map((file) => readFileSync(file, "utf8")).join("\n");
    const palette = palettes.match(new RegExp(`\\[data-skin="${skin}"\\](?:,\\s*\\[data-skin="[a-z-]+"\\])*\\s*\\{([^}]*)\\}`))?.[1];
    expect(palette).toBeDefined();
    const text = WORKER_STATUS[state].text;
    const style = document.createElement("style");
    style.textContent = `[data-skin="${skin}"] { ${palette} } .${text} { color: var(--color-${text.slice(5)}); }\n${readFileSync("src/components/PaneTray.css", "utf8")}`;
    document.head.append(style);
    const { host, unmount } = await page([shown("MOCHI", state, "s-1", 1)], () => {});
    host.dataset.skin = skin;
    document.body.append(host);
    try {
      const fg = getComputedStyle(host.querySelector("[data-tag-fit]")!).color;
      expect(contrast(fg, surface), fg).toBeGreaterThanOrEqual(4.5);
      const alpha = Number(host.querySelector(".show-workers > ul > li > button")!.className.match(/(^|\s)hover:bg-raised\/(\d+)(\s|$)/)?.[2]) / 100;
      const raised = hex(palette!.match(/--color-raised:\s*(#[0-9a-f]{6})/i)![1]!)!;
      const hover = `#${hex(surface)!.map((channel, i) => Math.round(channel + (raised[i]! - channel) * alpha).toString(16).padStart(2, "0")).join("")}`;
      expect(alpha).toBeGreaterThan(0);
      expect(contrast(fg, hover), `${fg} on ${hover}`).toBeGreaterThanOrEqual(4.5);
    } finally {
      await unmount();
      host.remove();
      style.remove();
    }
  });

  it("draws no box behind the model or the status and no ring around the Working dot, which only breathes when motion is welcome", () => {
    const css = readFileSync("src/components/PaneTray.css", "utf8");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /data-tag-fit|data-worker-mark|show-workers-model/.test(selector!));
    expect(rules.length).toBeGreaterThan(0);
    for (const [, selector, body] of rules) expect(body, selector!.trim()).not.toMatch(/background|box-shadow/);
    expect(css.match(/@keyframes worker-breathe \{ 50% \{ ([^}]*) \} \}/)?.[1]).toMatch(/^opacity: [\d.]+;$/);
    for (const line of css.split("\n").filter((each) => each.includes("worker-breathe "))) expect(line).toMatch(/^(@keyframes worker-breathe |@media \(prefers-reduced-motion: no-preference\) )/);
  });

  it("ends every model at the same edge in a list where only some workers have an effort", async () => {
    const plain = { run: { ...run("Pixel-1 | Opus 5.5"), id: "s-1", sessionId: "s-1", at: 1 }, state: "working" } as ShownRun;
    const { host, unmount } = await page([plain, shown("Pixel-13", "waiting", "s-2", 2)]);
    const models = [...host.querySelectorAll("li")].map((row) => [...row.querySelectorAll("span")].find((span) => span.textContent === "Opus 5.5")!);
    // The pull-in only closes the gap before the effort; with none it would end the model 8 px past the others.
    expect(models.map((model) => [model.nextElementSibling?.textContent ?? null, model.classList.contains("-mr-2")]).sort()).toEqual([[" · High", true], [null, false]]);
    await unmount();
  });

  it("counts the workers under the title and fades empty slots only when there are none", async () => {
    const two = await page([shown("MOCHI", "waiting", "s-1", 1), shown("NOVA", "failed", "s-2", 2)]);
    expect(two.host.querySelector(".show-workers-title")!.textContent).toBe("Scout's workers2 workers");
    expect(two.host.querySelector(".show-workers-empty")).toBeNull();
    await two.unmount();
    const one = await page([shown("MOCHI", "waiting", "s-1", 1)]);
    expect(one.host.querySelector(".show-workers-title p")!.textContent).toBe("1 worker");
    await one.unmount();
    const none = await page([]);
    expect(none.host.querySelector(".show-workers-title")!.textContent).toBe("Scout's workers");
    expect(none.host.querySelectorAll(".show-workers-empty > i[aria-hidden]")).toHaveLength(3);
    await none.unmount();
  });
});

describe("WorkerChip", () => {
  const realMatchMedia = window.matchMedia.bind(window);
  afterEach(() => {
    window.matchMedia = realMatchMedia;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const stubMedia = (media: { matches: boolean; addEventListener?: (type: string, listener: () => void) => void }) => {
    Object.defineProperty(window, "matchMedia", { value: () => media, configurable: true, writable: true });
  };

  const mount = async (runs: ShownRun[], opts?: { onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void; livePanes?: Set<string> | null; endedPanes?: Set<string>; hotkeyOf?: (sessionId: string | null) => number | undefined; waitForLive?: boolean; locale?: "en" | "ko" }) => {
    applyLocale(opts?.locale ?? "en");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerChip, { name: "Ada", runs, livePanes: opts?.livePanes, endedPanes: opts?.endedPanes, hotkeyOf: opts?.hotkeyOf, waitForLive: opts?.waitForLive, onOpenTerminalPane: opts?.onOpenTerminalPane, onOpenTerminal: opts?.onOpenTerminal })));
    return {
      host,
      root,
      chip: () => host.querySelector<HTMLButtonElement>("[data-worker-strip]"),
      unmount: async () => { await act(async () => root.unmount()); host.remove(); },
    };
  };

  it.each([false, true])("toggles on the app event and keeps dismissal with phone=%s", async (phone) => {
    stubMedia({ matches: phone });
    const { chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    const toggle = async () => { await act(async () => { window.dispatchEvent(new Event("orbit:toggle-worker-menu")); }); };
    try {
      await toggle();
      expect(chip()!.getAttribute("aria-expanded")).toBe("true");
      expect(document.body.querySelector("[data-worker-list]")).not.toBeNull();
      await toggle();
      expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      await toggle();
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      await toggle();
      const outside = phone ? document.body.querySelector("[data-worker-list]")!.parentElement! : document.body;
      await act(async () => { outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
      expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    } finally {
      await unmount();
    }
    await toggle();
    expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
  });

  it("keeps a helper's PC out of the terminal's list and its chat row", async () => {
    const helper = (pc?: string): ShownRun => ({ run: { ...run("WORK | Opus 5.5 | high"), sessionId: "work-1", pc }, state: "working" });
    const list = async (pc?: string) => {
      const { host, chip, unmount } = await mount([helper(pc)], { livePanes: new Set(["work-1"]), onOpenTerminalPane() {} });
      await act(async () => chip()!.click());
      const html = host.querySelector("[data-worker-list] ul")!.outerHTML;
      await unmount();
      return html;
    };
    expect(await list("Home PC")).toBe(await list());
    const [named, plain] = ["Home PC", undefined].map((pc) => renderToStaticMarkup(createElement(WorkerRow, { ...helper(pc), live: null })));
    expect(named).toBe(plain);
  });

  it("keeps the phone worker list at most a phone wide", async () => {
    stubMedia({ matches: true });
    const { chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    try {
      await act(async () => chip()!.click());
      expect(document.body.querySelector<HTMLElement>("[data-worker-list]")!.style.maxWidth).toBe(`${PHONE_SHEET_MAX}px`);
    } finally {
      await unmount();
    }
  });

  it("keeps Tab inside the phone worker list", async () => {
    applyLocale("en");
    // SAFETY: isPhone() only reads matches. The stub answers max-width queries.
    window.matchMedia = ((query: string) => ({ matches: query.includes("max-width"), media: query })) as typeof window.matchMedia;
    const host = document.createElement("div");
    document.body.append(host);
    const behind = document.createElement("button");
    document.body.append(behind);
    const root = createRoot(host);
    await act(async () => root.render(createElement(WorkerChip, {
      name: "Ada",
      runs: [{ run: run("A | Opus 5.5 | high"), state: "working" }],
    })));
    await act(async () => host.querySelector("button")!.click());
    const panel = document.body.querySelector("[data-worker-list]")!;
    expect(panel.getAttribute("role")).toBe("dialog");
    const close = panel.querySelector("button")!;
    // happy-dom does not move focus on Tab, so a second control makes the wrap observable.
    const later = document.createElement("button");
    panel.append(later);
    const tab = (target: HTMLElement, shiftKey = false) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, shiftKey }));
    try {
      close.focus();
      await act(async () => tab(close, true));
      expect(document.activeElement).toBe(later);
      await act(async () => tab(later));
      expect(document.activeElement).toBe(close);
      behind.focus();
      await act(async () => tab(behind));
      expect(document.activeElement).toBe(close);
      behind.focus();
      await act(async () => tab(behind, true));
      expect(document.activeElement).toBe(later);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      behind.remove();
    }
  });

  it.each([1, 11])("labels %s workers with the same glyph at both widths", async (count) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const runs = Array.from({ length: count }, (_, at) => shown(`W${at}`, "working", `session-${at}`, at));
    const { host, unmount } = await mount(runs);
    try {
      const desktop = host.querySelector("[data-worker-chip-desktop]")!;
      expect(desktop.querySelectorAll(".lucide-bot.text-ink-secondary")).toHaveLength(1);
      expect(desktop.querySelectorAll("svg")).toHaveLength(1);
      expect(desktop.textContent).toBe(`${count} ${count === 1 ? "worker" : "workers"}`);
      expect(desktop.querySelector(".bg-accent")).not.toBeNull();
      const phone = host.querySelector("[data-worker-chip-phone]")!;
      expect(phone.querySelectorAll(".lucide-bot.text-ink-secondary")).toHaveLength(1);
      expect(phone.querySelectorAll("svg")).toHaveLength(1);
      expect(phone.querySelector(".bg-accent")).not.toBeNull();
      expect(phone.textContent).toBe(count === 1 ? "" : String(count));
      expect(host.querySelector("[data-worker-strip]")?.getAttribute("aria-label")).toBe(`${count} working, 0 waiting, 0 failed, 0 done. Show workers`);
      expect(host.querySelector("[data-worker-strip]")?.getAttribute("title")).toBe("Workers");
    } finally {
      await unmount();
    }
  });

  it("uses the compact chip below the chat header breakpoint", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const runs = [1, 2, 3, 4].map((at) => shown(`W${at}`, at === 1 ? "waiting" : "working", `session-${at}`, at));
    const { host, unmount } = await mount(runs);
    try {
      const desktop = host.querySelector("[data-worker-chip-desktop]")!;
      const phone = host.querySelector("[data-worker-chip-phone]")!;
      const klass = desktop.getAttribute("class") ?? "";
      expect({
        gap: /(?:^|\s)gap-1\.5(?:\s|$)/.test(klass),
        overlap: klass.includes("-space-x-"),
        stacked: [...desktop.querySelectorAll("[class*='z-']")].map((el) => el.getAttribute("class")),
        phone: phone.getAttribute("class"),
      }).toEqual({
        gap: true,
        overlap: false,
        stacked: [],
        phone: "relative flex items-center gap-1 md:hidden md:p-1.5 @max-4xl/chathead:!flex",
      });
      expect(klass).toContain("md:flex @max-4xl/chathead:!hidden");
      expect(phone.querySelector("svg")?.getAttribute("class")).toContain("md:size-[18px]");
    } finally {
      await unmount();
    }
  });

  it("lists only live panes, urgent first, and opens that pane", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const waiting = shown("WAIT", "waiting", "wait-1", 2);
    const failed = shown("SHIP", "failed", "fail-1", 3);
    const working = shown("WORK", "working", "work-1", 1);
    const done = shown("COPY", "done", "done-1", 4);
    const onOpen = vi.fn();
    const { host, chip, unmount } = await mount([working, done, failed, waiting], {
      onOpenTerminalPane: onOpen,
      livePanes: new Set(["wait-1", "fail-1", "done-1"]),
    });
    try {
      expect(host.querySelector("[data-worker-strip]")).not.toBeNull();
      expect(host.querySelector("[data-worker-chip-desktop]")?.textContent).toBe("3 workers");
      expect(host.querySelector("[data-worker-chip-desktop] .bg-warning")).not.toBeNull();
      const opener = chip()!;
      opener.focus();
      await act(async () => opener.click());
      const list = host.querySelector("[data-worker-list]")!;
      expect(list.getAttribute("role")).toBe("dialog");
      expect(list.getAttribute("aria-modal")).toBeNull();
      expect(opener.getAttribute("aria-haspopup")).toBe("dialog");
      expect(list.getAttribute("aria-labelledby")).toBe(list.querySelector("h2")?.id);
      expect(list.querySelector("h2")?.textContent).toBe("Ada's workers");
      expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
        "WAITOpus 5.5 · HighWaiting", "SHIPOpus 5.5 · HighDidn't finish", "COPYOpus 5.5 · HighDone",
      ]);
      const entry = [...list.querySelectorAll("button")].find((button) => button.textContent?.includes("COPY"))!;
      await act(async () => entry.click());
      expect(onOpen).toHaveBeenCalledWith("done-1");
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("keeps an exited pane Done after its report, lists it last and still opens it", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const onOpen = vi.fn();
    const { host, chip, unmount } = await mount([shown("DONE", "done", "done-1", 1), shown("WORK", "working", "work-1", 2)], {
      onOpenTerminalPane: onOpen,
      livePanes: new Set(["done-1", "work-1", "gone-1"]),
      endedPanes: new Set(["done-1", "gone-1"]),
    });
    try {
      await act(async () => chip()!.click());
      const rows = [...host.querySelectorAll("[data-worker-list] li")];
      expect(rows.map((li) => li.querySelector("[data-worker-state]")?.getAttribute("data-worker-state"))).toEqual(["working", "done", "ended"]);
      expect(rows[1].textContent).toBe("DONEOpus 5.5 · HighDone");
      expect(rows[2].textContent).toBe("gone-1Ended");
      await act(async () => rows[1].querySelector("button")!.click());
      expect(onOpen).toHaveBeenCalledWith("done-1");
    } finally {
      await unmount();
    }
  });

  it("puts each pane's Alt+n in its desktop row tooltip only", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const keys = new Map<string | null, number>([["work-1", 1]]);
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1), shown("LATE", "working", "late-1", 2)], {
      onOpenTerminalPane: vi.fn(),
      onOpenTerminal: vi.fn(),
      livePanes: new Set(["work-1", "late-1"]),
      hotkeyOf: (sessionId) => keys.get(sessionId),
    });
    try {
      await act(async () => chip()!.click());
      const list = host.querySelector("[data-worker-list]")!;
      const [work, late] = [...list.querySelectorAll("li button")];
      expect([work.getAttribute("title"), work.getAttribute("data-tip-key")]).toEqual(["WORK", "Alt+1"]);
      expect(work.textContent).not.toContain("Alt");
      expect(late.hasAttribute("title")).toBe(false);
      expect(list.querySelector("[data-worker-terminal]")?.hasAttribute("title")).toBe(false);
    } finally {
      await unmount();
    }
  });

  it("leaves the app toggle to the chip outside an inert layer", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    try {
      host.setAttribute("inert", "");
      await act(async () => { window.dispatchEvent(new Event("orbit:toggle-worker-menu")); });
      expect(chip()!.getAttribute("aria-expanded")).toBe("false");
      host.removeAttribute("inert");
      await act(async () => { window.dispatchEvent(new Event("orbit:toggle-worker-menu")); });
      expect(chip()!.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await unmount();
    }
  });

  it("falls back to working and waiting when pane liveness is unknown", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([
      shown("WORK", "working", "work-1", 1),
      shown("WAIT", "waiting", "wait-1", 2),
      shown("COPY", "done", "done-1", 3),
      shown("SHIP", "failed", "fail-1", 4),
    ], { livePanes: null });
    try {
      expect(host.querySelector("[data-worker-chip-desktop]")?.textContent).toBe("2 workers");
      expect(host.querySelector("[data-worker-chip-desktop] .bg-warning")).not.toBeNull();
      await act(async () => chip()!.click());
      expect([...host.querySelectorAll("[data-worker-list] li")].map((li) => li.textContent)).toEqual([
        "WAITOpus 5.5 · HighWaiting", "WORKOpus 5.5 · HighWorking",
      ]);
    } finally {
      await unmount();
    }
  });

  it("shows the effort next to the model in the list", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([{ run: run("SETTINGS-LIST | Muse 1.3 | max"), state: "working" }], { livePanes: null });
    try {
      await act(async () => chip()!.click());
      expect(host.querySelector("[data-worker-list] li")!.textContent).toContain("Muse 1.3 · Max");
    } finally {
      await unmount();
    }
  });

  it("shortens the effort and the model before cutting the name in the desktop menu", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([{ run: run("ARGON-TEST-LANE1 | Gemini 4 Argon | medium"), state: "working" }], { livePanes: null });
    try {
      await act(async () => chip()!.click());
      const item = host.querySelector("[data-worker-list] li")!;
      expect(item.textContent).toContain("ARGON-TEST-LANE1");
      expect(item.textContent).toContain("Med");
      expect(item.textContent).not.toContain("Medium");
      expect(item.querySelector("span.min-w-0 > span:nth-child(2)")!.className).toMatch(/(^|\s)flex-1(\s|$)/);
      expect(item.querySelector("span.min-w-0 > span:nth-child(2)")!.className).toMatch(/(^|\s)truncate(\s|$)/);
      expect(item.querySelector("span.min-w-0 > span:nth-child(3)")!.className).toMatch(/(^|\s)shrink-0(\s|$)/);
      expect(item.querySelector("span.min-w-0 > span:nth-child(3)")!.className).toMatch(/(^|\s)whitespace-pre(\s|$)/);
    } finally {
      await unmount();
    }
  });

  it("shortens the effort and the model before cutting the name in the phone sheet", async () => {
    stubMedia({ matches: true });
    const { chip, unmount } = await mount([{ run: run("ARGON-TEST-LANE1 | Gemini 4 Argon | medium"), state: "working" }], { livePanes: null });
    try {
      await act(async () => chip()!.click());
      const item = document.body.querySelector("[data-worker-list] li")!;
      expect(item.textContent).toContain("ARGON-TEST-LANE1");
      expect(item.textContent).toContain("Med");
      expect(item.textContent).not.toContain("Medium");
      expect(item.querySelector("span.min-w-0 > span:nth-child(2)")!.className).toMatch(/(^|\s)flex-1(\s|$)/);
      expect(item.querySelector("span.min-w-0 > span:nth-child(3)")!.className).toMatch(/(^|\s)shrink-0(\s|$)/);
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("closes the open list when the app asks for it on a view switch with phone=%s", async (phone) => {
    stubMedia({ matches: phone });
    const { chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)], { livePanes: new Set(["work-1"]) });
    try {
      await act(async () => chip()!.click());
      expect(document.body.querySelector("[data-worker-list]")).not.toBeNull();
      await act(async () => { window.dispatchEvent(new Event("orbit:close-worker-menu")); });
      expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      expect(chip()!.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await unmount();
    }
  });

  it("lists nothing while waiting for the live set, then lists as usual", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const runs = [shown("WORK", "working", "work-1", 1), shown("WAIT", "waiting", "wait-1", 2)];
    const { host, root, chip, unmount } = await mount(runs, { livePanes: null, waitForLive: true });
    try {
      expect(host.querySelector("[data-worker-strip]")).toBeNull();
      await act(async () => root.render(createElement(WorkerChip, { name: "Ada", runs, livePanes: new Set(["work-1"]), waitForLive: true })));
      expect(chip()!.getAttribute("aria-label")).toBe("1 working, 0 waiting, 0 failed, 0 done. Show workers");
    } finally {
      await unmount();
    }
  });

  it("lists working runs for a room chip on the desktop with unknown liveness", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    (window as unknown as { ogb?: unknown }).ogb = { terminal: {} };
    try {
      const { host, unmount } = await mount([
        shown("WORK", "working", "work-1", 1),
        shown("WAIT", "waiting", "wait-1", 2),
        shown("COPY", "done", "done-1", 3),
      ], { livePanes: null });
      try {
        expect(host.querySelector("[data-worker-chip-desktop]")?.textContent).toBe("2 workers");
        expect(host.querySelector("[data-worker-chip-desktop] .bg-warning")).not.toBeNull();
      } finally {
        await unmount();
      }
    } finally {
      (window as unknown as { ogb?: unknown }).ogb = undefined;
    }
  });

  it("hides a waiting script and keeps the working provider mark", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([
      { run: run("A | Grok 4.7 | high"), state: "working" },
      { run: run("REL-CHAIN-166 | script"), state: "waiting" },
    ], { livePanes: null });
    try {
      const desktop = [...host.querySelectorAll("[data-worker-chip-desktop] svg")];
      expect(desktop).toHaveLength(1);
      expect(desktop[0]!.classList.contains("lucide-bot")).toBe(true);
      expect(host.querySelector("[data-worker-chip-desktop] .bg-warning")).toBeNull();
      const phone = host.querySelector("[data-worker-chip-phone] svg")!;
      expect(phone.classList.contains("lucide-bot")).toBe(true);
      await act(async () => chip()!.click());
      const list = host.querySelector("[data-worker-list]")!;
      expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
        "AGrok 4.7 · HighWorking",
      ]);
      const marks = [...list.querySelectorAll("svg")];
      expect(marks.map((svg) => svg.classList.contains("lucide-scroll-text"))).toEqual([false]);
      expect(marks[0]!.getAttribute("class") ?? "").not.toContain("lucide");
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("counts and opens a renamed pane once with phone=%s", async (phone) => {
    stubMedia({ matches: phone });
    const runs = workerRuns([
      { id: "l1", at: 1, role: "bot", kind: "launch", text: "Launched GO-GOOGLE | Opus 5.5 | high\nLabel: GO-GOOGLE | Opus 5.5 | high\nSession: aaaaaaaa-1" },
      { id: "n1", at: 2, role: "bot", kind: "note", text: "[pane aaaaaaaa] [GO-GOOGLE | Opus 5.5 | high] from Wink (61902933-1c2d-4e5f-8a9b-0c1d2e3f4a5b): BLOCKED CHAIN-GP2 branch=x sha=y dirty=no" },
    ]).map((run) => ({ run, state: run.state }));
    const onOpen = vi.fn();
    const { host, root, chip, unmount } = await mount(runs, { livePanes: new Set(["aaaaaaaa-1"]), onOpenTerminalPane: onOpen });
    try {
      expect(chip()!.getAttribute("aria-label")).toBe("1 Needs help. Show workers");
      expect(host.querySelector("[data-worker-chip-desktop]")!.textContent).toBe("1 worker");
      expect(host.querySelector("[data-worker-chip-phone]")!.textContent).toBe("");
      await act(async () => chip()!.click());
      const list = document.body.querySelector("[data-worker-list]")!;
      expect(list.querySelectorAll("li")).toHaveLength(1);
      expect(list.querySelector("li")!.textContent).toBe("CHAIN-GP2Opus 5.5 · HighNeeds help");
      await act(async () => list.querySelector<HTMLButtonElement>("li > button")!.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith("aaaaaaaa-1");
      await act(async () => root.render(createElement(WorkerChip, { name: "Ada", runs, livePanes: null })));
      expect(chip()).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("keeps an unverified pane visible without a click target with phone=%s", async (phone) => {
    stubMedia({ matches: phone });
    const runs = [shown("WORK", "working", "work-1", 1)];
    const onOpen = vi.fn();
    const { root, chip, unmount } = await mount(runs, { livePanes: null, onOpenTerminalPane: onOpen });
    try {
      await act(async () => chip()!.click());
      const list = document.body.querySelector("[data-worker-list]")!;
      expect(list.querySelectorAll("li")).toHaveLength(1);
      expect(list.querySelector("li > button")).toBeNull();
      await act(async () => list.querySelector<HTMLDivElement>("li > div")!.click());
      expect(onOpen).not.toHaveBeenCalled();
      await act(async () => root.render(createElement(WorkerChip, { name: "Ada", runs, livePanes: new Set(["work-1"]), onOpenTerminalPane: onOpen })));
      const entry = document.body.querySelector<HTMLButtonElement>("[data-worker-list] li > button")!;
      await act(async () => entry.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith("work-1");
    } finally {
      await unmount();
    }
  });

  it("hides the chip when no pane is live", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, unmount } = await mount([
      shown("WORK", "working", "work-1", 1),
    ], { livePanes: new Set() });
    try {
      expect(host.querySelector("[data-worker-strip]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("shows a plain grey bot at 0 workers when the terminal can open", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, unmount } = await mount([], { onOpenTerminal: () => {} });
    try {
      for (const form of ["[data-worker-chip-desktop]", "[data-worker-chip-phone]"]) {
        const chip = host.querySelector(form)!;
        expect(chip.querySelectorAll(".lucide-bot.text-ink-secondary")).toHaveLength(1);
        expect(chip.textContent).toBe("");
        expect(chip.querySelector(".rounded-full")).toBeNull();
      }
      expect(host.querySelector("[data-worker-strip]")?.getAttribute("title")).toBe("Workers");
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens on the app event at 0 workers with phone=%s", async (phone) => {
    stubMedia({ matches: phone });
    const { chip, unmount } = await mount([], { onOpenTerminal: () => {} });
    try {
      await act(async () => { window.dispatchEvent(new Event("orbit:toggle-worker-menu")); });
      expect(chip()!.getAttribute("aria-expanded")).toBe("true");
      const list = document.body.querySelector("[data-worker-list]")!;
      expect(list.querySelectorAll("li")).toHaveLength(0);
      expect(list.querySelector("[data-worker-terminal]")?.textContent).toContain("Open terminal");
    } finally {
      await unmount();
    }
  });

  it("ends the desktop list with a pinned terminal row that names the hotkey", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const onOpen = vi.fn();
    const onPane = vi.fn();
    const runs = Array.from({ length: 8 }, (_, i) => shown(`W${i}`, "working", `s${i}`, i));
    const { host, chip, unmount } = await mount(runs, { onOpenTerminal: onOpen, onOpenTerminalPane: onPane });
    try {
      await act(async () => chip()!.click());
      const list = host.querySelector("[data-worker-list]")!;
      const row = list.lastElementChild!;
      expect(row.hasAttribute("data-worker-terminal")).toBe(true);
      expect(row.querySelector(".lucide-square-terminal, .lucide-terminal-square")).not.toBeNull();
      expect(row.textContent).toBe("Open terminalCtrl+`");
      const scroller = [...list.querySelectorAll<HTMLElement>("*")].find((el) => el.className.includes("overflow-y-auto"))!;
      expect(scroller.contains(row)).toBe(false);
      await act(async () => (row as HTMLButtonElement).click());
      expect(onOpen).toHaveBeenCalledOnce();
      expect(onPane).not.toHaveBeenCalled();
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([["en", "Open terminal"], ["ko", "터미널 열기"]] as const)("ends the %s phone sheet with the terminal row and no hotkey", async (locale, label) => {
    stubMedia({ matches: true });
    const onOpen = vi.fn();
    const { chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)], { onOpenTerminal: onOpen, locale });
    try {
      await act(async () => chip()!.click());
      const sheet = document.body.querySelector("[data-worker-list]")!;
      const row = sheet.lastElementChild!;
      expect(row.hasAttribute("data-worker-terminal")).toBe(true);
      expect(row.textContent).toBe(label);
      expect(row.className.split(" ")).toContain("shrink-0");
      expect(sheet.querySelector("ul")!.contains(row)).toBe(false);
      await act(async () => (row as HTMLButtonElement).click());
      expect(onOpen).toHaveBeenCalledOnce();
      expect(document.body.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    } finally {
      await unmount();
      applyLocale("en");
    }
  });

  it("keeps the desktop worker menu open when Escape closes the reader above it", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    const readerHost = document.createElement("div");
    document.body.append(readerHost);
    const reader = createRoot(readerHost);
    const onClose = vi.fn();
    try {
      await act(async () => chip()!.click());
      await act(async () => reader.render(createElement(MediaViewer, { image: { src: "/api/attachments/test.png", name: "test.png" }, onClose })));
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(onClose).toHaveBeenCalledOnce();
      expect(host.querySelector("[data-worker-list]")).not.toBeNull();
      await act(async () => reader.unmount());
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      expect(document.activeElement).toBe(chip());
    } finally {
      await act(async () => reader.unmount());
      readerHost.remove();
      await unmount();
    }
  });

  it("closes the desktop menu on escape and outside click, and focus returns to the chip", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      const opener = chip()!;
      opener.focus();
      await act(async () => opener.click());
      expect(host.querySelector("[data-worker-list]")).not.toBeNull();
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      expect(document.activeElement).toBe(opener);
      outside.focus();
      await act(async () => opener.click());
      await act(async () => outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
      await unmount();
    }
  });

  it("closes the open desktop list when the phone breakpoint flips", async () => {
    let flip: (() => void) | undefined;
    stubMedia({ matches: false, addEventListener: (_type, listener) => { flip ??= listener; } });
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    try {
      await act(async () => chip()!.click());
      expect(host.querySelector("[data-worker-list]")).not.toBeNull();
      await act(async () => flip!());
      expect(host.querySelector("[data-worker-list]:not([data-closing])")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("mounts when matchMedia has no addEventListener", async () => {
    stubMedia({ matches: false });
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    try {
      await act(async () => chip()!.click());
      expect(host.querySelector("[data-worker-list]")).not.toBeNull();
    } finally {
      await unmount();
    }
  });

  it("insets entries on the desktop dropdown but not in the phone sheet", async () => {
    const runs = [shown("WORK", "working", "work-1", 1)];
    stubMedia({ matches: false });
    const desktop = await mount(runs, { onOpenTerminalPane: () => {}, livePanes: new Set(["work-1"]) });
    try {
      await act(async () => desktop.chip()!.click());
      expect(desktop.host.querySelector("[data-worker-list] li > button")?.className).toContain("px-3");
    } finally {
      await desktop.unmount();
    }
    stubMedia({ matches: true });
    const phone = await mount(runs, { onOpenTerminalPane: () => {}, livePanes: new Set(["work-1"]) });
    try {
      await act(async () => phone.chip()!.click());
      const entry = document.body.querySelector("[data-worker-list] li > button")!;
      expect(entry.className).not.toMatch(/(^|\s)px-/);
    } finally {
      await phone.unmount();
    }
  });

  it("keeps the phone sheet's scrollbar in its side padding, clear of the status", async () => {
    const runs = [shown("WORK", "working", "work-1", 1)];
    stubMedia({ matches: true });
    const phone = await mount(runs, { onOpenTerminalPane: () => {}, livePanes: new Set(["work-1"]) });
    try {
      await act(async () => phone.chip()!.click());
      const sheet = document.body.querySelector("[data-worker-list]")!;
      expect(sheet.className.split(" ")).toContain("px-5");
      expect(sheet.querySelector("ul")!.className.split(" ")).toEqual(expect.arrayContaining(["overflow-y-auto", "-mx-5", "px-5"]));
    } finally {
      await phone.unmount();
    }
    stubMedia({ matches: false });
    const desktop = await mount(runs, { onOpenTerminalPane: () => {}, livePanes: new Set(["work-1"]) });
    try {
      await act(async () => desktop.chip()!.click());
      expect(desktop.host.querySelector("[data-worker-list] ul")!.className).not.toContain("-mx-5");
    } finally {
      await desktop.unmount();
    }
  });

  it.each([340, 420, 620])("keeps the desktop menu inside a %spx chat column", async (columnWidth) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    const main = document.createElement("main");
    document.body.append(main);
    main.append(host);
    const box = (left: number, right: number) => new window.DOMRect(left, 0, right - left, 40);
    vi.spyOn(main, "getBoundingClientRect").mockReturnValue(box(280, 280 + columnWidth));
    vi.spyOn(chip()!.parentElement!, "getBoundingClientRect").mockReturnValue(box(436, 470));
    try {
      await act(async () => chip()!.click());
      const menu = host.querySelector<HTMLElement>("[data-worker-list]")!;
      const width = parseFloat(menu.style.width || menu.className.match(/\bw-\[(\d+)px\]/)?.[1] || "0");
      const right = 470 - parseFloat(menu.style.right);
      expect(right - width).toBeGreaterThanOrEqual(288);
      expect(right).toBeLessThanOrEqual(280 + columnWidth - 8);
      expect(width).toBe(Math.min(440, columnWidth - 16));
    } finally {
      await unmount();
      main.remove();
    }
  });

  it.each(["window", "column"])("repositions the desktop menu when the %s resizes", async (target) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const callbacks: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { callbacks.push(callback); }
      observe() {}
      disconnect() {}
    });
    const { host, chip, unmount } = await mount([shown("WORK", "working", "work-1", 1)]);
    const main = document.createElement("main");
    document.body.append(main);
    main.append(host);
    const box = (left: number, right: number) => new window.DOMRect(left, 0, right - left, 40);
    const column = vi.spyOn(main, "getBoundingClientRect").mockReturnValue(box(280, 700));
    const row = vi.spyOn(chip()!.parentElement!, "getBoundingClientRect").mockReturnValue(box(436, 470));
    try {
      await act(async () => chip()!.click());
      expect(host.querySelector<HTMLElement>("[data-worker-list]")!.style.right).toBe("-222px");
      expect(host.querySelector<HTMLElement>("[data-worker-list]")!.style.width).toBe("404px");
      column.mockReturnValue(box(280, 900));
      row.mockReturnValue(box(816, 850));
      await act(async () => {
        if (target === "window") window.dispatchEvent(new Event("resize"));
        else for (const callback of callbacks) callback();
      });
      expect(host.querySelector<HTMLElement>("[data-worker-list]")!.style.right).toBe("0px");
      expect(host.querySelector<HTMLElement>("[data-worker-list]")!.style.width).toBe("440px");
    } finally {
      await unmount();
      main.remove();
    }
  });

  it("scrolls a desktop list of eight entries", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const runs = Array.from({ length: 8 }, (_, i) => shown(`W${i}`, "working", `s${i}`, i));
    const { host, chip, unmount } = await mount(runs, { onOpenTerminalPane: () => {} });
    try {
      await act(async () => chip()!.click());
      const list = host.querySelector("[data-worker-list]")!;
      const scroller = [...list.querySelectorAll<HTMLElement>("*")].find((el) => el.className.includes("max-h-") && el.className.includes("overflow-y-auto"));
      expect(scroller?.querySelectorAll("li")).toHaveLength(8);
    } finally {
      await unmount();
    }
  });

  it("opens the one live pane that matches a note-only run", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const base = shown("OLD", "waiting", "ignored", 1);
    const onOpen = vi.fn();
    const { host, chip, unmount } = await mount(
      [{ run: { ...base.run, sessionId: null, pane8: "abcd1234" }, state: "waiting" }],
      { onOpenTerminalPane: onOpen, livePanes: new Set(["abcd1234-full", "zzzzzzzz-other"]) },
    );
    try {
      await act(async () => chip()!.click());
      const entry = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("OLD"))!;
      await act(async () => entry.click());
      expect(onOpen).toHaveBeenCalledWith("abcd1234-full");
    } finally {
      await unmount();
    }
  });

  describe("phone sheet swipe", () => {
    const openSheet = async (count: number, reduce = false) => {
      Object.defineProperty(window, "matchMedia", { value: (query: string) => ({ matches: query.includes("reduce") ? reduce : true }), configurable: true, writable: true });
      const runs = Array.from({ length: count }, (_, i) => shown(`W${i}`, "working", `s${i}`, i));
      const onOpen = vi.fn();
      const mounted = await mount(runs, { onOpenTerminalPane: onOpen, livePanes: new Set(runs.map((entry) => entry.run.id)) });
      await act(async () => mounted.chip()!.click());
      const sheet = document.body.querySelector<HTMLElement>("[data-worker-list]")!;
      // happy-dom has no layout
      Object.defineProperty(sheet, "offsetHeight", { configurable: true, value: 600 });
      return { ...mounted, sheet, row: sheet.querySelector<HTMLButtonElement>("li > button")!, onOpen };
    };
    const touch = (target: Element, type: string, y: number, timeStamp: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 200, clientY: y }] });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      target.dispatchEvent(event);
      return event;
    };
    const drag = async (target: Element, ys: number[], ms: number) => {
      const events: Event[] = [];
      await act(async () => {
        ys.forEach((y, i) => events.push(touch(target, i === 0 ? "touchstart" : "touchmove", y, i * ms)));
        events.push(touch(target, "touchend", 0, ys.length * ms));
      });
      return events;
    };

    it("tops the phone sheet with a grabber screen readers skip", async () => {
      const { sheet, unmount } = await openSheet(1);
      try {
        expect(sheet.firstElementChild!.getAttribute("aria-hidden")).toBe("true");
        expect(sheet.firstElementChild!.className).toMatch(/(^|\s)bg-ink-secondary\/40(\s|$)/);
      } finally {
        await unmount();
      }
    });

    it("follows the finger down 1:1, never up, and springs back from a drag under a third of its height", async () => {
      const { sheet, row, chip, unmount } = await openSheet(1);
      try {
        await act(async () => {
          touch(row, "touchstart", 300, 0);
          touch(row, "touchmove", 340, 200);
        });
        expect(sheet.style.translate).toBe("0 40px");
        await act(async () => touch(row, "touchmove", 280, 400));
        expect(sheet.style.translate).toBe("0 0px");
        await act(async () => touch(row, "touchmove", 400, 600));
        await act(async () => touch(row, "touchmove", 470, 800));
        expect(sheet.style.translate).toBe("0 170px");
        let end!: Event;
        await act(async () => { end = touch(row, "touchend", 0, 1000); });
        expect(end.defaultPrevented).toBe(true);
        expect(chip()!.getAttribute("aria-expanded")).toBe("true");
        expect(sheet.style.translate).toBe("0 0");
        await act(() => new Promise<void>((done) => setTimeout(done, SWIPE_MOTION_MS + 40)));
        expect(sheet.style.translate).toBe("");
        await act(async () => sheet.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
        expect(chip()!.getAttribute("aria-expanded")).toBe("false");
      } finally {
        await unmount();
      }
    });

    it.each([
      ["a slow drag past a third of its height", [300, 360, 420, 490], 200],
      ["a quick short flick", [300, 320, 340], 16],
    ])("closes on %s", async (_name, ys, ms) => {
      const { sheet, row, chip, unmount } = await openSheet(1);
      try {
        const events = await drag(row, ys, ms);
        expect(events.at(-1)!.defaultPrevented).toBe(true);
        await vi.waitFor(() => expect(chip()!.getAttribute("aria-expanded")).toBe("false"));
        expect(sheet.isConnected).toBe(false);
      } finally {
        await unmount();
      }
    });

    it("springs back from a quick short drag that stops before the finger lifts", async () => {
      const { sheet, row, chip, unmount } = await openSheet(1);
      try {
        await act(async () => {
          touch(row, "touchstart", 300, 0);
          touch(row, "touchmove", 320, 16);
          touch(row, "touchmove", 340, 32);
          touch(row, "touchend", 0, 182);
        });
        expect(chip()!.getAttribute("aria-expanded")).toBe("true");
        expect(sheet.style.translate).toBe("0 0");
      } finally {
        await unmount();
      }
    });

    it("lets a scrolled list scroll first and drags the sheet only from the list's top", async () => {
      const { sheet, row, chip, unmount } = await openSheet(13);
      const list = sheet.querySelector("ul")!;
      try {
        list.scrollTop = 40;
        const scroll = await drag(row, [300, 360, 420, 490], 200);
        expect(scroll.some((event) => event.defaultPrevented)).toBe(false);
        expect(sheet.style.translate).toBe("");
        expect(chip()!.getAttribute("aria-expanded")).toBe("true");
        list.scrollTop = 0;
        await drag(row, [300, 360, 420, 490], 200);
        await vi.waitFor(() => expect(chip()!.getAttribute("aria-expanded")).toBe("false"));
      } finally {
        await unmount();
      }
    });

    it("keeps the list scrolling into itself from its top after scrolling back up", async () => {
      const { sheet, unmount } = await openSheet(13);
      const list = sheet.querySelector("ul")!;
      const scrollTo = async (top: number) => {
        list.scrollTop = top;
        await act(async () => { list.dispatchEvent(new Event("scroll")); });
      };
      try {
        expect(list.className).toMatch(/(^|\s)touch-pan-down(\s|$)/);
        expect(list.className).toMatch(/(^|\s)touch-pinch-zoom(\s|$)/);
        await scrollTo(40);
        expect(list.style.touchAction).toBe("pan-y pinch-zoom");
        await scrollTo(0);
        expect(list.style.touchAction).toBe("pan-down pinch-zoom");
      } finally {
        await unmount();
      }
    });

    it.each([0, 4, 8])("leaves every event of a %i px jitter tap uncancelled and claims a pull", async (jitter) => {
      const { sheet, row, onOpen, chip, unmount } = await openSheet(1);
      try {
        await act(async () => {
          touch(row, "touchstart", 300, 0);
          touch(row, "touchmove", 312, 200);
        });
        expect(sheet.style.translate).toBe("0 12px");
        let end!: Event;
        await act(async () => { end = touch(row, "touchend", 0, 400); });
        expect(end.defaultPrevented).toBe(true);
        const tap = await drag(row, [300, 300 + jitter / 2, 300 + jitter], 50);
        expect(tap.some((event) => event.defaultPrevented)).toBe(false);
        expect(sheet.style.translate).toBe("");
        expect(onOpen).not.toHaveBeenCalled();
        expect(chip()!.getAttribute("aria-expanded")).toBe("true");
      } finally {
        await unmount();
      }
    });

    it("closes on a long drag without following the finger under reduced motion", async () => {
      const { sheet, row, chip, unmount } = await openSheet(1, true);
      try {
        await act(async () => {
          touch(row, "touchstart", 300, 0);
          touch(row, "touchmove", 500, 1000);
        });
        expect(sheet.style.translate).toBe("");
        await act(async () => touch(row, "touchend", 0, 1200));
        expect(chip()!.getAttribute("aria-expanded")).toBe("false");
        expect(sheet.isConnected).toBe(false);
      } finally {
        await unmount();
      }
    });
  });
});

it("lists the same open helpers, in the same order, on the PC that runs them and on the other one", () => {
  const pane = (i: number) => `abc0000${i}-1111-4111-8111-111111111111`;
  const launch = (i: number, name: string, activity: Message["workerActivity"]): Message => ({ id: `launch${i}`, at: i, role: "bot", kind: "launch", text: `Launched ${name}\nSession: ${pane(i)}`, workerActivity: activity });
  const rows: Message[] = [
    launch(1, "Work", { state: "working", at: 11, open: true }), launch(2, "Rest", { state: "ended", at: 12, open: true }), launch(3, "Told", { state: "ended", at: 13, open: true }),
    launch(4, "Ask", { state: "waiting", at: 14, open: true }), launch(5, "Gone", { state: "ended", at: 15, open: false }),
    { id: "told", at: 20, role: "bot", kind: "note", workerSessionId: pane(3), text: `[pane ${pane(3).slice(0, 8)}] [Told] DONE Told branch=x sha=y dirty=no` },
  ];
  const list = (remoteWorker: boolean, livePanes: Set<string>) => listedFor({ name: "Coach", livePanes, runs: shownWorkers(workerRuns(rows.map(row => ({ ...row, remoteWorker }))), livePanes) }).map(({ run, state }) => [run.nick, state]);
  const here = list(false, new Set([1, 2, 3, 4].map(pane)));
  expect(here).toHaveLength(4);
  expect(list(true, new Set())).toEqual(here);
});
