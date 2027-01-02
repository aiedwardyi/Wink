// CreateBotSheet: a blank name uses the placeholder, the folder is always visible, a rejected
// native pick is a silent no-op, and the dialog scrolls in short views.
import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";

interface MockSheetState {
  instances?: InstanceInfo[];
  bots?: Array<Partial<Pick<Bot, "name" | "mascotStyle" | "createdAt">>>;
}

const { mockState, mockDispatch, mockApi } = vi.hoisted(() => {
  const value: MockSheetState = { instances: [], bots: [] };
  return { mockState: { value }, mockDispatch: vi.fn(), mockApi: { override: null as null | ((path: string, init?: RequestInit) => Promise<unknown>) } };
});

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: (path: string, init?: RequestInit) => (mockApi.override ? mockApi.override(path, init) : actual.api(path, init)),
    useStoreDispatch: () => mockDispatch,
    useStoreRead: () => () => mockState.value,
    useStore: () => ({
      state: mockState.value,
      dispatch: mockDispatch,
      chatChoice: { current: 0 },
    }),
  };
});

import { CreateBotSheet } from "./CreateBotSheet";

function setOgbPick(pickFolder: (current?: string) => Promise<string | null>) {
  Object.defineProperty(window, "ogb", {
    configurable: true,
    writable: true,
    value: { pickFolder },
  });
}

async function renderSheet(options: {
  required?: boolean;
  providerKind?: "local";
  initialSection?: string;
  onCreated?: (bot: Bot) => void;
} = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(CreateBotSheet, { required: options.required ?? true, ...options }));
  });
  const dialog = host.querySelector('[role="dialog"]');
  if (!(dialog instanceof HTMLElement)) throw new Error("sheet did not render");
  return { host, root, dialog };
}

function folderField(host: HTMLElement): HTMLInputElement {
  const folder = host.querySelector<HTMLInputElement>("#create-bot-folder");
  if (!folder) throw new Error("folder field did not render");
  return folder;
}

function submitButton(host: HTMLElement): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((button) => button.type === "submit");
  if (!(found instanceof HTMLButtonElement)) throw new Error("submit button did not render");
  return found;
}

function chooseButton(host: HTMLElement): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Choose"),
  );
  if (!(found instanceof HTMLButtonElement)) throw new Error("folder choose control did not render");
  return found;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

afterEach(() => {
  Object.defineProperty(window, "ogb", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  mockState.value = { instances: [], bots: [] };
  mockDispatch.mockReset();
  mockApi.override = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function availableEngine(instanceId = "fast"): InstanceInfo {
  // SAFETY: the resolver reads only snapshot.state, models.default and rateLimits.windows.
  return {
    instanceId,
    driverKind: "testAgent",
    displayName: instanceId,
    snapshot: { state: "available" },
    models: { default: `${instanceId}-model`, options: [] },
  } as InstanceInfo;
}

function stubPostBot() {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === "/api/bot-trash") return new Response(JSON.stringify({ bots: [] }));
      if (url === "/api/about-you") return new Response(JSON.stringify({}));
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ bot: { id: "b1" } }), { status: 201 });
    }),
  );
  return calls;
}

async function fillName(host: HTMLElement, text: string) {
  const field = host.querySelector<HTMLInputElement>("#create-bot-name");
  if (!field) throw new Error("name field did not render");
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

async function pressEnter(field: HTMLInputElement) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await flush();
}

describe("CreateBotSheet closed", () => {
  it.each(["Escape", "Cancel", "a click beside it"].flatMap((way) => [true, false].map((fades) => [way, fades] as const)))("gives the cursor back to the field it came from (%s, fades %s)", async (way, fades) => {
    const field = document.body.appendChild(document.createElement("textarea"));
    field.focus();
    const { host, root, dialog } = await renderSheet({ required: false });
    expect(document.activeElement === host.querySelector("#create-bot-name")).toBe(true);
    mockDispatch.mockImplementation(({ type }) => {
      if (type === "closeCreateBot") root.render(fades ? createElement(CreateBotSheet, { required: false, closing: true }) : null);
    });
    try {
      await act(async () => {
        if (way === "Escape") document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        else if (way === "Cancel") {
          const cancel = [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
          cancel.focus();
          cancel.click();
        } else {
          // unless the page says no, a press on the backdrop takes the cursor off every field
          const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          dialog.parentElement!.dispatchEvent(down);
          expect(down.defaultPrevented).toBe(true);
        }
      });
      expect(mockDispatch).toHaveBeenCalledWith({ type: "closeCreateBot" });
      expect(document.activeElement === field).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("CreateBotSheet avatar preview", () => {
  const previewSrc = (host: HTMLElement) => host.querySelector("h1")?.parentElement?.querySelector("img")?.getAttribute("src");

  it("shows the Wink icon the new bot will get", async () => {
    mockState.value = { instances: [], bots: [{ name: "Nova", mascotStyle: "icon-33", createdAt: 5 }, { name: "Scout", mascotStyle: "icon-31", createdAt: 1 }] };
    const { host, root } = await renderSheet();
    try {
      expect(previewSrc(host)).toBe("/avatars/icon-34-wink-peach.png");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("starts on icon-31 with no bots and leaves the style to the server", async () => {
    const calls = stubPostBot();
    mockState.value = { instances: [], bots: [] };
    const { host, root } = await renderSheet();
    try {
      expect(previewSrc(host)).toBe("/avatars/icon-31-wink.png");
      await pressEnter(await fillName(host, "Scout"));
      expect(calls[0]?.body).not.toHaveProperty("mascotStyle");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("CreateBotSheet submit", () => {
  it("submits on Enter without a stored selection when no engine is usable", async () => {
    const calls = stubPostBot();
    const { host, root } = await renderSheet();
    try {
      const field = await fillName(host, "  Mira ");
      await pressEnter(field);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("/api/bots");
      expect(calls[0]?.body).toMatchObject({ name: "Mira" });
      expect(calls[0]?.body).not.toHaveProperty("job");
      expect(calls[0]?.body).not.toHaveProperty("modelSelection");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("sends the placeholder name when Enter submits a blank name", async () => {
    const calls = stubPostBot();
    const { host, root } = await renderSheet();
    try {
      const field = host.querySelector<HTMLInputElement>("#create-bot-name");
      if (!field) throw new Error("name field did not render");
      expect(field.maxLength).toBe(100);
      await fillName(host, "   ");
      expect(submitButton(host).disabled).toBe(false);
      await pressEnter(field);
      expect(calls[0]?.body).toMatchObject({ name: "Mira" });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it.each([["en", "Mira"], ["ko", "미라"]] as const)("starts empty with the placeholder so Start chatting works right away in %s", async (locale, placeholder) => {
    applyLocale(locale);
    const calls = stubPostBot();
    const { host, root } = await renderSheet();
    try {
      const field = host.querySelector<HTMLInputElement>("#create-bot-name")!;
      expect(field.value).toBe("");
      expect(field.placeholder).toBe(placeholder);
      expect(submitButton(host).disabled).toBe(false);
      await act(async () => submitButton(host).click());
      await flush();
      expect(calls[0]?.body).toMatchObject({ name: placeholder });
    } finally {
      applyLocale("en");
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("suggests a name no other bot has, and keeps the one it sent while the new bot arrives", async () => {
    mockState.value = { instances: [], bots: [{ name: "Mira 2" }, { name: " mira " }] };
    const bodies: unknown[] = [];
    mockApi.override = (_path, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Promise(() => {});
    };
    const { host, root } = await renderSheet({ required: false });
    try {
      const shown = () => host.querySelector<HTMLInputElement>("#create-bot-name")!.placeholder;
      expect(shown()).toBe("Mira 3");
      await act(async () => submitButton(host).click());
      expect(bodies).toEqual([expect.objectContaining({ name: "Mira 3" })]);
      mockState.value = { instances: [], bots: [{ name: "Mira 2" }, { name: "Mira" }, { name: "Mira 3" }] };
      await act(async () => root.render(createElement(CreateBotSheet, { required: false })));
      expect(shown()).toBe("Mira 3");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([["en", "That folder doesn't exist."], ["ko", "그 폴더가 없어요."]] as const)("says that the folder does not exist, as Settings does (%s)", async (locale, words) => {
    applyLocale(locale);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots" ? Response.json({ error: "no such folder: C:/projet", code: "FOLDER_MISSING" }, { status: 400 }) : Response.json({ bots: [] })));
    const { host, root } = await renderSheet();
    try {
      await act(async () => submitButton(host).click());
      await flush();
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(words);
    } finally {
      applyLocale("en");
      await act(async () => root.unmount());
    }
  });

  it("sends name and folder with no job", async () => {
    const calls = stubPostBot();
    const { host, root } = await renderSheet();
    try {
      const field = await fillName(host, "Mira");
      await act(async () => {
        const folder = folderField(host);
        const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(folder), "value")!.set!;
        setValue.call(folder, " /tmp/work ");
        folder.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await pressEnter(field);
      expect(calls[0]?.body).toMatchObject({ name: "Mira", cwd: "/tmp/work" });
      expect(calls[0]?.body).not.toHaveProperty("job");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("sends the resolved default selection so creation skips discovery", async () => {
    mockState.value = { instances: [availableEngine()], bots: [] };
    const calls = stubPostBot();
    const { host, root } = await renderSheet();
    try {
      const field = await fillName(host, "  Mira ");
      await pressEnter(field);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.body).toMatchObject({
        name: "Mira",
        modelSelection: { mode: "automatic", instanceId: "fast", model: "fast-model" },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("files a nested creation in its group and reports the new bot", async () => {
    const calls = stubPostBot();
    const onCreated = vi.fn();
    const { host, root } = await renderSheet({ initialSection: " Work ", onCreated });
    try {
      const field = await fillName(host, "  Mira ");
      await pressEnter(field);
      expect(calls[0]?.body).toMatchObject({ section: "Work" });
      expect(onCreated).toHaveBeenCalledWith({ id: "b1" });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("shows Adding bot while the create request is in flight", async () => {
    let resolvePost!: (value: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) => url === "/api/about-you" ? new Response("{}") :
          new Promise<Response>((resolve) => {
            resolvePost = resolve;
          }),
      ),
    );
    const { host, root } = await renderSheet();
    try {
      const field = await fillName(host, "  Mira ");
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(host.textContent).toContain("Adding bot");
      await act(async () => {
        resolvePost(new Response(JSON.stringify({ bot: { id: "b1" } }), { status: 201 }));
      });
      await flush();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("CreateBotSheet with no engine", () => {
  it("offers Connect an engine instead of a name form", async () => {
    mockState.value = { instances: [{ ...availableEngine(), snapshot: { state: "unavailable" } } as InstanceInfo], bots: [] };
    const { host, root } = await renderSheet({ required: false });
    try {
      expect(host.querySelector("#create-bot-name")).toBeNull();
      expect(host.textContent).toContain("No engine is connected yet.");
      const connect = [...host.querySelectorAll("button")].find((button) => button.textContent === "Connect an engine")!;
      await act(async () => connect.click());
      expect(mockDispatch).toHaveBeenCalledWith({ type: "closeCreateBot" });
      expect(mockDispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "connections" });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("CreateBotSheet local model", () => {
  it("picks a model by its letter, and Escape closes the list before the sheet", async () => {
    const options = ["Qwen 3 14B", "Llama 4 Scout"].map((label) => ({ id: `ollama::${label.replaceAll(" ", "-")}`, label, custom: true }));
    mockState.value = { instances: [{ ...availableEngine("claude"), driverKind: "claudeAgent", models: { default: "default", options } }], bots: [] };
    const { host, root, dialog } = await renderSheet({ required: false, providerKind: "local" });
    const press = (key: string) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    const lines = () => [...document.querySelectorAll('[role="listbox"]:not([data-closing]) [role="option"]')].map((line) => line.textContent);
    try {
      const field = dialog.querySelector<HTMLButtonElement>('[role="combobox"]')!;
      expect(field.getAttribute("aria-label")).toBe("Use a local model (2 available)");
      expect(field.textContent).toBe("Choose model");
      expect(submitButton(host).disabled).toBe(true);
      field.focus();
      await press("l");
      expect(lines()).toEqual(["Choose model", "Qwen 3 14B · claude", "Llama 4 Scout · claude"]);
      await press("Escape");
      expect(lines()).toEqual([]);
      expect(mockDispatch).not.toHaveBeenCalledWith({ type: "closeCreateBot" });
      expect(field.textContent).toBe("Choose model");
      await press("l");
      await press("Enter");
      expect(field.textContent).toBe("Llama 4 Scout · claude");
      expect(submitButton(host).disabled).toBe(false);
      await press("Escape");
      expect(mockDispatch).toHaveBeenCalledWith({ type: "closeCreateBot" });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("CreateBotSheet folder choice", () => {
  it("keeps the dialog within the viewport with scrolling so actions stay reachable", async () => {
    const { host, root, dialog } = await renderSheet();
    try {
      expect(dialog.className).toContain("100dvh");
      expect(dialog.className).toContain("overflow-y-auto");
      const submit = [...host.querySelectorAll("button")].find(
        (button) => button.type === "submit",
      );
      expect(submit instanceof HTMLButtonElement).toBe(true);
      if (submit) expect(dialog.contains(submit)).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("keeps one left edge and an even action row on a phone", async () => {
    const { host, root, dialog } = await renderSheet({ required: false });
    try {
      expect(dialog.className).toContain("p-5");
      expect(dialog.className).toContain("sm:p-7");
      const header = dialog.firstElementChild!;
      expect(header.className).toContain("max-sm:flex-col");
      const actions = [...host.querySelectorAll("button")].filter(
        (button) => button.type === "submit" || button.textContent === "Cancel",
      );
      expect(actions).toHaveLength(2);
      for (const action of actions) expect(action.className).toContain("max-sm:flex-1");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("shows the folder field by default with no reveal link", async () => {
    const { host, root } = await renderSheet();
    try {
      expect(folderField(host)).toBeInstanceOf(HTMLInputElement);
      expect(folderField(host).placeholder).toBe("Optional, type a folder path");
      expect(host.textContent).not.toContain("Add a folder");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("fills the field when the native pick resolves", async () => {
    setOgbPick(() => Promise.resolve("/tmp/picked"));
    const { host, root } = await renderSheet();
    try {
      const folder = folderField(host);
      await act(async () => {
        chooseButton(host).click();
      });
      await flush();
      expect(folder.value).toBe("/tmp/picked");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("treats a rejected native pick as a silent no-op", async () => {
    setOgbPick(() => Promise.reject(new Error("cancelled")));
    const { host, root } = await renderSheet();
    const rejections: Array<unknown> = [];
    const onUnhandled = (reason: {} | null | undefined) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const folder = folderField(host);
      await act(async () => {
        chooseButton(host).click();
      });
      await flush();
      expect(folder.value).toBe("");
      expect(host.querySelector("[role=alert]")).toBeNull();
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("CreateBotSheet folder hint", () => {
  it("asks for a typed path in the body font when no folder picker exists", async () => {
    delete (window as { ogb?: unknown }).ogb;
    const { host, root } = await renderSheet();
    const folder = folderField(host);
    expect(folder.placeholder).toBe("Optional, type a folder path");
    expect(folder.className).toContain("placeholder:font-sans");
    expect(folder.className).toContain("placeholder:text-[15px]");
    await act(async () => root.unmount());
  });

  it("keeps the short placeholder next to Choose", async () => {
    setOgbPick(async () => null);
    const { host, root } = await renderSheet();
    expect(folderField(host).placeholder).toBe("Optional");
    expect(chooseButton(host)).toBeTruthy();
    await act(async () => root.unmount());
  });
});

describe("CreateBotSheet restore", () => {
  it("offers Recently deleted in the required sheet, so a deleted last bot can come back", async () => {
    mockApi.override = async (path) => (path === "/api/bot-trash" ? { bots: [{ id: "old", name: "Atlas", color: "green", daysLeft: 20 }] } : {});
    const { host, root } = await renderSheet({ required: true });
    await flush();
    const open = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Recently deleted"));
    expect(open).toBeDefined();
    await act(async () => open!.click());
    expect(document.body.textContent).toContain("Atlas");
    await act(async () => root.unmount());
  });

  it("shows nothing extra when nothing is deleted", async () => {
    mockApi.override = async () => ({ bots: [] });
    const { host, root } = await renderSheet({ required: true });
    await flush();
    expect(host.textContent).not.toContain("Recently deleted");
    await act(async () => root.unmount());
  });

  it("does not look for deleted bots when the sheet can be cancelled", async () => {
    const seen: string[] = [];
    mockApi.override = async (path) => { seen.push(path); return { bots: [] }; };
    const { root } = await renderSheet({ required: false });
    await flush();
    expect(seen).not.toContain("/api/bot-trash");
    await act(async () => root.unmount());
  });
});
