// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { ImportMemoryCard } from "./ImportMemoryCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(), api: vi.fn(), useStoreDispatch: () => vi.fn(),
}));

afterEach(() => {
  applyLocale("en");
  delete document.documentElement.dataset.skin;
});

it("keeps an unfinished import when leaving the chat and returning", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const open = (botId: string) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(ImportMemoryCard, { key: botId, botId, onFold: vi.fn(), onClose: vi.fn() }))));
  const field = () => host.querySelector("textarea")!;
  try {
    await open("fern");
    const input = field();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "I grow basil");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field().value).toBe("I grow basil");
    expect(host.querySelector("textarea")?.disabled).toBe(false);
    await open("mint");
    expect(field().value).toBe("");
    await open("fern");
    expect(field().value).toBe("I grow basil");
  } finally {
    await act(async () => root.unmount());
  }
});
