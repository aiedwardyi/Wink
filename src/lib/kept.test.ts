// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { FoldersPane } from "@/components/FoldersPane";
import { fresh, Kept, stale } from "./kept";
import { SIGNED_OUT } from "./signed-out";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows no kept file names once the session is gone, even while the sign-in page can't be reached", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const file = (name: string) => Response.json({ entries: [{ name, dir: false, size: 1, modified: 1 }], pin: null, bin: 0, more: false });
  let answer = async () => file("lake.md");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/folders/list")) return answer();
    throw new TypeError("Failed to fetch");
  }));
  const streams = new Set<object>();
  vi.stubGlobal("EventSource", class {
    constructor() { streams.add(this); }
    close() { streams.delete(this); }
  });
  const visit = async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(FoldersPane, { botId: "b1", botName: "Lake", active: true, binSlot: null })));
    return () => act(async () => { root.unmount(); host.remove(); });
  };
  const names = () => document.querySelectorAll(".folders-name").length;
  await (await visit())();
  answer = () => new Promise(() => {});
  const leave = await visit();
  expect(names()).toBe(1);
  expect(streams.size).toBe(1);
  await leave();

  let late!: (response: Response) => void;
  answer = () => new Promise((done) => { late = done; });
  const leaveLate = await visit();
  answer = async () => Response.json({ code: SIGNED_OUT }, { status: 401 });
  await (await visit())();
  expect(names(), "the list that was open goes too").toBe(0);
  await act(async () => late(file("late.md")));
  expect(names()).toBe(0);
  await leaveLate();

  answer = () => new Promise(() => {});
  const leaveLast = await visit();
  expect(names()).toBe(0);
  await leaveLast();
  expect(streams.size, "nobody listens to a folder that is closed").toBe(0);
});

it("hands back what it kept as shown, never as confirmed", () => {
  const kept = new Kept<string>();
  // the session of this file has ended above, so nothing is kept any more
  kept.set("lake", "blue");
  expect(kept.get("lake")).toBeUndefined();
  const answer = fresh("blue");
  expect(answer).toEqual({ shown: "blue", confirmed: "blue" });
  expect(stale(answer)).toEqual({ shown: "blue" });
  const old = stale(answer);
  expect(stale(old)).toBe(old);
});

it("starts a pane that keeps answers over when the session ends", () => {
  const panes = readdirSync("src/components").filter((name) => name.endsWith("Pane.tsx")).map((name) => readFileSync(`src/components/${name}`, "utf8")).filter((source) => source.includes("new Kept<"));
  expect(panes.length).toBeGreaterThan(2);
  for (const source of panes) expect(source, "export the pane through keptPane() from @/lib/kept").toMatch(/^export const \w+Pane = keptPane\(/m);
});

it("keeps what a pane remembers only where the end of the session clears it", () => {
  const panes = readdirSync("src/components").filter((name) => /^(Code|Folders|Timeline|Search|Show)\w*\.tsx$/.test(name)).map((name) => `src/components/${name}`);
  const bare = [...panes, "src/lib/map-highlight.ts"].filter((path) => /^const \w+ = new Map(<.*>)?\(\);/m.test(readFileSync(path, "utf8").replace("const replies = new Map<number, (reply: Reply) => void>();", "")));
  expect(bare, "use new Kept() from @/lib/kept for what a pane keeps").toEqual([]);
});
