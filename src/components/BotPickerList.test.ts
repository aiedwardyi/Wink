// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Bot } from "@/state/store";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { instances: [] } }),
}));

import { BotPickerList } from "./BotPickerList";

const bots = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: `b${index}`, threadId: `t${index}`, name: `Bot ${index}`, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "codex-1", model: "m" }, messages: [],
}) as Bot);

let host: HTMLDivElement;
let root: Root;
const render = (count: number) => act(async () => root.render(createElement(I18nProvider, null, createElement(BotPickerList, { bots: bots(count), picked: new Set<string>(), onToggle: () => {}, emptyHint: "" }))));
const names = () => [...host.querySelectorAll('[role="checkbox"]')].map((row) => row.textContent);
const filter = () => host.querySelector<HTMLInputElement>("[data-bot-filter]");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("BotPickerList filter", () => {
  it("offers a name filter once the list is long, and narrows the rows as you type", async () => {
    await render(12);
    expect(filter()).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(filter(), "bot 11");
      filter()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain("Bot 11");
  });

  it("keeps a short list as it was", async () => {
    await render(4);
    expect(filter()).toBeNull();
    expect(names()).toHaveLength(4);
  });
});
