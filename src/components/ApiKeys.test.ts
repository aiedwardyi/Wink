// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider, persistPreference } from "@/lib/i18n";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";

const { mockState, mockApi, mockPhone } = vi.hoisted(() => {
  return {
    mockState: { config: undefined as unknown, bots: [] as unknown[] },
    mockPhone: { value: false },
    mockApi: vi.fn((..._args: unknown[]): Promise<unknown> => new Promise(() => {})),
  };
});

vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  api: mockApi,
  useStore: () => ({ state: mockState, dispatch: () => undefined }),
}));

vi.mock("@/lib/use-phone-swipe", async (original) => ({ ...await original<typeof import("@/lib/use-phone-swipe")>(), useIsPhone: () => mockPhone.value }));

import { relativeTimeLabel, SavedKeys } from "./ApiKeys";
import { ROW_BUTTON } from "./SettingsPrimitives";

applyLocale("en");

const render = () => renderToStaticMarkup(createElement(I18nProvider, null, createElement(SavedKeys)));

describe("SavedKeys", () => {
  beforeEach(() => localStorage.setItem("omb-keys-open", "1"));

  it("folds the keys into one counted row and remembers the fold", async () => {
    mockState.config = { imageGen: { configured: true }, customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    localStorage.removeItem("omb-keys-open");
    mockApi.mockImplementation(async () => ({ uses: {} }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    let root = createRoot(host);
    const mount = async () => {
      root = createRoot(host);
      await act(async () => root.render(createElement(I18nProvider, null, createElement(SavedKeys))));
    };
    const head = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const removes = () => host.querySelectorAll('button[aria-label="Remove the Saved Key"]').length;
    try {
      await mount();
      expect(head().textContent).toBe("Keys2 saved");
      expect(head().getAttribute("aria-expanded")).toBe("true");
      expect(removes()).toBe(2);
      expect(host.textContent).toContain("api.acme.dev · Not used yet");

      await act(async () => head().click());
      expect(head().getAttribute("aria-expanded")).toBe("false");
      await act(async () => root.unmount());
      await mount();
      expect(head().getAttribute("aria-expanded")).toBe("false");
      expect(removes()).toBe(0);

      await act(async () => head().click());
      expect(head().getAttribute("aria-expanded")).toBe("true");
      await act(async () => root.unmount());
      await mount();
      expect(head().getAttribute("aria-expanded")).toBe("true");
      expect(removes()).toBe(2);

      persistPreference("ko");
      await act(async () => root.unmount());
      await mount();
      expect(head().textContent).toBe("키2개 저장됨");
    } finally {
      persistPreference("en");
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      mockApi.mockReset().mockImplementation(() => new Promise(() => {}));
    }
  });

  it("starts a list of 5 or more keys folded until the user picks", () => {
    const keys = (count: number) => ({ customKeys: Array.from({ length: count }, (_, i) => ({ host: `api${i}.acme.dev`, name: `Acme ${i}` })) });
    const expanded = () => {
      const host = document.createElement("div");
      host.innerHTML = render();
      return host.querySelector("button[aria-expanded]")!.getAttribute("aria-expanded");
    };
    localStorage.removeItem("omb-keys-open");
    mockState.config = keys(5);
    expect(expanded()).toBe("false");
    mockState.config = keys(4);
    expect(expanded()).toBe("true");

    localStorage.setItem("omb-keys-open", "1");
    mockState.config = keys(20);
    expect(expanded()).toBe("true");
    localStorage.setItem("omb-keys-open", "0");
    mockState.config = keys(4);
    expect(expanded()).toBe("false");
  });

  it("confirms deletion in-page, cancels without a request, and leaves text input usable", async () => {
    mockState.config = { imageGen: { configured: true } };
    mockApi.mockImplementation(async () => ({ uses: {}, saved: true, config: { imageGen: { configured: false } } }));
    const previousConfirm = window.confirm;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const nativeConfirm = vi.fn(() => false);
    window.confirm = nativeConfirm;
    function SettingsHarness() {
      const [open, setOpen] = useState(true);
      const [text, setText] = useState("");
      return createElement("div", null,
        open && createElement(SavedKeys),
        open && createElement("button", { onClick: () => setOpen(false) }, "Close Settings"),
        createElement("input", { "aria-label": "Message", value: text, onInput: (event) => setText(event.currentTarget.value) }),
        createElement("output", null, text),
      );
    }
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const dialog = () => document.querySelector('[role="dialog"]');
    const dialogButton = (label: string) => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === label)!;
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(SettingsHarness))));
      mockApi.mockClear();
      const trash = host.querySelector<HTMLButtonElement>('button[aria-label="Remove the Saved Key"]')!;
      trash.focus();
      await act(async () => trash.click());
      expect(nativeConfirm).not.toHaveBeenCalled();
      expect(dialog()?.textContent).toContain("Remove the saved OpenAI API Key?");
      expect(document.activeElement).toBe(dialogButton("Cancel"));
      expect(mockApi).not.toHaveBeenCalled();
      await act(async () => dialogButton("Cancel").click());
      expect(dialog()).toBeNull();
      expect(mockApi).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trash);

      await act(async () => trash.click());
      await act(async () => dialogButton("Remove the Saved Key").click());
      expect(dialog()).toBeNull();
      expect(mockApi).toHaveBeenCalledTimes(1);
      expect(mockApi).toHaveBeenCalledWith("/api/credentials", { method: "POST", body: JSON.stringify({ target: "openaiImageApiKey", value: "" }) });
      expect(document.activeElement).toBe(trash);

      await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Close Settings")!.click());
      const input = host.querySelector("input")!;
      input.focus();
      await act(async () => {
        for (const character of "Typing after deletion") {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: character, bubbles: true }));
          input.value += character;
          input.dispatchEvent(new InputEvent("input", { data: character, inputType: "insertText", bubbles: true }));
        }
      });
      expect(document.activeElement).toBe(input);
      expect(input.disabled).toBe(false);
      expect(host.querySelector("output")?.textContent).toBe("Typing after deletion");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.confirm = previousConfirm;
      vi.unstubAllGlobals();
      mockApi.mockReset().mockImplementation(() => new Promise(() => {}));
    }
  });

  it("replaces a saved key in place: Replace opens the key form, Save overwrites, Cancel keeps the old key", async () => {
    mockState.config = { imageGen: { configured: true }, customKeys: [{ host: "api.acme.dev", name: "Acme", header: "x-api-key", prefix: "" }] };
    mockApi.mockImplementation(async (...args: unknown[]) => (args[0] === "/api/key-uses" ? { uses: {} } : { saved: true, config: mockState.config }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const replace = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button[data-replace-key]")]
      .find((button) => button.closest("[data-fold]")?.textContent?.includes(label))!;
    const type = async (label: string, value: string) => {
      const input = host.querySelector<HTMLInputElement>(`input[type="password"][aria-label="${label}"]`)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return input;
    };
    const saves = () => mockApi.mock.calls.filter(([path]) => path === "/api/credentials");
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(SavedKeys))));
      expect(host.querySelector('input[type="password"]')).toBeNull();
      const openai = replace("OpenAI API Key");
      expect(openai.textContent).toBe("Replace");
      await act(async () => openai.click());
      expect(openai.getAttribute("aria-expanded")).toBe("true");
      expect(openai.textContent).toBe("Cancel");
      await type("OpenAI API Key", "test-only-abandoned-key");
      await act(async () => openai.click());
      expect(openai.getAttribute("aria-expanded")).toBe("false");
      expect(saves()).toHaveLength(0);
      await act(async () => openai.click());
      expect(host.querySelector<HTMLInputElement>('input[aria-label="OpenAI API Key"]')!.value).toBe("");
      await act(async () => openai.click());

      const acme = replace("Acme");
      await act(async () => acme.click());
      const input = await type("Acme", "test-only-new-key");
      await act(async () => input.form!.requestSubmit());
      expect(saves()).toEqual([["/api/credentials", { method: "POST", body: JSON.stringify({
        target: "custom:api.acme.dev",
        value: JSON.stringify({ name: "Acme", header: "x-api-key", prefix: "", key: "test-only-new-key" }),
      }) }]]);
      expect(acme.getAttribute("aria-expanded")).toBe("false");
      expect(acme.textContent).toBe("Replace");
      expect(host.textContent).toContain("api.acme.dev · Not used yet");

      await act(async () => root.unmount());
      persistPreference("ko");
      const again = createRoot(host);
      await act(async () => again.render(createElement(I18nProvider, null, createElement(SavedKeys))));
      expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toContain("바꾸기");
      await act(async () => again.unmount());
    } finally {
      persistPreference("en");
      host.remove();
      vi.unstubAllGlobals();
      mockApi.mockReset().mockImplementation(() => new Promise(() => {}));
    }
  });

  it("keeps Cancel off while a replacement is being written", async () => {
    mockState.config = { imageGen: { configured: true } };
    let finish = (_value: unknown) => {};
    mockApi.mockImplementation((...args: unknown[]) => (args[0] === "/api/key-uses"
      ? Promise.resolve({ uses: {} })
      : new Promise((resolve) => { finish = resolve; })));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(SavedKeys))));
      const button = host.querySelector<HTMLButtonElement>("button[data-replace-key]")!;
      await act(async () => button.click());
      const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test-only-new-key");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.form!.requestSubmit());
      expect(button.disabled).toBe(true);
      await act(async () => button.click());
      expect(button.getAttribute("aria-expanded")).toBe("true");
      await act(async () => finish({ saved: true, config: mockState.config }));
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(button.textContent).toBe("Replace");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      mockApi.mockReset().mockImplementation(() => new Promise(() => {}));
    }
  });

  it("lists only saved brokerable keys, never a value", () => {
    mockState.config = { imageGen: { configured: true }, xai: { configured: false }, box: { configured: true }, anthropic: { configured: true } };
    const html = render();
    expect(html).toContain("OpenAI API Key");
    expect(html).toContain("Claude API Key");
    expect(html).not.toContain("Not used yet");
    expect(html).toContain('aria-label="Remove the Saved Key"');
    expect(html).toContain(`class="${ROW_BUTTON}">Remove</button>`);
    expect(html).not.toContain("xAI API Key");
    expect(html).not.toContain("Box API Key");
    expect(html).not.toContain("type=\"password\"");
  });

  it.each([
    ["a failed lookup", () => Promise.reject(new Error("offline")), "api.acme.dev · Usage unavailable"],
    ["an empty history", () => Promise.resolve({ uses: {} }), "api.acme.dev · Not used yet"],
  ])("labels a key's use only after %s answers", async (_name, lookup, line) => {
    mockState.config = { customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    mockApi.mockImplementation(lookup);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(SavedKeys))));
      expect(host.querySelector("[data-account-email]")?.textContent).toBe(line);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      mockApi.mockReset().mockImplementation(() => new Promise(() => {}));
    }
  });

  it("lists a custom key as name and host", () => {
    mockState.config = { customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    expect(render()).toContain(">api.acme.dev</span>");
  });

  it("keeps a phone row's second line out of its ... button's column", () => {
    mockState.config = { customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    const menuRow = () => {
      const host = document.createElement("div");
      host.innerHTML = render();
      return host.querySelector("[data-account-email]")!.closest("[data-key-menu]");
    };
    expect(menuRow()).toBeNull();
    mockPhone.value = true;
    try {
      expect(menuRow()).not.toBeNull();
    } finally {
      mockPhone.value = false;
    }
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "UsageDesk.css"), "utf8");
    expect(css).toMatch(/^\[data-key-menu\] \.usage-email \{ grid-column: 1; \}$/m);
  });

  it("shows an empty Keys section that says how a key gets added", () => {
    mockState.config = { imageGen: { configured: false } };
    const html = render();
    expect(html).toContain("Keys");
    expect(html).toContain("0 saved");
    expect(html).toContain("No keys saved. Ask a bot to use a service and it will ask for the key.");
  });
});

describe("SavedKeys before the settings load", () => {
  beforeEach(() => localStorage.setItem("omb-keys-open", "1"));
  it("does not say no keys are saved before the settings have loaded", () => {
    mockState.config = undefined;
    expect(render()).not.toContain("No keys saved.");
  });
});

describe("relativeTimeLabel", () => {
  it("formats the last use relative to now", () => {
    const now = Date.parse("2026-09-27T12:00:00Z");
    expect(relativeTimeLabel("2026-09-27T11:59:30Z", "en", now)).toBe("this minute");
    expect(relativeTimeLabel("2026-09-27T09:00:00Z", "en", now)).toBe("3 hours ago");
    expect(relativeTimeLabel("2026-09-26T12:00:00Z", "en", now)).toBe("yesterday");
  });
});

describe("SavedKeys motion", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const show = () => act(async () => root.render(createElement(I18nProvider, null, createElement(SavedKeys))));
  const pass = () => act(async () => { vi.advanceTimersByTime(PRESENCE_EXIT_MS + 5); });
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    localStorage.setItem("omb-keys-open", "1");
    mockApi.mockReset().mockImplementation(async () => ({ uses: {} }));
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the removal dialog on screen, inert, while it fades out", async () => {
    mockState.config = { imageGen: { configured: true } };
    await show();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Remove the Saved Key"]')!.click());
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Cancel")!;
    await act(async () => cancel.click());
    const leaving = document.querySelector("[data-closing]");
    expect(leaving?.textContent).toContain("Remove the saved OpenAI API Key?");
    expect(leaving?.hasAttribute("inert")).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await pass();
    expect(document.querySelector("[data-closing]")).toBeNull();
  });

  it("keeps the list open for a first key whatever was clicked while it was empty", async () => {
    mockState.config = {};
    await show();
    const head = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => head().click());
    mockState.config = { imageGen: { configured: true } };
    await show();
    expect(head().getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("OpenAI");
  });

  it("folds a removed key's row away, then the whole section with the last key", async () => {
    mockState.config = { imageGen: { configured: true }, customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    await show();
    expect(host.textContent).toContain("OpenAI");
    mockState.config = { customKeys: [{ host: "api.acme.dev", name: "Acme" }] };
    await show();
    expect(host.querySelector('[data-fold="closing"]')?.textContent).toContain("OpenAI");
    expect(host.textContent).toContain("Keys1 saved");
    await pass();
    expect(host.textContent).not.toContain("OpenAI");
    expect(host.textContent).toContain("api.acme.dev · Not used yet");
    mockState.config = {};
    await show();
    expect(host.textContent).toContain("No keys saved.");
    await pass();
    expect(host.textContent).toContain("No keys saved.");
    expect(host.textContent).not.toContain("api.acme.dev");
  });
});
