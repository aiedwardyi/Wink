import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { joinedLines, type JoinedEntry } from "@/lib/team-rooms";
import { StoreProvider } from "@/state/store";
import { TeamRoomTranscript } from "./TeamRoomRow";

const seats = [{ botId: "b1", name: "Atlas", engine: "codex" }, { botId: "b2", name: "Juno", engine: "codex" }];
const answer = (seq: number, botId: string, name: string, choice: string): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, author: { kind: "bot", id: botId, name }, text: `**${choice}**\n\nBecause ${name} says so.` });
const vote = (id: string, botId: string, choice: string) => ({ id, botId, vote: { pick: choice.toLowerCase(), decision: choice, reason: `${choice} is fine.` } });
const question: JoinedEntry = { seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Mina" }, text: "@everyone train or bus?" };
const entries = [question, answer(2, "b1", "Atlas", "Train"), answer(3, "b2", "Juno", "Train")];
const card = { id: "e1", council: { seats }, answers: [vote("e2", "b1", "Train"), vote("e3", "b2", "Train")] };

let root: Root;
let host: HTMLElement;
const jumpRef: { current: ((id: string | null) => void) | null } = { current: null };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (rows: JoinedEntry[], councils?: { id: string; seats: Record<string, "asked"> }[]) => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(TeamRoomTranscript, {
  onReply: () => {}, lines: joinedLines(rows), councils, mine: () => false, base: "/api/joined/rooms/r1", label: "Team", jumpRef,
})))));
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-team-room-line]")].map((el) => el.dataset.mid);
const seat = (name: string) => host.querySelector<HTMLButtonElement>(`[data-seat][aria-label*="${name}"]`)!;

it("shows a teammate the same card, with the answers inside it", async () => {
  await show([{ ...question, card: { ...card, answers: [card.answers[0]!] } }, entries[1]!], [{ id: "e1", seats: { b2: "asked" } }]);
  expect(rows()).toEqual(["e1"]);
  expect([seat("Atlas").dataset.seat, seat("Juno").dataset.seat]).toEqual(["in", "asked"]);
  await show([{ ...question, card }, ...entries.slice(1)]);
  expect(host.querySelector("h2")?.textContent).toBe("Train");
  expect(host.querySelector("[data-council-percent]")?.textContent).toBe("100%");
  await act(async () => seat("Juno").click());
  expect(rows()).toEqual(["e1", "e3"]);
  expect(host.textContent).toContain("Because Juno says so.");
});

it("opens the seat of an answer a jump points at", async () => {
  await show([{ ...question, card }, ...entries.slice(1)]);
  await act(async () => jumpRef.current!("e2"));
  expect(seat("Atlas").getAttribute("aria-expanded")).toBe("true");
  expect(rows()).toEqual(["e1", "e2"]);
});

it("shows the answers as plain lines from a host that sends no card", async () => {
  await show(entries);
  expect(rows()).toEqual(["e1", "e2", "e3"]);
  expect(host.querySelector("[data-council]")).toBeNull();
});
