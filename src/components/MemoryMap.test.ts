// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { LIGHT_SKIN_IDS, SKINS } from "@/lib/skins";
import type { Bot } from "@/state/store";
import { MemoryMap } from "./MemoryMap";
import { smoothGlow } from "./MemoryMapGlow";
import { disc, ramp, render, stops } from "./MemoryMapGlowPaint";

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "MemoryMap.css"), "utf8");
const rule = (selector: string) => css.match(new RegExp(`^${selector.replace(".", "\\.")} \\{([^}]*)\\}`, "m"))?.[1] ?? "";
const bot = { id: "b", threadId: "t", messages: [], tasks: [] } as unknown as Bot;
const text = "- Uses VS Code (noted 2026-10-29)\n- Freshman in CS (noted 2026-10-25)\n- Has ADHD (noted 2026-10-17)\n- Has Linux available (noted 2026-10-17)\n- Feedback style: lead with \"not quite\" (noted 2026-10-30)";
const topics = [{ name: "reps-content-preferences.md", bytes: 1135 }, { name: "interview-direction.md", bytes: 842 }];
const rest = {
  goAheads: 1, choices: 1, notes: 0, back: 1, beforeBytes: 10_000, afterBytes: 8_000, kept: 24,
  items: [
    { text: "Open the blog draft?: Yes, open it", back: false, kind: "go-ahead" as const },
    { text: "Sign color: Cream", back: false, kind: "choice" as const },
    { text: "Sidebar width: 240 px", back: true, kind: "choice" as const },
  ],
};
const resting = [
  { text: "Open the blog draft?: Yes, open it", kind: "go-ahead" as const },
  { text: "Sign color: Cream", kind: "choice" as const },
  { text: "Card corners: Round", kind: "choice" as const },
  { text: null, kind: "choice" as const },
];
const sleep = { sleptAt: new Date().setHours(3, 12), rest, resting, movedOut: [], undone: false, onUndo: vi.fn(), onUndoNight: vi.fn() };
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("prefers-reduced-motion"), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  }));
});
async function mount(props: Partial<Parameters<typeof MemoryMap>[0]> = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(MemoryMap, { bot, text, topics, active: true, ...props })));
}
afterEach(async () => {
  await act(async () => root?.unmount()); host?.remove();
  applyLocale("en");
  vi.restoreAllMocks();
});

describe("MemoryMap", () => {
  it("names each kind with its hint and count", async () => {
    await mount();
    const panel = (kind: string) => host.querySelector(`[data-kind="${kind}"]`)!.textContent;
    expect(panel("long")).toContain("Long-Term Memory");
    expect(panel("long")).toContain("Facts it keeps about you");
    expect(panel("long")).toContain("2facts");
    expect(panel("knowledge")).toContain("2files");
    expect(panel("muscle")).toContain("1lesson");
    expect(host.querySelector(".mm-live")!.textContent).toContain("Uses VS Code");
  });

  it("opens Habits to its lessons on a tap", async () => {
    await mount();
    const muscle = host.querySelector<HTMLButtonElement>('button.mm-panel[data-kind="muscle"]')!;
    await act(async () => muscle.click());
    expect(muscle.getAttribute("aria-expanded")).toBe("true");
    expect(muscle.parentElement!.querySelector(".mm-list")!.textContent).toContain("Feedback style");
  });

  it.each([
    ["lights done steps from the left whatever their order", ["pending", "done", "active", "done"], "++*-"],
    ["scales 19 steps to 12 segments", [...Array(9).fill("done"), "active", ...Array(9).fill("pending")], "++++++*-----"],
    ["lights every segment with no glow once all are done", ["done", "done", "done"], "+++"],
    ["glows the first segment before any step is done", ["active", "pending", "pending"], "*--"],
  ] as const)("%s", async (_, statuses, bar) => {
    const plan = statuses.map((status, index) => ({ step: String(index), status }));
    await mount({ bot: { ...bot, tasks: [{ threadId: "t", taskState: { goal: "Ship", plan, nextAction: "", blockers: [], completed: [], evidence: [], artifacts: [] } }] } as unknown as Bot });
    expect([...host.querySelectorAll(".mm-steps i")].map((each) => each.hasAttribute("data-now") ? "*" : each.hasAttribute("data-done") ? "+" : "-").join("")).toBe(bar);
    expect(host.querySelector(".mm-task-meta")!.textContent).toBe(`${statuses.filter((each) => each === "done").length} of ${statuses.length} steps done`);
  });

  it("never shows raw attachment or pasted-text tags in Working Memory", async () => {
    const goal = 'look at this shelf w1 <attached-image path="D:\\wink\\attachments\\35612d06.png" /> and <attached-file path="D:\\wink\\notes.md" name="notes.md" /> <pasted-text index="1">\nextra detail\n</pasted-text>';
    const nextAction = 'look at this shelf w1 <attached-image path="D:\\wink\\attachments\\35612d06.png" /> <pasted-text index="1">';
    await mount({ bot: { ...bot, tasks: [{ threadId: "t", taskState: { goal, plan: [], nextAction, blockers: [], completed: [], evidence: [], artifacts: [] } }] } as unknown as Bot });
    const goalEl = host.querySelector(".mm-task-goal")!;
    const nextEl = host.querySelector(".mm-task-next")!;
    expect(goalEl.textContent).toContain("look at this shelf w1");
    expect(goalEl.textContent).toContain("notes.md");
    expect(goalEl.textContent).toContain("extra detail");
    for (const shown of [goalEl.textContent, goalEl.getAttribute("title"), nextEl.textContent]) {
      expect(shown).not.toContain("<attached-image");
      expect(shown).not.toContain("<attached-file");
      expect(shown).not.toContain("<pasted-text");
      expect(shown).not.toContain("35612d06.png");
    }

    await act(async () => root.unmount());
    await mount({ bot: { ...bot, tasks: [{ threadId: "t", taskState: { goal: '<attached-image path="D:\\wink\\only.png" />', plan: [], nextAction: '<pasted-text index="1">', blockers: [], completed: [], evidence: [], artifacts: [] } }] } as unknown as Bot });
    expect(host.querySelector(".mm-task-goal")!.textContent).toBe("[image]");
    expect(host.querySelector(".mm-task-next")).toBeNull();
  });

  it.each([["en", "From Mina · Dec 23", "Undo"], ["ko", "Mina 님이 알려 줌 · 12월 23일", "되돌리기"]] as const)("a taught line says who and when, and its Undo names that line (%s)", async (locale, from, undo) => {
    const line = "- Write dates like 12월 26일. (from Mina, noted 2026-12-23)";
    const onUndoLesson = vi.fn();
    applyLocale(locale);
    await mount({ text: `${text}\n${line}`, onUndoLesson });
    await act(async () => host.querySelector<HTMLButtonElement>('button.mm-panel[data-kind="muscle"]')!.click());
    const rows = [...host.querySelectorAll(".mm-list li")];
    expect(rows.map((row) => row.textContent)).toEqual([`Write dates like 12월 26일.${from}${undo}`, expect.stringContaining("Feedback style")]);
    expect(host.querySelectorAll(".mm-list .mm-undo")).toHaveLength(1);
    await act(async () => rows[0]!.querySelector("button")!.click());
    expect(onUndoLesson.mock.calls).toEqual([[line]]);
  });

  it("draws the rings as soft glows behind the badge, never a line", () => {
    const ring = rule(".mm-orbit");
    expect(ring).toContain("z-index: -1");
    expect(ring).not.toMatch(/gradient|border:/);
    expect(ring).toMatch(/box-shadow: 0 0 \d+px/);
    const grown = Math.max(...[...css.split("\n").find((line) => line.startsWith("@keyframes mm-ring"))!.matchAll(/scale: ([\d.]+)/g)].map((each) => Number(each[1])));
    const badge = Number(rule(".mm-brain").match(/width: (\d+)px/)![1]);
    for (const size of [".mm-orbit-near", ".mm-orbit-far"]) expect(Number(rule(size).match(/width: (\d+)px/)![1]) * grown).toBeLessThanOrEqual(badge);
  });

  it("tints the Habits icon the Knowledge violet and keeps its count plain", () => {
    const icon = (kind: string) => css.match(new RegExp(`^\\[data-kind="${kind}"\\] \\.mm-icon \\{([^}]*)\\}`, "m"))?.[1] ?? "";
    expect(icon("muscle")).toContain("color: rgb(var(--mm-violet));");
    expect(icon("muscle")).toBe(icon("knowledge"));
    expect(rule(".mm-bottom .mm-count b")).toContain("background: none; color: var(--color-ink);");
  });

  it("keeps Live now at 4.5:1 on its panel in every skin, cyan on dark and indigo on light", () => {
    const skins = ["../styles.css", "../skins/fresh-dark.css"].map((file) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const rootCard = skins.match(/(?:@theme|:root)\s*\{[^}]*--color-card:\s*(#[0-9a-f]{6})/i)![1];
    const card = (id: string) => [...skins.matchAll(/([^{}]*)\{[^{}]*--color-card:\s*(#[0-9a-f]{6})[^{}]*\}/gi)].filter(([, selector]) => selector.includes(`[data-skin="${id}"]`)).at(-1)?.[2] ?? rootCard;
    const hex = (value: string) => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
    const lum = (rgb: number[]) => rgb.map((c) => c / 255).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const hue = ([r, g, b]: number[]) => { const max = Math.max(r, g, b), d = max - Math.min(r, g, b); return 60 * (max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d); };
    const triplet = (name: string, body: string) => body.match(new RegExp(`--mm-${name}: (\\d+ \\d+ \\d+);`))![1].split(" ").map(Number);
    const light = css.slice(css.indexOf(":is([data-skin="));
    const [cyan, indigo, lightInk] = [triplet("cyan", rule(".mm")), triplet("indigo", rule(".mm")), triplet("live-ink", light)];
    expect(rule(".mm")).toContain("--mm-live-ink: var(--mm-cyan);");
    expect(rule(".mm-live-tag")).toContain("color: rgb(var(--mm-live-ink));");
    expect(Math.abs(hue(lightInk) - hue(indigo))).toBeLessThan(1);
    expect(rule(".mm-live-dot")).toContain("background: rgb(var(--mm-live-ink));");
    for (const { id } of SKINS) {
      expect(light.slice(0, light.indexOf(" .mm {")).includes(`[data-skin="${id}"]`), id).toBe(LIGHT_SKIN_IDS.has(id));
      const panel = hex(card(id)).map((c, i) => c * 0.92 + indigo[i] * 0.08);
      const own = css.match(new RegExp(`\\[data-skin="${id}"\\] \\.mm \\{ --mm-live-ink: (\\d+ \\d+ \\d+); \\}`))?.[1].split(" ").map(Number);
      const [hi, lo] = [lum(own ?? (LIGHT_SKIN_IDS.has(id) ? lightInk : cyan)), lum(panel)].sort((a, b) => b - a);
      expect((hi + 0.05) / (lo + 0.05), id).toBeGreaterThanOrEqual(4.5);
    }
  });

  const asked = (statuses: string[]) => ({ ...bot, tasks: [{ threadId: "t", taskState: { goal: "Group release", plan: [], nextAction: "", updatedAt: 1, asks: statuses.map((status, at) => ({ text: `Ask ${at}`, at, status })) } }] }) as unknown as Bot;

  it("lists open asks right under Working Memory with a calm tag each", async () => {
    await mount({ bot: asked(["building", "waiting-for-user", "open", "done"]) });
    const live = host.querySelector(".mm-live")!;
    const box = live.querySelector(".mm-asks")!;
    expect([...live.querySelectorAll(".mm-sec-name")].map((each) => each.textContent)).toEqual(["Working Memory", "To Do · 3 open", "Just Learned"]);
    const rows = [...box.querySelectorAll(".mm-asks-open li")];
    expect(rows.map((row) => row.textContent)).toEqual(["Ask 0building", "Ask 1waiting for you", "Ask 2open"]);
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["building", "waiting-for-user", "open"]);
  });

  it("labels the bot's own question as a question, en and ko", async () => {
    const asks = [{ text: "Ship it?", at: 1, status: "open", kind: "question" }, { text: "Fix login", at: 2, status: "open" }];
    const questioned = { ...bot, tasks: [{ threadId: "t", taskState: { goal: "g", plan: [], nextAction: "", updatedAt: 1, asks } }] } as unknown as Bot;
    await mount({ bot: questioned });
    expect([...host.querySelectorAll(".mm-asks-open li")].map((row) => row.textContent)).toEqual(["Ship it?question for you", "Fix loginopen"]);
    await act(async () => root.unmount());
    applyLocale("ko");
    await mount({ bot: questioned });
    expect(host.querySelector(".mm-asks-open li")!.textContent).toBe("Ship it?답할 질문");
  });

  it("folds done and declined asks behind a count and keeps them", async () => {
    await mount({ bot: asked(["building", "done", "declined", "done"]) });
    const toggle = host.querySelector<HTMLButtonElement>(".mm-asks-done-toggle")!;
    expect(toggle.textContent).toBe("3 done");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect([...host.querySelectorAll(".mm-asks-closed li")].map((row) => row.textContent)).toEqual(["Ask 1done", "Ask 2declined", "Ask 3done"]);
  });

  it("says so in one line when nothing was asked, and when all are done", async () => {
    await mount({ bot: asked([]) });
    expect(host.querySelector(".mm-asks")!.textContent).toBe("To DoWhat you asked forNothing asked yet.");
    await act(async () => root.unmount());
    await mount({ bot: asked(["done"]) });
    expect(host.querySelector(".mm-asks .mm-empty")!.textContent).toBe("All done.");
  });

  it("shows the asks in Korean", async () => {
    applyLocale("ko");
    await mount({ bot: asked(["waiting-for-user", "done"]) });
    expect(host.querySelector(".mm-asks .mm-sec-name")!.textContent).toBe("할 일 · 1개 남음");
    expect(host.querySelector(".mm-asks-open li")!.textContent).toBe("Ask 0확인 기다림");
    expect(host.querySelector(".mm-asks-done-toggle")!.textContent).toBe("1개 완료");
  });

  it("shows the first 3 open asks, then all of them in place, en and ko", async () => {
    await mount({ bot: asked([...Array(11).fill("open"), "building", "done"]) });
    const shown = () => [...host.querySelectorAll(".mm-asks-open li")].map((row) => row.textContent);
    const more = host.querySelector<HTMLButtonElement>(".mm-asks-more")!;
    expect(host.querySelector(".mm-asks .mm-sec-name")!.textContent).toBe("To Do · 12 open");
    expect(shown()).toEqual(["Ask 0open", "Ask 1open", "Ask 2open"]);
    expect(more.textContent).toBe("Show all 12");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await act(async () => more.click());
    expect(shown()).toHaveLength(10);
    expect(more.textContent).toBe("Show less");
    const rest = host.querySelector<HTMLButtonElement>(".mm-asks-rest + .mm-asks-more")!;
    expect(rest.textContent).toBe("Show all (12)");
    await act(async () => rest.click());
    expect(shown()).toHaveLength(12);
    expect(host.querySelector(".mm-asks-rest + .mm-asks-more")).toBeNull();
    await act(async () => more.click());
    await act(async () => more.click());
    expect(shown()).toHaveLength(10);
    await act(async () => root.unmount());
    applyLocale("ko");
    await mount({ bot: asked(["open", "open", "open", "building"]) });
    expect(host.querySelector(".mm-asks-open li")!.textContent).toBe("Ask 0시작 전");
    expect(host.querySelector(".mm-asks-more")!.textContent).toBe("4개 모두 보기");
  });

  it.each([["long", 97], ["knowledge", 100]] as const)("opens a long %s to its first 10 rows and one Show all row, and starts short again after a close", async (kind, total) => {
    const facts = Array.from({ length: 100 }, (_, index) => `- Fact ${index} (noted 2026-10-29)`).join("\n");
    await mount({ text: facts, topics: Array.from({ length: 100 }, (_, index) => ({ name: `topic-${index}.md`, bytes: 100 })) });
    const panel = host.querySelector<HTMLButtonElement>(`button.mm-panel[data-kind="${kind}"]`)!;
    const rows = () => panel.parentElement!.querySelectorAll(".mm-fold .mm-list > li");
    const more = () => panel.parentElement!.querySelector<HTMLButtonElement>(".mm-fold .mm-list + .mm-asks-more");
    await act(async () => panel.click());
    expect(rows()).toHaveLength(10);
    expect(more()!.textContent).toBe(`Show all (${total})`);
    await act(async () => more()!.click());
    expect(rows()).toHaveLength(total);
    expect(more()).toBeNull();
    await act(async () => panel.click());
    await act(async () => panel.click());
    expect(rows()).toHaveLength(10);
  });

  it("names the Show all row in Korean", async () => {
    applyLocale("ko");
    await mount({ bot: asked(Array(12).fill("done")) });
    await act(async () => host.querySelector<HTMLButtonElement>(".mm-asks-done-toggle")!.click());
    expect(host.querySelectorAll(".mm-asks-closed li")).toHaveLength(10);
    expect(host.querySelector(".mm-asks-closed + .mm-asks-more")!.textContent).toBe("모두 보기 (12)");
  });

  it("keeps three or fewer open asks without a Show all row", async () => {
    await mount({ bot: asked(["open", "building", "waiting-for-user"]) });
    expect(host.querySelectorAll(".mm-asks-open li")).toHaveLength(3);
    expect(host.querySelector(".mm-asks-more")).toBeNull();
  });

  it("lets the Live card do the only scrolling, in gray tones only", () => {
    expect(rule(".mm-asks-list")).not.toMatch(/max-height|overflow/);
    const asks = css.split("\n").filter((line) => line.startsWith(".mm-asks")).join("\n");
    expect(asks).not.toMatch(/--mm-(cyan|indigo|violet|pale|live-ink)|--color-(accent|success)/);
  });

  const said = (selector: string) => [...host.querySelectorAll(selector)].map((each) => each.textContent!.replace(/\s/g, " "));
  const opener = () => host.querySelector<HTMLButtonElement>(".mm-sleep-open")!;
  const wide = () => vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1300);

  it("hides the Sleep line until a night has put notes to rest", async () => {
    await mount();
    expect(host.querySelector(".mm-sleep")).toBeNull();
    expect(host.textContent).not.toContain("Slept");
  });

  it.each([
    ["en", "Slept at 3:12 AM", ["kept 24", "resting 4", "back 1"], "Undo"],
    ["ko", "오전 3:12에 잤어요", ["기억 중 24", "쉬는 중 4", "돌아옴 1"], "되돌리기"],
  ] as const)("shows the newest night under the brain with its counts and Undo in %s", async (locale, when, counts, undo) => {
    applyLocale(locale);
    const onUndo = vi.fn();
    await mount({ sleep: { ...sleep, onUndo } });
    expect(said(".mm-core .mm-sleep-when")).toEqual([when]);
    expect(said(".mm-sleep-stats span")).toEqual(counts);
    expect(said(".mm-sleep-stats b")).toEqual(["24", "4", "1"]);
    expect(said(".mm-undo")).toEqual([undo]);
    await act(async () => host.querySelector<HTMLButtonElement>(".mm-undo")!.click());
    expect(onUndo).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    ["kept always, no resting", { rest: { ...rest, goAheads: 0, choices: 0, back: 2, kept: 0 }, resting: [] }, ["kept 0", "back 2"]],
    ["no back", { rest: { ...rest, back: 0 } }, ["kept 24", "resting 4"]],
    ["no kept for a night from before it was counted", { rest: { ...rest, back: 0, kept: undefined } }, ["resting 4"]],
    ["nothing rests any more", { rest: { ...rest, back: 0 }, resting: [] }, ["kept 24"]],
  ])("draws no count of 0: %s", async (_, props, shown) => {
    await mount({ sleep: { ...sleep, ...props } });
    expect(said(".mm-sleep-stats span")).toEqual(shown);
  });

  it.each([["en", "Slept Nov 7 at 3:12 AM"], ["ko", "11월 7일 오전 3:12에 잤어요"]] as const)("says the day of a night before today in %s", async (locale, when) => {
    applyLocale(locale);
    await mount({ sleep: { ...sleep, sleptAt: new Date(2025, 10, 7, 3, 12).getTime() } });
    expect(said(".mm-sleep-when")).toEqual([when]);
  });

  it("says a night was undone, with nothing left to press", async () => {
    await mount({ sleep: { ...sleep, resting: [], undone: true, onUndo: undefined } });
    expect(said(".mm-sleep-stats span")).toEqual(["Undone", "kept 24"]);
    expect(host.querySelector(".mm-sleep button")).toBeNull();
  });

  it("still says what rests from the nights before when the newest was undone", async () => {
    await mount({ sleep: { ...sleep, resting: resting.slice(1), undone: true, onUndo: undefined } });
    expect(said(".mm-sleep-stats span")).toEqual(["Undone", "kept 24", "resting 3"]);
  });

  it.each([
    ["en", ["kept 24", "resting 4", "back 1"], ["kept 24", "moved out 3"], ["Moved out of the notes on Nov 7. Undo puts them back. Choices that wake with it: 2.", "Moved out of the notes on Nov 5. Undo puts them back."]],
    ["ko", ["기억 중 24", "쉬는 중 4", "돌아옴 1"], ["기억 중 24", "옮겨진 줄 3"], ["11월 7일에 메모에서 옮겨졌어요. 되돌리기를 누르면 돌아와요. 함께 다시 읽는 선택: 2개.", "11월 5일에 메모에서 옮겨졌어요. 되돌리기를 누르면 돌아와요."]],
  ] as const)("lists the lines an older version moved out apart from the choices, each night with its own Undo, in %s", async (locale, counts, alone, heads) => {
    applyLocale(locale);
    const onUndoNight = vi.fn();
    const movedOut = [
      { runId: "n7", at: new Date(2025, 10, 7).getTime(), items: [{ text: "- Likes tea", kind: "note" as const }, { text: null, kind: "note" as const }], choices: 2 },
      { runId: "n5", at: new Date(2025, 10, 5).getTime(), items: [{ text: "- Cat is called Miso", kind: "note" as const }], choices: 0 },
    ];
    await mount({ sleep: { ...sleep, movedOut, onUndoNight } });
    expect(said(".mm-sleep-stats span")).toEqual(counts);
    await act(async () => opener().click());
    expect(said(".mm-moved > span")).toEqual(heads);
    expect(said(".mm-night section section .mm-list-text").filter((each) => /tea|Miso/.test(each))).toEqual(["Likes tea", "Cat is called Miso"]);
    await act(async () => host.querySelectorAll<HTMLButtonElement>(".mm-moved .mm-undo")[1]!.click());
    expect(onUndoNight).toHaveBeenCalledExactlyOnceWith("n5");
    await act(async () => root.render(createElement(MemoryMap, { bot, text, topics, active: true, sleep: { ...sleep, movedOut, resting: [], rest: { ...rest, back: 0 } } })));
    expect(said(".mm-sleep-stats span")).toEqual(alone);
  });

  it("opens the night's list over the map as the other lists open, and Undo closes it", async () => {
    wide();
    await mount({ sleep });
    expect(opener().getAttribute("aria-expanded")).toBe("false");
    await act(async () => opener().click());
    expect(opener().getAttribute("aria-expanded")).toBe("true");
    expect(said('.mm-grid > .mm-sheet[data-kind="resting"] .mm-sheet-head')).toEqual(["RestingYour bot skips these in new chats to stay sharp. Nothing is deleted, and search still finds them.4choices"]);
    expect([...host.querySelectorAll(".mm-sheet .mm-list li")].map((row) => [...row.children].map((each) => each.textContent))).toEqual([
      ["Open the blog draft? Yes, open it", "go-ahead"], ["Sign color: Cream", "choice"], ["Card corners: Round", "choice"], ["a note that may hold a login or code", "choice"], ["Sidebar width: 240 px", "choice · back"],
    ]);
    await act(async () => root.render(createElement(MemoryMap, { bot, text, topics, active: true, sleep: { ...sleep, resting: [], undone: true, onUndo: undefined } })));
    expect(host.querySelector(".mm-sheet:not([inert])")).toBeNull();
  });

  it.each([
    ["en", ["kept 24", "back 4"], "Back in use", "Needed again, so new chats load them.", "Close Back in use"],
    ["ko", ["기억 중 24", "돌아옴 4"], "다시 사용 중", "다시 필요해서 새 대화에서 불러와요.", "다시 사용 중 닫기"],
  ] as const)("says the choices are in use again when a night only brought some back and nothing rests, in %s", async (locale, line, name, words, close) => {
    wide();
    applyLocale(locale);
    await mount({ sleep: { ...sleep, resting: [], rest: { ...rest, goAheads: 0, choices: 0, back: 4, items: rest.items.map((item) => ({ ...item, back: true })) } } });
    expect(said(".mm-sleep-stats span")).toEqual(line);
    await act(async () => opener().click());
    expect(said(".mm-sheet-head")).toEqual([name + words]);
    expect([".mm-sheet", ".mm-close"].map((each) => host.querySelector(each)!.getAttribute("aria-label"))).toEqual([name, close]);
  });

  it("leaves the grey word out for a night from before it was kept", async () => {
    await mount({ sleep: { ...sleep, resting: [{ text: "Sign color: Cream" }], rest: { ...rest, items: [{ text: "- Likes tea", back: true }] } } });
    await act(async () => opener().click());
    expect(said(".mm-date")).toEqual(expect.arrayContaining(["", "back"]));
    expect(said(".mm-night .mm-list li")).toEqual(["Sign color: Cream", "Likes teaback"]);
  });

  it("opens the list once for a tap in the chat, also when the night arrives late or the tab was left", async () => {
    wide();
    const target = { target: { cleanup: true as const }, nonce: 1 };
    await mount({ target });
    expect(host.querySelector(".mm-sheet")).toBeNull();
    const show = (props: Partial<Parameters<typeof MemoryMap>[0]>) => act(async () => root.render(createElement(MemoryMap, { bot, text, topics, active: true, sleep, ...props })));
    await show({ target });
    expect(opener().getAttribute("aria-expanded")).toBe("true");
    await act(async () => root.unmount());
    host.remove();
    await mount({ target, sleep });
    expect(opener().getAttribute("aria-expanded")).toBe("false");
    await show({ target: { ...target, nonce: 2 } });
    expect(opener().getAttribute("aria-expanded")).toBe("true");
  });
});

describe("smooth glow", () => {
  const aura = "radial-gradient(closest-side at 50% 22%, rgba(221, 214, 254, 0.11), rgba(96, 165, 250, 0.05) 34%, rgba(221, 214, 254, 0.03) 60%, rgba(0, 0, 0, 0) 85%)";

  it("reads a computed gradient's stops", () => {
    expect(stops(aura).map((each) => each.at)).toEqual([0, 0.34, 0.6, 0.85]);
    expect(stops(aura)[0].c).toEqual([221 / 255, 214 / 255, 254 / 255, 0.11]);
    expect(stops("radial-gradient(rgb(0, 0, 0), rgb(9, 9, 9), rgb(0, 0, 0))").map((each) => each.at)).toEqual([0, 0.5, 1]);
  });

  it("keeps the fade in float, premultiplied, where 8 bits would step", () => {
    const lut = ramp(stops(aura));
    expect(lut[3]).toBeCloseTo(0.11);
    expect(lut[0]).toBeCloseTo((221 / 255) * 0.11);
    const alpha = Array.from({ length: 128 }, (_, i) => lut[i * 4 + 3]);
    expect(new Set(alpha.slice(0, 108).map((each) => Math.round(each * 255))).size).toBeLessThan(30);
    expect(new Set(alpha.slice(0, 108)).size).toBeGreaterThan(100);
    expect(alpha[127]).toBe(0);
  });

  it("fades a blurred disc from nearly full at its centre to nothing at its reach", () => {
    const { lut, reach } = disc(30, 11, [1, 1, 1, 1]);
    const cover = Array.from({ length: 128 }, (_, i) => lut[i * 4 + 3]);
    expect(reach).toBe(63);
    expect(cover[0]).toBeCloseTo(1 - Math.exp(-(30 * 30) / (2 * 11 * 11)), 2);
    expect(cover.every((each, i) => i === 0 || each <= cover[i - 1])).toBe(true);
    expect(cover[127]).toBeLessThan(0.005);
  });

  it("paints no layer without WebGL2", () => {
    vi.stubGlobal("OffscreenCanvas", class { getContext() { return null; } });
    const shadow = "rgba(129, 140, 248, 0.28) 0px 0px 22px 0px";
    expect(render({ dpr: 1, size: [980, 808], back: [0, 0, 0], aura: [aura, 0, 0, 980, 760], lift: 0.7, ray: null, halo: [aura, 18], badge: [460, 60, 60], shadow, veil: [aura, 1], swell: shadow, orbits: [44, 48], live: null })).toEqual({ layers: null });
  });

  it("rebuilds a context that lost its alpha, and paints no layer when a fresh one has none either", async () => {
    const source = { dpr: 1, size: [40, 40], back: [0, 0, 0], aura: [aura, 0, 0, 40, 30], lift: 0.7, ray: null, halo: [aura, 18], badge: [10, 5, 20], shadow: "", veil: [aura, 1], swell: "", orbits: [], live: null } as Parameters<typeof render>[0];
    const fake = (alpha: number) => new Proxy({ isContextLost: () => false, getProgramParameter: () => true, getExtension: () => null, readPixels: (...args: unknown[]) => { (args[6] as Uint8Array).fill(alpha); } } as Record<string, unknown>, { get: (gl, key) => key in gl ? gl[key as string] : () => ({}) });
    const paint = async (...alphas: number[]) => {
      vi.resetModules();
      const made: unknown[] = [];
      vi.stubGlobal("OffscreenCanvas", class { width = 1; height = 1; getContext() { const gl = fake(alphas[made.length] ?? 0); (gl as { canvas: unknown }).canvas = this; made.push(gl); return gl; } });
      const { render: fresh } = await import("./MemoryMapGlowPaint");
      return { layers: fresh(source).layers, made: made.length };
    };
    expect(await paint(255, 0)).toMatchObject({ made: 2, layers: expect.any(Array) });
    expect(await paint(255, 255)).toEqual({ made: 2, layers: null });
  });

  it("answers with no layers when the painter throws", async () => {
    const sent = vi.fn(), page = self, warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("self", { postMessage: sent, close() {} });
    await import("./MemoryMapGlow.worker");
    await (self as unknown as { onmessage(message: { data: unknown }): Promise<void> }).onmessage({ data: {} });
    expect(sent).toHaveBeenCalledWith({ layers: null }, []);
    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore(); vi.stubGlobal("self", page);
  });

  it("holds the painted glow still for reduced motion", () => {
    const still = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    expect(css.slice(still)).toMatch(/\.mm-smooth-breath \{ animation: none; \}/);
    expect(still).toBeGreaterThan(css.lastIndexOf("animation: mm-smooth-breath"));
  });

  // a browser that reports a map `wide` device pixels across and answers the painter with `reply`
  function browser(reply: unknown, wide: number) {
    const seen: (() => void)[] = [];
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(wide);
    vi.stubGlobal("ResizeObserver", class { constructor(private report: (entries: unknown[]) => void) {} observe(target: Element) { seen.push(() => this.report([{ target, devicePixelContentBoxSize: [{ inlineSize: wide, blockSize: 808 }] }])); } disconnect() {} });
    vi.stubGlobal("Worker", class { onmessage?: (reply: { data: unknown }) => void; postMessage() { queueMicrotask(() => this.onmessage?.({ data: reply })); } });
    vi.stubGlobal("getComputedStyle", () => ({ backgroundImage: aura, maskImage: aura, backgroundColor: "rgb(13, 14, 22)", boxShadow: "rgba(129, 140, 248, 0.28) 0px 0px 22px 0px", display: "none", top: "-18px", opacity: "1", getPropertyValue: () => "0.7" }));
    const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: wide, height: 808 } as DOMRect);
    return { box, report: () => act(async () => { seen.splice(0).forEach((each) => each()); await new Promise((done) => setTimeout(done)); }) };
  }

  it("paints a second map its own canvases", async () => {
    const { box, report } = browser({ layers: Array.from({ length: 7 }, () => ({ width: 4, height: 4 })) }, 900);
    const draws = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ transferFromImageBitmap() {} } as never);
    await mount();
    await report();
    const first = host, held = root, mine = [...first.querySelectorAll(".mm-smooth canvas")];
    await mount();
    await report();
    expect(mine).toHaveLength(4);
    expect([...first.querySelectorAll(".mm-smooth canvas")]).toEqual(mine);
    expect(host.querySelectorAll(".mm-smooth canvas")).toHaveLength(4);
    await act(async () => held.unmount()); first.remove();
    draws.mockRestore(); box.mockRestore();
  });

  it("keeps the CSS glow where the browser cannot paint", async () => {
    const { box, report } = browser({ layers: null }, 980);
    await mount();
    const map = host.querySelector(".mm")!;
    expect(map.hasAttribute("data-smooth")).toBe(true);
    expect(map.querySelector(".mm-smooth")).not.toBeNull();
    await report();
    expect(map.hasAttribute("data-smooth")).toBe(false);
    expect(map.querySelector(".mm-smooth, canvas")).toBeNull();
    expect(map.querySelector(".mm-glow")).not.toBeNull();
    expect(rule(".mm-glow") + rule(".mm-ray") + rule(".mm-brain::after") + rule(".mm::after")).not.toContain("visibility");
    box.mockRestore();
  });

  // a map's bare markup, for smoothGlow on its own
  function bare() {
    const mm = document.createElement("div");
    mm.innerHTML = '<div class="mm-smooth"></div><div class="mm-glow"></div><div class="mm-ray"></div><div class="mm-brain"></div><span class="mm-orbit"></span><span class="mm-orbit"></span><div><div class="mm-smooth-live"></div><section class="mm-live"></section></div>';
    return document.body.appendChild(mm);
  }
  const layers = (count: number, width = 4) => Array.from({ length: count }, () => ({ width, height: 4, close: vi.fn() }));
  const repaint = () => act(() => new Promise((done) => setTimeout(done, 200)));

  it("hands the CSS glow back and frees the painter when a worker cannot start", async () => {
    const { box, report } = browser({ layers: layers(6) }, 940), Painter = Worker, fail = vi.fn();
    const draws = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ transferFromImageBitmap() {} } as never);
    vi.stubGlobal("Worker", class { constructor() { throw new DOMException("blocked", "SecurityError"); } });
    const blocked = bare(), stop = smoothGlow(blocked, fail);
    await report();
    expect(fail).toHaveBeenCalledTimes(1);
    vi.stubGlobal("Worker", Painter);
    const next = bare(), again = smoothGlow(next, vi.fn());
    await report();
    expect(next.querySelectorAll(".mm-smooth canvas")).toHaveLength(4);
    stop(); again(); blocked.remove(); next.remove();
    draws.mockRestore(); box.mockRestore();
  });

  it("closes a late paint instead of drawing into canvases handed to the next map", async () => {
    const { box, report } = browser(null, 960), late = layers(7, 9), queue = [layers(6), late], answers: (() => void)[] = [];
    const draws = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ transferFromImageBitmap() {} } as never);
    vi.stubGlobal("Worker", class { onmessage?: (reply: { data: unknown }) => void; postMessage() { const data = { layers: queue.shift() }; answers.push(() => this.onmessage?.({ data })); } });
    const left = bare(), stop = smoothGlow(left, vi.fn());
    await report();
    await act(async () => answers.shift()!());
    const handed = [...left.querySelectorAll("canvas")];
    await repaint();
    stop();
    const next = bare(), keep = smoothGlow(next, vi.fn());
    await act(async () => answers.shift()!());
    expect(handed).toHaveLength(6);
    expect(handed.every((each) => each.width === 4)).toBe(true);
    expect(late.every((each) => each.close.mock.calls.length === 1)).toBe(true);
    keep(); left.remove(); next.remove();
    draws.mockRestore(); box.mockRestore();
  });

  it("takes its canvases out of the rings and the Live card when a repaint falls back", async () => {
    const { box, report } = browser(null, 1000), queue = [layers(6), layers(7), null], fail = vi.fn(), dpr = devicePixelRatio;
    const draws = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ transferFromImageBitmap() {} } as never);
    vi.stubGlobal("Worker", class { onmessage?: (reply: { data: unknown }) => void; postMessage() { const data = { layers: queue.shift() }; queueMicrotask(() => this.onmessage?.({ data })); } });
    const mm = bare(), stop = smoothGlow(mm, fail);
    await report();
    await repaint();
    expect(mm.querySelectorAll(".mm-orbit canvas, .mm-smooth-live canvas")).toHaveLength(3);
    vi.stubGlobal("devicePixelRatio", dpr + 1);
    document.documentElement.setAttribute("data-skin", "repaint");
    await repaint();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(mm.querySelectorAll(".mm-orbit canvas, .mm-smooth-live canvas")).toHaveLength(0);
    stop(); mm.remove(); document.documentElement.removeAttribute("data-skin"); vi.stubGlobal("devicePixelRatio", dpr);
    draws.mockRestore(); box.mockRestore();
  });
});
