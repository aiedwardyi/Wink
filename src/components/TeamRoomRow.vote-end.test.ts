import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { RoomLine } from "@/lib/team-rooms";
import { StoreProvider } from "@/state/store";
import { TeamRoomTranscript } from "./TeamRoomRow";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each(["/api/rooms/fir", "/api/joined/rooms/fir"])("shows the next reply after closing a short vote at the bottom of %s", async base => {
  const callbacks = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private onChange: () => void) {}
    observe() { callbacks.add(this.onChange); }
    unobserve() {}
    disconnect() { callbacks.delete(this.onChange); }
  });
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async () => Response.json({ bots: [], groups: [] }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const owner = { kind: "host" as const, id: "host", name: "Mora" };
  const author = { kind: "bot" as const, id: "b", name: "Pine" };
  const lines: RoomLine[] = [
    { id: "q", at: 1, author: owner, text: "Train or bus?", files: [], card: {
      id: "q", council: { seats: [{ botId: "b", name: "Pine" }] },
      answers: [{ id: "r", botId: "b", vote: { pick: "train", decision: "Train", reason: "Fast" } }],
    } },
    { id: "r", at: 2, author, text: "Train.", files: [] },
  ];
  const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null,
    createElement(TeamRoomTranscript, { lines: lines.slice(), mine: () => false, base, label: "Fir", onReply() {} })))));
  const resize = () => act(async () => { for (const fn of [...callbacks]) fn(); });
  try {
    await render();
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    let top = 500;
    let height = 1000;
    Object.defineProperties(pane, {
      clientHeight: { get: () => 500 }, scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(height - 500, value); } },
    });
    await resize();
    const tap = () => act(async () => host.querySelector<HTMLButtonElement>("button[data-seat]")!.click());
    await tap();
    expect(host.querySelector(".council-answer")).not.toBeNull();
    await resize();
    await tap();
    expect(host.querySelector(".council-answer")).toBeNull();
    expect(top).toBe(500);
    height += 80;
    lines.push({ id: "n", at: 3, author, text: "Tickets are ready", files: [] });
    await render();
    await resize();
    expect(host.textContent).toContain("Tickets are ready");
    expect({ below: height - top - 500, jump: !!host.querySelector("[data-jump-latest]") }).toEqual({ below: 0, jump: false });
  } finally {
    await act(async () => root.unmount());
  }
});
