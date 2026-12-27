// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { TopicRows } from "./MemoryTopics";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => vi.unstubAllGlobals());

it("shows the size of the text that is open, not of the one the list was read with", async () => {
  const files = new Map([["people.md", "- 유진: 연구팀"], ["trips.md", "- Jeju in May"]]);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const name = String(url).split("/").at(-1)!;
    return Response.json({ name, text: files.get(name) });
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const topics = [{ name: "people.md", bytes: 4 }, { name: "trips.md", bytes: 13 }];
  await act(async () => root.render(createElement(TopicRows, { botId: "b1", topics })));
  const row = (name: string) => host.querySelector<HTMLButtonElement>(`[data-topic="${name}"]`)!;
  const size = (name: string) => row(name).querySelector(".mm-date")!.textContent;
  expect([size("people.md"), size("trips.md")]).toEqual(["4 B", "13 B"]);

  await act(async () => row("people.md").click());
  expect(host.textContent).toContain(files.get("people.md"));
  expect([size("people.md"), size("trips.md")]).toEqual(["19 B", "13 B"]);

  files.set("trips.md", "a".repeat(2048));
  await act(async () => row("trips.md").click());
  expect(size("trips.md")).toBe("2 KB");
  await act(async () => root.unmount());
  host.remove();
});
