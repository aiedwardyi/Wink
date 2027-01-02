// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { AppState, Bot } from "@/state/store";

const state = vi.hoisted((): Pick<AppState, "instances"> => ({ instances: [] }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state }),
}));

import { BotPickerList } from "./BotPickerList";
import { ProviderBrandMark } from "./ProviderIcons";

const bots = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: `b${index}`, threadId: `t${index}`, name: `Bot ${index}`, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "codex-1", model: "m" }, messages: [],
}) as Bot);

let host: HTMLDivElement;
let root: Root;
const render = (count: number, picked = new Set<string>(), onToggle: (id: string) => void = () => {}) => act(async () => root.render(createElement(I18nProvider, null, createElement(BotPickerList, { bots: bots(count), picked, onToggle, emptyHint: "" }))));
const typeFilter = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(filter(), value);
  filter()!.dispatchEvent(new Event("input", { bubbles: true }));
});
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
  state.instances = [];
});

it.each(["codex", "claudeAgent"])("shows the real icon of %s by the model, no colored dot", async (driverKind) => {
  state.instances = [{ instanceId: "codex-1", driverKind, displayName: "Engine", snapshot: { state: "available" }, models: { default: "m", options: [{ id: "m", label: "Some model" }] } }];
  await render(1);
  const line = host.querySelector("[data-bot-model-line]")!;
  expect(line.textContent).toBe("Some model");
  const plain = (markup: string) => markup.replace(/(mark)[Rr]\w+/g, "$1");
  const icon = plain(line.firstElementChild!.outerHTML);
  await act(async () => root.render(createElement(ProviderBrandMark, { driverKind, size: 14, className: "shrink-0" })));
  expect(icon).toBe(plain(host.innerHTML));
});

describe("BotPickerList filter", () => {
  it("offers a name filter once the list is long, and narrows the rows as you type", async () => {
    await render(12);
    expect(filter()).not.toBeNull();
    await typeFilter("bot 11");
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain("Bot 11");
  });

  it("keeps a short list as it was", async () => {
    await render(4);
    expect(filter()).toBeNull();
    expect(names()).toHaveLength(4);
  });

  it("lists every bot when the list shrinks below the filter with a query typed", async () => {
    await render(8);
    await typeFilter("bot 7");
    expect(names()).toHaveLength(1);
    await render(7);
    expect(filter()).toBeNull();
    expect(names()).toHaveLength(7);
  });

  it("gives picked and unpicked bots the shared hover and keyboard focus surface", async () => {
    const onToggle = vi.fn();
    await render(2, new Set(["b0"]), onToggle);
    const rows = [...host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain("hover:bg-control");
      expect(row.className).toContain("focus-visible:bg-control");
    }
    await act(async () => rows[1]!.click());
    expect(onToggle).toHaveBeenCalledWith("b1");
    expect(rows[0]!.getAttribute("aria-checked")).toBe("true");
    expect(rows[1]!.getAttribute("aria-checked")).toBe("false");
  });
});
