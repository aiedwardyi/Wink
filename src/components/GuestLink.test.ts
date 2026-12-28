// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Group } from "@/state/store";
import { VISITOR_READERS } from "../../shared/visitor-words";
import type { VisitorLinkView, VisitorsHere } from "../../shared/visitors";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => dispatch,
}));

import { HostGuestLink, JoinedGuestLink } from "./GuestLink";

const URL = `https://eddie.example/guest#AbCdEfGhIjKl.${"s".repeat(43)}`;
const kim = { id: `visitor-${"k".repeat(22)}`, name: "Kim", joinedAt: 1, here: true };
const lee = { id: `visitor-${"l".repeat(22)}`, name: "Lee", joinedAt: 2, here: false };
const alone: Group = { id: "g1", threadId: "gt1", name: "Haru winter menu", memberIds: ["nova"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const shared: Group = { ...alone, hosted: { roomId: "r1" } };
const on = (guests: VisitorLinkView["guests"] = []): VisitorLinkView => ({ on: true, url: URL, open: true, madeAt: 1, guests });
const OFF: VisitorLinkView = { on: false, guests: [] };

type Answer = Response | Promise<Response>;
let answers: Record<string, () => Answer>;
let asked: string[];
let bodies: unknown[];
let root: Root;
let host: HTMLDivElement;
let copied: string[];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const show = (group: Group, visitors?: VisitorsHere, compact = false) =>
  act(async () => root.render(createElement(I18nProvider, null, createElement(HostGuestLink, { group: { ...group, visitors }, compact }))));
const tap = (button: Element | null | undefined) => act(async () => void (button as HTMLButtonElement).click());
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

describe("the guest link in Group details", () => {
  it("makes, copies and ends a link through the member's PC while removal stays with the host", async () => {
    const room = { roomId: "r2", me: { id: "me", name: "Mina" }, status: "joined" as const, link: "live" as const, state: { roomName: "Menu", host: "Host", people: [{ id: "me", name: "Mina", guestLinks: true as const }] } };
    answers["POST /api/joined/rooms/r2/guest-link"] = () => json(on([kim]));
    answers["DELETE /api/joined/rooms/r2/guest-link"] = () => json(OFF);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(JoinedGuestLink, { room }))));
    await tap(button("Create link"));
    await tap(button("Copy"));
    expect(copied).toEqual([URL]);
    expect(button("Remove")).toBeUndefined();
    await tap(button("End link"));
    await tap(button("End link", dialog()));
    expect(asked).toEqual(["GET /api/joined/rooms/r2/guest-link", "POST /api/joined/rooms/r2/guest-link", "DELETE /api/joined/rooms/r2/guest-link"]);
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
    expect(host.textContent).toContain("No guests yet.");
  });

  it("says what guests see before it is made, and asks only for the name of the link", async () => {
    await show(alone);
    expect(host.textContent).toContain("Anyone with the link can read along in their browser, nothing to install.");
    expect(host.textContent).toContain("Guests see everything written after you create the link, also what bots write.");
    expect(host.textContent).toContain(VISITOR_READERS.en.team);
    expect(host.textContent).not.toMatch(/from now on/i);
    expect(asked).toEqual(["GET /api/rooms/g1/guest-link"]);
    expect(host.querySelector("[data-guest-link-name]")).toBeNull();
  });

  it("shows the link as it will be, turns what is typed into a name, and makes the link with it", async () => {
    const short = "https://getwink.dev/habeo-kape#k7mq2x9p";
    answers["GET /api/rooms/r1/guest-link"] = () => json({ ...OFF, name: "haru-winter-menu" });
    answers["POST /api/rooms/r1/guest-link"] = () => json({ ...on(), short });
    await show(shared);
    const line = host.querySelector("[data-guest-link-name]")!;
    const field = line.querySelector("input")!;
    expect([line.textContent, field.value]).toEqual(["getwink.dev/#••••••••", "haru-winter-menu"]);
    expect(host.textContent).toContain("Everyone who gets the link reads it.");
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
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(short);
    await tap(button("Copy"));
    expect(copied).toEqual([short]);
  });

  it("shares a group nobody was invited to first, then makes the link, copies it and still says who reads", async () => {
    answers["POST /api/groups/g1/share"] = () => json({ code: "long", group: shared });
    answers["POST /api/rooms/r1/guest-link"] = () => json(on());
    dispatch.mockImplementation((action: { type: string; group: Group }) => void root.render(createElement(I18nProvider, null, createElement(HostGuestLink, { group: action.group }))));
    await show(alone);
    await tap(button("Create link"));
    expect(asked.filter((each) => !each.startsWith("GET"))).toEqual(["POST /api/groups/g1/share", "POST /api/rooms/r1/guest-link"]);
    expect(dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: shared });
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(URL);
    expect(host.textContent).toContain("No guests yet.");
    expect(host.textContent).toContain(VISITOR_READERS.en.team);
    await tap(button("Copy"));
    expect(copied).toEqual([URL]);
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
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(URL);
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
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(URL);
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
    expect(host.querySelector("[data-room-code-text]")!.textContent).toBe(URL);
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
});

describe("the guest link in Members", () => {
  it("is one row that opens, and stands open while a link is on", async () => {
    await show(alone, undefined, true);
    const row = host.querySelector("[data-guest-link-row]")!;
    expect(row.textContent).toBe("Guest linkAnyone with the link can read along in their browser, nothing to install.");
    expect(host.querySelector("[data-guest-link]")).toBeNull();
    await tap(row);
    expect(button("Create link", host)).toBeTruthy();
    await act(async () => root.render(null));
    answers["GET /api/rooms/r1/guest-link"] = () => json(on([kim]));
    await show(shared, { since: 5, here: 1 }, true);
    expect(host.querySelectorAll("[data-guest]")).toHaveLength(1);
  });
});
