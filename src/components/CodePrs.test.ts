// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { MapPrRow, MapPrs } from "../../shared/map-flow";
import type { MapWorker } from "../../shared/map-pane";
import { applyLocale } from "@/lib/i18n";
import { auditPrompt } from "../../shared/github-prompt";
import { closeShow, closeTab, paneTabs, showMap } from "@/lib/show-pane";
import { CodePane } from "./CodePane";
import { HOLD_MS } from "./MessageMenu";
import { ShowPane } from "./ShowPane";

const { dispatch, closePane } = vi.hoisted(() => ({ dispatch: vi.fn(), closePane: vi.fn() }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- the list only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => dispatch }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- only the closing is watched.
vi.mock("@/lib/verify-watch", async (original) => ({ ...(await original<object>()), closePane }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const NOW = Date.parse("2026-12-20T10:00:00Z");
const MIN = 60_000;
const url = "https://github.com/harbor-shop/harbor-shop";
const row = (number: number, over: Partial<MapPrRow> = {}): MapPrRow => ({ number, title: `Change ${number}`, by: "dana-cole", last: NOW - 5 * MIN, checks: { ok: 23, total: 23, state: "pass" }, ...over });
const list = (rows: MapPrRow[], over: Partial<MapPrs> = {}): MapPrs => ({ repo: "harbor-shop", url, total: rows.length, rows, branches: 14, commit: { title: "Keep the cart", at: NOW - 120 * MIN }, ...over });
const helper: MapWorker = { id: "a", nick: "ALPHA", git: true, editedAt: 2, path: "a.ts", files: [] };

/** What Audit sends: it waits like a typed message while the link is down. */
const auditSend = (threadId: string, pr: { number: number; title: string; url: string; red?: string }) => {
  const text = auditPrompt("Audit this pull request", pr);
  return { type: "send", botId: "bot", threadId, text, keep: { draftId: `bot:bot:${threadId}`, text, pasted: [[0, text.length]] } };
};

let root: Root;
let host: HTMLDivElement;
interface Stream { close(): void; onmessage?: (event: MessageEvent<string>) => void; onerror?: () => void }
let stream: Stream;
let last: MapPrs | null;
let fresh: () => MapPrs | null;
let hidden = false;
const asked = () => vi.mocked(fetch).mock.calls.map(([path]) => String(path)).filter(path => path.includes("/prs?"));
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const render = (active = true) => act(async () => root.render(createElement(CodePane, { botId: "bot", botName: "Skye", threadId: "t1", active })));
const snapshot = async (workers: MapWorker[]) => { await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers }) })); }); await settle(); };
const show = async (workers: MapWorker[] = []) => { await render(); await snapshot(workers); };
const tabs = () => [...host.querySelectorAll<HTMLElement>('[role="radio"]')];
const rows = () => [...host.querySelectorAll<HTMLElement>(".pr-row")];
const see = (state: boolean) => act(async () => { hidden = state; document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0); });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  last = null;
  fresh = () => list([row(1)]);
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  vi.stubGlobal("EventSource", vi.fn(function () { stream = { close() {} }; return stream; }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(String(path).includes("/prs?") ? String(path).includes("cached=1") ? last : fresh() : null)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  applyLocale("en");
  dispatch.mockClear();
  closePane.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens on the list when no helper works and stays there when one starts", async () => {
  await show();
  expect(tabs().map(tab => [tab.textContent, tab.getAttribute("aria-checked")])).toEqual([["Changes", "false"], ["Pull requests 1", "true"]]);
  expect(rows()).toHaveLength(1);
  await snapshot([helper]);
  expect(rows()).toHaveLength(1);
});

it("opens on the changes when a helper works or nothing is open, one press away from the list", async () => {
  await show([helper]);
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect(tabs()[1]?.textContent).toBe("Pull requests 1");
  fresh = () => list([]);
  await act(async () => { tabs()[1]!.click(); });
  await settle();
  expect(host.querySelector(".code-pick")?.closest("[data-kept]")).not.toBeNull();
  expect(host.querySelector(".code-empty")?.textContent).toBe("No open pull requests");
});

it("keeps the search and the place in the changes over a visit to the list", async () => {
  await show([{ ...helper, files: [{ path: "a.ts", added: 1, removed: 0 }] }]);
  await act(async () => { host.querySelector<HTMLElement>(".code-toggle")!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLElement>('.code-switch [role="radio"]')].at(-1)!.click(); });
  const search = host.querySelector<HTMLInputElement>(".code-filter input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "note"); search.dispatchEvent(new Event("input", { bubbles: true })); });
  const diffs = host.querySelector(".code-stream")!;
  diffs.scrollTop = 1200;
  await act(async () => { host.querySelectorAll<HTMLElement>('.pr-switch-row [role="radio"]')[1]!.click(); });
  expect(rows()).toHaveLength(1);
  expect(diffs.closest("[data-kept]")).not.toBeNull();
  await act(async () => { host.querySelectorAll<HTMLElement>('.pr-switch-row [role="radio"]')[0]!.click(); });
  expect(host.querySelector(".code-filter input")).toBe(search);
  expect(search.value).toBe("note");
  expect(host.querySelector(".code-stream")).toBe(diffs);
  expect(diffs.scrollTop).toBe(1200);
  expect(diffs.closest("[data-kept]")).toBeNull();
});

it("asks GitHub nothing when the window was hidden during the saved list, and asks once it is back", async () => {
  let saved: (response: Response) => void = () => {};
  vi.mocked(fetch).mockImplementation(async path => String(path).includes("cached=1") ? new Promise<Response>(done => { saved = done; }) : Response.json(String(path).includes("/prs?") ? list([row(8), row(7)]) : null));
  await show();
  await see(true);
  await act(async () => { saved(Response.json(list([row(7)]))); });
  await settle();
  expect(rows()).toHaveLength(1);
  expect(asked()).toHaveLength(1);
  await see(false);
  expect(rows()).toHaveLength(2);
  expect(asked()).toHaveLength(2);
});

it("is today's tab without a GitHub project, and the switch goes when the sign-in does", async () => {
  fresh = () => null;
  await show();
  expect(tabs()).toHaveLength(0);
  expect(host.textContent).toContain("No helpers yet");
  fresh = () => list([row(1)]);
  await wait(300_000);
  expect(rows()).toHaveLength(1);
  fresh = () => null;
  await wait(60_000);
  expect(tabs()).toHaveLength(0);
  expect(host.textContent).toContain("No helpers yet");
});

it("shows the last list at once while GitHub is asked", async () => {
  last = list([row(7)]);
  let answer: (response: Response) => void = () => {};
  vi.mocked(fetch).mockImplementation(async path => String(path).includes("cached=1") ? Response.json(last) : String(path).includes("/prs?") ? new Promise<Response>(done => { answer = done; }) : Response.json(null));
  await show();
  expect(rows().map(item => item.querySelector(".pr-title")?.textContent)).toEqual(["Change 7"]);
  await act(async () => { answer(Response.json(list([row(8), row(7)]))); });
  await settle();
  expect(rows()).toHaveLength(2);
});

it("asks every 60 s, every 30 s while checks run, and every 5 min for the number alone", async () => {
  await show();
  const count = () => asked().length;
  let before = count();
  await wait(59_000);
  expect(count()).toBe(before);
  fresh = () => list([row(1, { checks: { ok: 1, total: 23, state: "run" }, run: { left: 4, part: 0.5 } })]);
  await wait(1_000);
  expect(count()).toBe(++before);
  await wait(30_000);
  expect(count()).toBe(++before);
  await act(async () => { tabs()[0]!.click(); });
  await settle();
  before = count();
  await wait(299_000);
  expect(count()).toBe(before);
  await wait(1_000);
  expect(count()).toBe(before + 1);
});

it("asks nothing while the tab is closed or Wink is hidden, and at once when you come back", async () => {
  await render(false);
  await wait(600_000);
  expect(asked()).toHaveLength(0);
  await show();
  const before = asked().length;
  await see(true);
  await wait(3_600_000);
  expect(asked()).toHaveLength(before);
  await see(false);
  expect(asked()).toHaveLength(before + 1);
  await render(false);
  await wait(3_600_000);
  expect(asked()).toHaveLength(before + 1);
});

it("opens only addresses built from the project and the number, and shows a title as plain text", async () => {
  const title = "[free](https://evil.example) <b>**now**</b> " + "가나다 ".repeat(40);
  fresh = () => list([row(12, { title, by: "dependabot", other: true, run: { left: 4, part: 0.5 }, checks: { ok: 1, total: 2, state: "run" } })], { total: 64 });
  await show();
  expect(host.querySelector(".pr-title")?.textContent).toBe(title);
  expect(host.querySelector(".pr-title")?.children).toHaveLength(0);
  expect(host.querySelector(".pr-name small")?.textContent).toBe("dependabot");
  const links = [...host.querySelectorAll("a")];
  expect(links.map(link => link.getAttribute("href"))).toEqual([`${url}/branches`, `${url}/commits`, `${url}/pull/12`, `${url}/pull/12`, `${url}/pull/12/checks`, `${url}/pulls`]);
  expect(links.every(link => link.target === "_blank" && link.rel === "noopener noreferrer")).toBe(true);
  expect(links.at(-1)?.textContent).toBe("All 64 on GitHub");
});

it("tells one time in a row", async () => {
  const run = { ok: 11, total: 23, state: "run" as const };
  fresh = () => list([
    row(1), row(2, { last: NOW - 60 * MIN }), row(3, { last: NOW - 40 * 1440 * MIN, checks: undefined, draft: true }),
    row(4, { checks: run, run: { left: 4, part: 0.5 } }), row(5, { checks: { ...run, state: "fail" }, run: { since: 5 } }), row(6, { checks: run, run: { late: true } }),
    row(7, { checks: run, run: { left: 120, part: 0.1 } }), row(8, { checks: run, run: { since: 121 } }), row(9, { checks: run }),
  ]);
  await show();
  expect(rows().map(item => [item.querySelector(".pr-ring")?.textContent, item.querySelector(".pr-time")?.textContent, item.querySelector(".pr-checks")?.textContent])).toEqual([
    [undefined, "5 min ago", "23/23"], [undefined, "1 hour ago", "23/23"], [undefined, "40 days ago", undefined],
    ["4m", undefined, "11/23"], ["", "running for 5 min", "11/23"], ["", "longer than usual", "11/23"],
    ["", "about 120 min left", "11/23"], ["", "running for 2 h", "11/23"], [undefined, "5 min ago", "11/23"],
  ]);
  expect(rows()[2]?.querySelector(".lucide-git-pull-request-draft")).not.toBeNull();
  expect(host.querySelector("a.pr-ring")?.getAttribute("aria-label")).toBe("about 4 min left");
});

it("keeps the old list with its age when GitHub is out of reach, and Retry asks again", async () => {
  fresh = () => list([row(1)], { failed: NOW - 12 * MIN });
  await show();
  expect(host.querySelector(".pr-old")?.textContent).toBe("Can't reach GitHub. List from 12 min ago. Retry");
  fresh = () => list([row(1), row(2)]);
  await act(async () => { host.querySelector<HTMLElement>(".pr-old button")!.click(); });
  await settle();
  expect(host.querySelector(".pr-old")).toBeNull();
  expect(rows()).toHaveLength(2);
});

it("speaks Korean", async () => {
  applyLocale("ko");
  fresh = () => list([row(1), row(2, { checks: { ok: 1, total: 2, state: "run" }, run: { left: 4, part: 0.5 } })], { total: 64, branches: 1 });
  await show();
  expect(tabs().map(tab => tab.textContent)).toEqual(["변경 내용", "풀 리퀘스트 64"]);
  expect([...host.querySelectorAll(".pr-facts a")].map(link => link.textContent)).toEqual(["브랜치 1개", "마지막 커밋 2시간 전"]);
  expect(host.querySelector(".pr-time")?.textContent).toBe("5분 전");
  expect(host.querySelector(".pr-ring")?.textContent).toBe("4분");
  expect(host.querySelector(".pr-more")?.textContent).toBe("GitHub에서 64개 모두 보기");
  expect(host.querySelector(".pr-audit")?.textContent).toBe("검토");
});

it("asks the bot of this chat once, however often Audit is pressed", async () => {
  fresh = () => list([row(12, { title: "Fix @Skye", checks: { ok: 21, total: 23, state: "fail" }, red: ["vitest", "build"] }), row(13)]);
  await show();
  const [first, second] = [...host.querySelectorAll<HTMLElement>(".pr-audit")];
  expect([first!.textContent, first!.title, first!.getAttribute("aria-label")]).toEqual(["Audit", "Ask Skye to audit this", "Audit: Fix @Skye"]);
  await act(async () => { first!.click(); });
  await act(async () => { first!.click(); });
  expect(dispatch.mock.calls).toEqual([[auditSend("t1", { number: 12, title: "Fix @Skye", url: `${url}/pull/12`, red: "vitest, build" })]]);
  await act(async () => { second!.click(); });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(closePane).not.toHaveBeenCalled();
});

it("shows Audit after a hold on a phone, and a press on it closes the list", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") || query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  await show();
  const title = host.querySelector(".pr-title")!;
  const touch = (type: string, y = 10) => act(async () => { title.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: type === "touchend" ? [] : [{ clientX: 10, clientY: y }] })); });
  await touch("touchstart");
  await touch("touchmove", 60);
  await wait(HOLD_MS);
  await touch("touchend");
  expect(rows()[0]?.dataset.held).toBeUndefined();
  await touch("touchstart");
  await wait(HOLD_MS);
  const lift = Object.assign(new Event("touchend", { bubbles: true, cancelable: true }), { touches: [] });
  await act(async () => { title.dispatchEvent(lift); });
  expect(lift.defaultPrevented).toBe(true);
  expect(rows()[0]?.dataset.held).toBe("true");
  await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  expect(rows()[0]?.dataset.held).toBeUndefined();
  await touch("touchstart");
  await wait(HOLD_MS);
  await touch("touchend");
  await act(async () => { host.querySelector<HTMLElement>(".pr-audit")!.click(); });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(closePane).toHaveBeenCalledOnce();
});

/** Both tasks have the Code tab open. Each answers with its own list, a held one only when it is let go. */
async function twoTasks(lists: Record<string, MapPrs>) {
  const held = new Map<string, () => void>();
  const hold = new Set<string>();
  let current = "";
  vi.mocked(fetch).mockImplementation(async path => {
    const { pathname, searchParams } = new URL(String(path), "http://localhost");
    if (!pathname.endsWith("/prs")) return Response.json(null);
    const task = searchParams.get("thread") ?? current;
    if (hold.has(task)) await new Promise<void>(done => { held.set(task, done); });
    return Response.json(searchParams.get("cached") === "1" ? null : lists[task]);
  });
  onTestFinished(() => { closeShow(); for (const task of ["t1", "t2"]) for (const tab of paneTabs(task)) closeTab(task, typeof tab === "string" ? tab : tab.path, null); });
  await act(async () => { showMap("t2"); showMap("t1"); });
  const open = (task: string, folder: string) => act(async () => { current = task; root.render(createElement(ShowPane, { map: true, source: { threadId: task, messages: [] }, botId: "bot", botName: "Skye", folder, hidden: false })); });
  return { open, hold, release: async (task: string) => { await act(async () => { held.get(task)?.(); }); hold.delete(task); await settle(); await act(async () => { held.get(task)?.(); }); await settle(); } };
}
const audits = () => [...host.querySelectorAll<HTMLElement>(".pr-audit")];
const other = "https://github.com/harbor-shop/sails";

it("never shows or audits the other project's pull request after a switch between two tasks", async () => {
  const { open, hold, release } = await twoTasks({ t1: list([row(31)]), t2: list([row(91)], { repo: "sails", url: other }) });
  await open("t1", "C:/w/harbor");
  await snapshot([]);
  expect(host.querySelector(".pr-repo")?.textContent).toBe("harbor-shop");
  hold.add("t2");
  await open("t2", "C:/w/sails");
  expect(audits()).toHaveLength(0);
  expect(host.textContent).not.toContain("harbor-shop");
  await snapshot([]);
  expect(audits()).toHaveLength(0);
  await release("t2");
  expect(host.querySelector(".pr-repo")?.textContent).toBe("sails");
  await act(async () => { audits()[0]!.click(); });
  expect(dispatch.mock.calls).toEqual([[auditSend("t2", { number: 91, title: "Change 91", url: `${other}/pull/91` })]]);
  await open("t1", "C:/w/harbor");
  expect(host.textContent).not.toContain("sails");
  await snapshot([]);
  expect(host.querySelector(".pr-repo")?.textContent).toBe("harbor-shop");
});

it("keeps the list on screen over a switch between two tasks of one folder, and asks for the task in view", async () => {
  const { open, hold, release } = await twoTasks({ t1: list([row(31)]), t2: list([row(31), row(32)]) });
  await open("t1", "C:/w/harbor");
  await snapshot([]);
  const shown = rows()[0];
  hold.add("t2");
  await open("t2", "C:/w/harbor");
  expect(rows()).toEqual([shown]);
  await snapshot([]);
  expect(rows()).toEqual([shown]);
  await release("t2");
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toBe(shown);
  expect(asked().at(-1)).toBe("/api/bots/bot/map/prs?worker=&thread=t2");
  expect(vi.mocked(EventSource).mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot/map/live?thread=t1", "/api/bots/bot/map/live?thread=t2"]);
});

it("drops a list that a file outside the folder brought when the task changes", async () => {
  const { open, hold, release } = await twoTasks({ t1: list([row(91)], { repo: "sails", url: other, away: true }), t2: list([row(31)]) });
  await open("t1", "C:/w/harbor");
  await snapshot([]);
  expect(host.querySelector(".pr-repo")?.textContent).toBe("sails");
  hold.add("t2");
  await open("t2", "C:/w/harbor");
  expect(audits()).toHaveLength(0);
  await snapshot([]);
  await release("t2");
  expect(host.querySelector(".pr-repo")?.textContent).toBe("harbor-shop");
});

it("shows the last visit's list without acting on it until the server answers, and says how old it is when that fails", async () => {
  const at = () => act(async () => root.render(createElement(CodePane, { botId: "revisit", botName: "Skye", threadId: "t1" })));
  const leave = async () => { await act(async () => root.unmount()); root = createRoot(host); };
  const audit = () => act(async () => host.querySelector<HTMLElement>(".pr-audit")!.click());
  const busy = () => host.querySelector(".code-pane")?.getAttribute("aria-busy");
  await at();
  await snapshot([]);
  await leave();
  await wait(5 * MIN);

  vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));
  await at();
  expect(rows()).toHaveLength(1);
  expect(busy()).toBe("true");
  expect(host.querySelector(".pr-rows")?.hasAttribute("inert")).toBe(true);
  await audit();
  await snapshot([]);
  await audit();
  expect(dispatch).not.toHaveBeenCalled();
  expect(host.querySelector(".pr-old")?.textContent).toContain("Can't reach GitHub. List from 5 min ago.");
  expect(busy()).toBeNull();

  vi.mocked(fetch).mockImplementation(async path => Response.json(String(path).includes("/prs?") ? list([row(2)]) : null));
  await act(async () => host.querySelector<HTMLElement>(".pr-old button")!.click());
  await settle();
  expect(rows().map(each => each.querySelector(".pr-title")?.textContent)).toEqual(["Change 2"]);
  expect(host.querySelector(".pr-rows")?.hasAttribute("inert")).toBe(false);
  await audit();
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("audits no pull request on the PC's saved list, or after coming back, until a fresh list has it", async () => {
  const audit = () => act(async () => host.querySelector<HTMLElement>(".pr-audit")!.click());
  const locked = () => host.querySelector(".pr-rows")?.hasAttribute("inert");
  let answer!: (response: Response) => void;
  const hold = () => vi.mocked(fetch).mockImplementation(path => String(path).includes("/prs?") && !String(path).includes("cached=1") ? new Promise(done => { answer = done; }) : Promise.resolve(Response.json(String(path).includes("/prs?") ? last : null)));
  last = list([row(12)]);
  hold();
  await show();
  expect(rows()).toHaveLength(1);
  expect(locked()).toBe(true);
  await audit();
  await act(async () => answer(Response.json(list([row(12)]))));
  await settle();
  expect(locked()).toBe(false);

  await see(true);
  await see(false);
  expect(locked()).toBe(true);
  await audit();
  await act(async () => answer(Response.json(list([row(12)]))));
  await settle();
  expect(locked()).toBe(false);

  await render(false);
  await render();
  expect(locked()).toBe(true);
  await audit();
  await snapshot([]);
  await audit();
  // a link that drops keeps the list on screen
  await act(async () => { stream.onerror?.(); });
  expect(rows()).toHaveLength(1);
  expect(locked()).toBe(true);
  await snapshot([]);
  await act(async () => answer(Response.json({ error: "gone" }, { status: 503 })));
  await settle();
  expect(host.querySelector(".pr-old")?.textContent).toContain("Can't reach GitHub.");
  await audit();
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens on a helper that started since the last visit, not on the list that was open", async () => {
  const at = () => act(async () => root.render(createElement(CodePane, { botId: "started", botName: "Skye", threadId: "t1" })));
  await at();
  await snapshot([]);
  expect(host.querySelector(".pr-page")).toBeTruthy();
  await act(async () => root.unmount());
  root = createRoot(host);
  await at();
  await snapshot([helper]);
  expect(host.querySelector(".pr-page")).toBeNull();
  expect(host.querySelector(".code-changes")?.hasAttribute("data-kept")).toBe(false);
});
