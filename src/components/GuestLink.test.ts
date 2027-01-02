// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import { build } from "esbuild";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { joinedSelection } from "@/lib/team-rooms";
import type { Group } from "@/state/store";
import type { VisitorLinkView, VisitorsHere } from "../../shared/visitors";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => dispatch,
}));

import { HostGuestLink, JoinedGuestLink } from "./GuestLink";
import { paint, PLAYWRIGHT } from "./paint.test-dom";

const URL = `https://eddie.example/guest#AbCdEfGhIjKl.${"s".repeat(43)}`;
const bare = (url: string) => url.slice("https://".length);
const kim = { id: `visitor-${"k".repeat(22)}`, name: "Kim", joinedAt: 1, here: true };
const lee = { id: `visitor-${"l".repeat(22)}`, name: "Lee", joinedAt: 2, here: false };
const alone: Group = { id: "g1", threadId: "gt1", name: "Haru winter menu", memberIds: ["nova"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const shared: Group = { ...alone, hosted: { roomId: "r1" } };
const on = (guests: VisitorLinkView["guests"] = []): VisitorLinkView => ({ on: true, url: URL, open: true, madeAt: 1, guests });
const OFF: VisitorLinkView = { on: false, guests: [] };
const managed = { roomId: "r2", me: { id: "me", name: "Mina" }, status: "joined" as const, link: "live" as const, state: { roomName: "Menu", host: "Host", people: [{ id: "me", name: "Mina", guestLinks: true as const }] } };

type Answer = Response | Promise<Response>;
let answers: Record<string, () => Answer>;
let asked: string[];
let bodies: unknown[];
let root: Root;
let host: HTMLDivElement;
let copied: string[];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const draw = (group: Group, visitors?: VisitorsHere) =>
  act(async () => root.render(createElement(I18nProvider, null, createElement(HostGuestLink, { group: { ...group, visitors } }))));
const tap = (button: Element | null | undefined) => act(async () => void (button as HTMLButtonElement).click());
const openRow = async () => {
  const row = host.querySelector('[data-guest-link-row][aria-expanded="false"]');
  if (row) await tap(row);
};
const show = async (group: Group, visitors?: VisitorsHere) => {
  await draw(group, visitors);
  await openRow();
};
const button = (words: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((each) => each.textContent === words);
const dialog = () => document.querySelector('[role="alertdialog"], [role="dialog"]')!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answers = {};
  asked = [];
  bodies = [];
  copied = [];
  dispatch.mockReset();
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    asked.push(key);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    const answer = answers[key];
    if (!answer) throw new Error(`nobody answers ${key}`);
    return Promise.resolve(answer());
  });
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => void copied.push(text));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the guest link in Members", () => {
  it("makes, copies and ends a link through the member's PC while removal stays with the host", async () => {
    answers["POST /api/joined/rooms/r2/guest-link"] = () => json(on([kim]));
    answers["PATCH /api/joined/rooms/r2/guest-link"] = () => json(on([kim]));
    answers["DELETE /api/joined/rooms/r2/guest-link"] = () => json(OFF);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(JoinedGuestLink, { room: managed }))));
    await openRow();
    await tap(button("Create link"));
    await tap(button("Copy"));
    expect(copied).toEqual([URL]);
    expect(button("Remove")).toBeUndefined();
    await tap(button("End link"));
    await tap(button("End link", dialog()));
    expect(asked).toEqual(["GET /api/joined/rooms/r2/guest-link", "POST /api/joined/rooms/r2/guest-link", "PATCH /api/joined/rooms/r2/guest-link", "DELETE /api/joined/rooms/r2/guest-link"]);
    expect(host.querySelector("[data-room-code-text]")).toBeNull();
  });

  it("lets the owner remove a guest from another of their PCs, and shows no row while the group's PC is too old", async () => {
    const mine = (guestLinks?: true) => ({ roomId: "r2", me: { id: "pc2", name: "Edward", host: true as const }, status: "joined" as const, link: "live" as const, state: { roomName: "TK", host: "Edward", me: { id: "pc2", host: true as const, guestLinks }, people: [], visitors: { since: 1, here: 1 } } });
    const draw = (guestLinks?: true) => act(async () => root.render(createElement(I18nProvider, null, createElement(JoinedGuestLink, { room: mine(guestLinks) }))));
    await draw();
    expect(host.innerHTML).toBe("");
    answers["GET /api/joined/rooms/r2/guest-link"] = () => json(on([kim]));
    answers[`DELETE /api/joined/rooms/r2/guest-link/${kim.id}`] = () => json({ on: true, open: false, guests: [] });
    await draw(true);
    await tap(button("Remove"));
    await tap(button("Remove", dialog()));
    expect(asked).toEqual(["GET /api/joined/rooms/r2/guest-link", `DELETE /api/joined/rooms/r2/guest-link/${kim.id}`]);
    expect(host.querySelector("[data-guest]")).toBeNull();
  });

  it("says what guests see before it is made, and asks only for the name of the link", async () => {
    await show(alone);
    expect(host.textContent).toBe("Guest linkGuests see all new messages.Create link");
    expect(asked).toEqual(["GET /api/rooms/g1/guest-link"]);
    expect(host.querySelector("[data-guest-link-name]")).toBeNull();
  });

  it("shows the link as it will be, turns what is typed into a name, and makes the link with it", async () => {
    const shortUrl = "https://getwink.dev/habeo-kape-k7mq2x9p";
    answers["GET /api/rooms/r1/guest-link"] = () => json({ ...OFF, name: "haru-winter-menu" });
    answers["POST /api/rooms/r1/guest-link"] = () => json({ ...on(), shortUrl });
    await show(shared);
    const line = host.querySelector("[data-guest-link-name]")!;
    const field = line.querySelector("input")!;
    expect([line.textContent, field.value]).toEqual(["getwink.dev/-••••••••", "haru-winter-menu"]);
    const type = (words: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, words);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const leave = () => act(async () => void field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await type("Privacy");
    await leave();
    expect(field.value).toBe("privacy-group");
    await type("하버 카페");
    await leave();
    expect(field.value).toBe("habeo-kape");
    await tap(button("Create link"));
    expect(bodies).toEqual([{ name: "habeo-kape" }]);
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(bare(shortUrl));
    await tap(button("Copy"));
    expect(copied).toEqual([shortUrl]);
  });

  it("shares a group nobody was invited to first, then makes the link, copies it and still says who reads", async () => {
    answers["POST /api/groups/g1/share"] = () => json({ code: "long", group: shared });
    answers["POST /api/rooms/r1/guest-link"] = () => json(on());
    dispatch.mockImplementation((action: { type: string; group: Group }) => void root.render(createElement(I18nProvider, null, createElement(HostGuestLink, { group: action.group }))));
    await show(alone);
    await tap(button("Create link"));
    expect(asked.filter((each) => !each.startsWith("GET"))).toEqual(["POST /api/groups/g1/share", "POST /api/rooms/r1/guest-link"]);
    expect(dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: shared });
    expect(host.textContent).toBe(`Guest link${bare(URL)}CopyGuests see all new messages.End link`);
    await tap(button("Copy"));
    expect(copied).toEqual([URL]);
  });

  it.each(["Create link", "Copy", "by hand"])("takes the link from the start page once it is used here: %s", async (how) => {
    answers["GET /api/rooms/r1/guest-link"] = () => json(how === "Create link" ? OFF : on());
    answers["POST /api/rooms/r1/guest-link"] = () => json(on());
    answers["PATCH /api/rooms/r1/guest-link"] = () => json(on());
    await show(shared, how === "Create link" ? undefined : { since: 1, here: 0 });
    expect(asked.filter((each) => !each.startsWith("GET"))).toEqual([]);
    if (how === "by hand") await act(async () => void host.querySelector("[data-room-code-text]")!.dispatchEvent(new Event("copy", { bubbles: true })));
    else await tap(button(how));
    expect(asked.filter((each) => !each.startsWith("GET"))).toEqual([`${how === "Create link" ? "POST" : "PATCH"} /api/rooms/r1/guest-link`]);
    expect(bodies.some((each) => "press" in (each as object))).toBe(false);
  });

  it("asks before it lets other devices reach this PC, then makes the link", async () => {
    let reachable = false;
    answers["POST /api/rooms/r1/guest-link"] = () => (reachable ? json(on()) : json({ error: "phone access is off" }, 409));
    answers["PUT /api/phone-relay"] = () => { reachable = true; return json({}); };
    await show(shared);
    await tap(button("Create link"));
    expect(dialog().textContent).toContain("Guests reach this group through this PC.");
    expect(asked).toEqual(["GET /api/rooms/r1/guest-link", "POST /api/rooms/r1/guest-link"]);
    await tap(button("Turn On and Create"));
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(bare(URL));
  });

  it("says that this PC is not reachable when an open link comes without its address", async () => {
    let reachable = false;
    answers["GET /api/rooms/r1/guest-link"] = () => json({ on: true, open: true, madeAt: 1, guests: [lee] });
    answers["POST /api/rooms/r1/guest-link"] = () => (reachable ? json(on([lee])) : json({ error: "phone access is off" }, 409));
    answers["PUT /api/phone-relay"] = () => { reachable = true; return json({}); };
    await show(shared, { since: 5, here: 0 });
    expect(host.textContent).toContain('Turn on "Let my devices use this PC" in Settings first.');
    expect(host.textContent).not.toContain("This link takes nobody new");
    expect(host.querySelectorAll("[data-guest]")).toHaveLength(1);
    await tap(button("Turn On"));
    await tap(button("Turn On and Create"));
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(bare(URL));
  });

  it("shows who is here, and takes a guest out after a yes", async () => {
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim, lee]));
    answers[`DELETE /api/rooms/r1/guest-link/${kim.id}`] = () => json({ on: true, open: false, madeAt: 1, guests: [lee] });
    await show(shared, { since: 5, here: 1 });
    const rows = [...host.querySelectorAll("[data-guest]")];
    expect(rows.map((row) => [row.textContent!.includes("Kim"), Boolean(row.querySelector("[data-online]"))])).toEqual([[true, true], [false, false]]);
    await tap(rows[0]!.querySelector("button"));
    expect(dialog().textContent).toContain("Remove Kim?");
    expect(asked).toEqual(["GET /api/rooms/r1/guest-link"]);
    await tap(button("Remove", dialog()));
    expect([...host.querySelectorAll("[data-guest]")].map((row) => row.textContent)).toEqual(["LLeeRemove"]);
    expect(host.textContent).toContain("This link takes nobody new since you removed a guest.");
    expect(host.querySelector("[data-room-code-text]")).toBeNull();
    answers["POST /api/rooms/r1/guest-link"] = () => json(on([lee]));
    await tap(button("Create new link"));
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(bare(URL));
  });

  it("does not bring a removed guest back with an answer that was asked before", async () => {
    let late: (answer: Response) => void = () => {};
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim, lee]));
    answers[`DELETE /api/rooms/r1/guest-link/${kim.id}`] = () => json({ on: true, open: false, guests: [lee] });
    await show(shared, { since: 5, here: 1 });
    answers["GET /api/rooms/r1/guest-link"] = () => new Promise((resolve) => { late = resolve; });
    await show(shared, { since: 5, here: 2 });
    await tap(host.querySelector("[data-guest] button"));
    await tap(button("Remove", dialog()));
    await act(async () => late(json(on([kim, lee]))));
    expect(host.querySelectorAll("[data-guest]")).toHaveLength(1);
    expect(host.textContent).not.toContain("Kim");
  });

  it("ends the link after a yes and offers a new one", async () => {
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim]));
    answers["DELETE /api/rooms/r1/guest-link"] = () => json(OFF);
    await show(shared, { since: 5, here: 1 });
    await tap(button("End link"));
    expect(dialog().textContent).toContain("End this link?");
    await tap(button("End link", dialog()));
    expect(host.querySelector("[data-guest]")).toBeNull();
    expect(button("Create link", host)).toBeTruthy();
  });

  it("forgets a link that ended in another window", async () => {
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim]));
    await show(shared, { since: 5, here: 1 });
    expect(host.querySelector("[data-guest]")).not.toBeNull();
    await show(shared);
    expect(host.querySelector("[data-guest]")).toBeNull();
    expect(button("Create link", host)).toBeTruthy();
  });

  it("says it when the list did not come, and asks again on a tap", async () => {
    answers["GET /api/rooms/r1/guest-link"] = () => json({ error: "no" }, 500);
    await show(shared, { since: 5, here: 1 });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim]));
    await tap(button("Try again"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelectorAll("[data-guest]")).toHaveLength(1);
  });

  it("is one row that opens, and stands open while a link is on", async () => {
    await draw(alone);
    const row = host.querySelector("[data-guest-link-row]")!;
    expect(row.textContent).toBe("Guest link");
    expect(host.querySelector("[data-guest-link]")).toBeNull();
    await tap(row);
    expect(button("Create link", host)).toBeTruthy();
    await act(async () => root.render(null));
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim]));
    await draw(shared, { since: 5, here: 1 });
    expect(host.querySelectorAll("[data-guest]")).toHaveLength(1);
  });
});

// Where the pane stands after a press needs a real browser.
describe.skipIf(!PLAYWRIGHT)("opening the guest link at the end of the pane", () => {
  type Seen = { painted: { scrolled: number; fold: number }[]; moves: number[] };
  type Route = { fulfill(answer: { json: unknown }): Promise<void> };

  /** `under`: how much of the row is below the pane's edge before the press. The link's name answers once `named` is called. */
  async function pane({ height = 420, under = 0, joined = false, reducedMotion }: { height?: number; under?: number; joined?: boolean; reducedMotion?: "reduce" } = {}) {
    const classes = readFileSync("src/components/GuestLink.tsx", "utf8").match(/[\w:[\]().%/-]+/g)!.join(" ");
    const tab = await paint(`<i hidden class="${classes}"></i><main class="show-people-scroll overflow-y-auto" style="height: ${height}px"></main><style>:root { --motion-moderate: 600ms }</style>`, { viewport: { width: 420, height: 1200 }, reducedMotion });
    let name = () => {};
    const asked = new Promise<void>((done) => (name = done));
    await tab.route("**/api/**", async (route: Route) => {
      await asked;
      await route.fulfill({ json: { ...OFF, name: "group" } });
    });
    await tab.goto("http://wink.test/");
    const link = joined ? `<JoinedGuestLink room={${JSON.stringify(managed)}} />` : `<HostGuestLink group={${JSON.stringify(alone)}} />`;
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
        import { createRoot } from "react-dom/client";
        import { HostGuestLink, JoinedGuestLink } from "./src/components/GuestLink";
        import { openGuestLink } from "./src/lib/show-pane";
        import { StoreProvider } from "./src/state/store";
        document.addEventListener("ask", (event) => openGuestLink(event.detail));
        createRoot(document.querySelector("main")).render(<StoreProvider><div className="verify-watch-bar">Launch Crew</div><div style={{ height: 600 }} />${link}</StoreProvider>);
      ` },
      bundle: true, write: false, jsx: "automatic", logLevel: "error", loader: { ".svg": "text", ".css": "empty", ".webp": "empty", ".png": "empty" },
      define: { "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    await tab.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await tab.locator("[data-guest-link-row]").waitFor();
    const watch = await tab.evaluateHandle(async (below: number) => {
      const view = document.querySelector("main")!, seen: Seen = { painted: [], moves: [] };
      view.scrollTop = view.scrollHeight - view.clientHeight - below;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      view.addEventListener("scroll", () => seen.moves.push(view.scrollTop));
      new MutationObserver((_, tree) => {
        const fold = document.querySelector("[data-fold]");
        if (!fold) return;
        tree.disconnect();
        // Observers run in the order they are made: made after the pane's own, this one reads what the frame paints.
        new ResizeObserver(() => seen.painted.push({ scrolled: view.scrollTop, fold: fold.getBoundingClientRect().height })).observe(fold);
      }).observe(view, { childList: true, subtree: true });
      return { seen, start: view.scrollTop };
    }, under);
    const before: number = await watch.evaluate(({ start }: { start: number }) => start);
    const place = (): Promise<{ scrolled: number; top: number; under: number } & Seen> => watch.evaluate(async ({ seen }: { seen: Seen }) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const at = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const view = document.querySelector("main")!, edge = view.getBoundingClientRect(), row = at("[data-guest-link-row]")!;
      return { scrolled: view.scrollTop, top: Math.round(row.top - at(".verify-watch-bar")!.bottom), under: Math.round((at("[data-guest-create]") ?? row).bottom - edge.bottom), ...seen };
    });
    return {
      tab, place, before,
      // Playwright's own click would first bring a half hidden row into view.
      press: () => tab.locator("[data-guest-link-row]").evaluate((row: HTMLElement) => row.click()),
      ask: () => tab.evaluate((id: string) => document.dispatchEvent(new CustomEvent("ask", { detail: id })), joined ? joinedSelection(managed.roomId) : alone.threadId),
      opened: () => tab.locator('[data-fold="open"] [data-guest-create]').waitFor(),
      named: async () => {
        name();
        await tab.locator("[data-guest-link-name]").waitFor();
      },
    };
  }

  it.each([["own group", false, 0], ["joined group", true, 0], ["half of the row under the edge", false, 20]] as const)("moves as one with the fold and shows all of it, also what loads later: %s", async (_, joined, under) => {
    const { place, press, opened, named, before } = await pane({ joined, under });
    await press();
    await opened();
    const { scrolled, painted, under: hidden } = await place();
    expect(hidden).toBeLessThanOrEqual(0);
    const full = painted.at(-1)!.fold;
    expect(painted.length).toBeGreaterThan(4);
    for (const frame of painted) expect(Math.abs(frame.scrolled - before - (scrolled - before) * frame.fold / full)).toBeLessThan(4);
    await named();
    await expect.poll(async () => (await place()).under).toBeLessThanOrEqual(0);
    expect((await place()).scrolled).toBeGreaterThan(scrolled);
  });

  it.each([["own group", false], ["joined group", true]] as const)("brings it into view when the group's title asks for it, once per press: %s", async (_, joined) => {
    const { tab, place, press, ask, opened } = await pane({ joined, under: 300 });
    await ask();
    await opened();
    await expect.poll(async () => (await place()).under).toBeLessThanOrEqual(0);
    await press();
    await tab.locator("[data-guest-link]").waitFor({ state: "detached" });
    await tab.locator("main").evaluate((view: HTMLElement) => { view.scrollTop = 0; });
    await ask();
    await opened();
    await expect.poll(async () => (await place()).under).toBeLessThanOrEqual(0);
  });

  it("goes there in one step with reduced motion", async () => {
    const { place, press, opened, named, before } = await pane({ reducedMotion: "reduce" });
    await press();
    await opened();
    const { under, scrolled, moves } = await place();
    expect(under).toBeLessThanOrEqual(0);
    expect(scrolled).toBeGreaterThan(before);
    expect(moves).toEqual([scrolled]);
    await named();
    const later = await place();
    expect(later.under).toBeLessThanOrEqual(0);
    expect(later.moves).toEqual([scrolled, later.scrolled]);
  });

  it("keeps the row right under the group's name when the opened part is taller than the pane", async () => {
    const { place, press, opened } = await pane({ height: 170 });
    await press();
    await opened();
    const { top, under } = await place();
    expect(under).toBeGreaterThan(0);
    expect(top).toBe(0);
  });

  it("stays still when all of it fits, and on closing", async () => {
    const roomy = await pane({ height: 1100 });
    await roomy.press();
    await roomy.opened();
    await roomy.named();
    expect((await roomy.place()).moves).toEqual([]);
    const { tab, place, press, opened } = await pane();
    await press();
    await opened();
    const { top } = await place();
    await press();
    await tab.locator("[data-guest-link]").waitFor({ state: "detached" });
    // the content gets shorter, so the row can only come down
    expect((await place()).top).toBeGreaterThanOrEqual(top);
  });

  it("leaves the pane to a hand that scrolls meanwhile", async () => {
    const { tab, place, press, opened, named } = await pane();
    await tab.mouse.move(200, 200);
    await press();
    const { scrolled } = await place();
    await tab.mouse.wheel(0, -120);
    await opened();
    await named();
    await expect.poll(async () => (await place()).scrolled).toBeLessThanOrEqual(scrolled - 100);
  });
});
