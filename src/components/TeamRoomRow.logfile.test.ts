// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import type { RoomLine } from "@/lib/team-rooms";
import { TeamRoomTranscript } from "./TeamRoomRow";
import { readFileSync } from "node:fs";
import { stampSkin } from "@/lib/skins";

const styles = readFileSync("src/skins/tool-skins.css", "utf8");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/room-translate", async original => ({
  ...await original<typeof import("@/lib/room-translate")>(), useTranslationAvailable: () => false,
}));

it.each(["/api/rooms/r1", "/api/joined/rooms/r1"])("shows a clock and reserves the strip below a link in Logfile at %s", async base => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  stampSkin("logfile");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const lines: RoomLine[] = [{ id: "one", at: 1, author: { kind: "host", id: "g", name: "Fern" }, text: "https://leaf.example/green/garden", files: [] }];
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      lines, mine: () => false, base, label: "Garden", onReply: () => {},
    }))));
    const row = host.querySelector("[data-orbit-message]")!;
    const clock = row.querySelector("button.tabular-nums")!;
    const actions = row.querySelector("[data-message-hover-actions]")!;
    expect(row.querySelector("a")?.textContent).toBe(lines[0]!.text);
    expect(clock.textContent).not.toBe("");
    expect(actions.classList.contains("bottom-0")).toBe(true);
    // The test DOM does not implement @scope. Match the Logfile rules against the mounted row.
    const scope = styles.split('@scope ([data-skin="logfile"])')[1]!.split("@scope")[0]!.replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = Array.from(scope.matchAll(/([^{}]+)\{([^{}]*)\}/g));
    const applies = (element: Element, declaration: RegExp) => rules.some(([, selector, body]) =>
      !selector!.trim().startsWith("@") && declaration.test(body!) && element.matches(selector!.trim()));
    expect.soft(!!row.closest("[data-log-time]"), "gutter time").toBe(true);
    expect.soft(!!clock.closest("[data-log-time]") || !applies(clock, /display:\s*none/), "timestamp").toBe(true);
    expect(!row.closest("[data-room-transcript]") && applies(actions, /top:\s*0;/), "controls over the first line").toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete document.documentElement.dataset.skin;
    vi.unstubAllGlobals();
  }
});
