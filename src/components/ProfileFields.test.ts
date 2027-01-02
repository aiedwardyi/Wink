import "./ProfileFields.test-dom.ts";
import { act, createElement, Fragment, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  dispatch: vi.fn(),
  config: {
    profile: { name: "", email: "" },
  } as { profile: { name: string; email: string; avatarUrl?: string; googlePhoto?: boolean } } | null,
  cachedProfile: undefined as { name: string; email: string; avatarUrl?: string } | undefined,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({
      state: { config: mock.config, cachedProfile: mock.cachedProfile },
      dispatch: mock.dispatch,
    }),
  };
});

let ProfileFields: typeof import("./ProfileFields").ProfileFields;

beforeEach(async () => {
  vi.resetModules();
  ({ ProfileFields } = await import("./ProfileFields"));
});

type FetchResult = {
  ok: boolean;
  status?: number;
  statusText?: string;
  json: () => Promise<unknown>;
};

function fillInput(input: HTMLInputElement, value: string) {
  input.focus();
  const before = input.value;
  const proto = Object.getPrototypeOf(input) as HTMLInputElement;
  const setter =
    Object.getOwnPropertyDescriptor(proto, "value")?.set ??
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("HTMLInputElement value setter is missing");
  setter.call(input, value);
  const tracker = (input as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  tracker?.setValue(before);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderProfile() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(ProfileFields));
  });
  const name = host.querySelector<HTMLInputElement>("#settings-profile-name");
  const email = host.querySelector<HTMLInputElement>("#settings-profile-email");
  const save = host.querySelector<HTMLButtonElement>('button[aria-label="Save Name"]');
  expect(name).toBeTruthy();
  expect(email).toBeNull();
  expect(save).toBeTruthy();
  expect(host.querySelector('label[for="settings-profile-name"]')?.textContent).toBe("Name");
  expect(host.querySelector('label[for="settings-profile-email"]')).toBeNull();
  return { host, root, name: name!, save: save! };
}

describe("ProfileFields Save", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    mock.dispatch.mockReset();
  });

  it("does not PUT on blur and sends a normalized profile on Save", async () => {
    const saved = { profile: { name: "Ada Lovelace" } };
    let finish: ((value: FetchResult) => void) | undefined;
    const request = vi.fn<(input: string, init?: RequestInit) => Promise<FetchResult>>(
      () => new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.stubGlobal("fetch", request);

    const { root, name, save } = await renderProfile();
    await act(async () => {
      fillInput(name, "  Ada Lovelace  ");
    });
    expect(name.value).toBe("  Ada Lovelace  ");

    await act(async () => {
      name.blur();
    });
    expect(request).not.toHaveBeenCalled();

    await act(async () => {
      save.click();
    });
    expect(name.disabled).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("/api/config");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      profile: { name: "Ada Lovelace" },
    });

    await act(async () => {
      finish?.({ ok: true, json: async () => saved });
    });
    await flush();
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });
    expect(name.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("saves the name on Enter and ignores Enter during IME composition", async () => {
    const saved = { profile: { name: "Ada Lovelace" } };
    const request = vi.fn<(input: string, init?: RequestInit) => Promise<FetchResult>>(async () => ({
      ok: true,
      json: async () => saved,
    }));
    vi.stubGlobal("fetch", request);

    const { root, name } = await renderProfile();
    await act(async () => {
      fillInput(name, "Ada Lovelace");
    });

    await act(async () => {
      name.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    });
    expect(request).not.toHaveBeenCalled();

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await act(async () => {
      name.dispatchEvent(new Event("compositionend", { bubbles: true }));
    });
    vi.spyOn(Date, "now").mockReturnValue(now + 100);
    await act(async () => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    });
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("/api/config");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ profile: { name: "Ada Lovelace" } });
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });

    await act(async () => {
      root.unmount();
    });
  });

  it("keeps an unsaved name across visits until the person clears it", async ({ onTestFinished }) => {
    const loaded = mock.config;
    onTestFinished(() => { mock.config = loaded; });
    mock.config = { profile: { name: "Pat", email: "pat@example.test" } };
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const first = await renderProfile();
    await act(async () => fillInput(first.name, "Riley"));
    await act(async () => first.root.unmount());
    const second = await renderProfile();
    expect(second.name.value).toBe("Riley");
    await act(async () => fillInput(second.name, ""));
    expect(second.name.value).toBe("");
    await act(async () => second.root.unmount());
    const third = await renderProfile();
    expect(third.name.value).toBe("Pat");
    expect(request).not.toHaveBeenCalled();
    await act(async () => third.root.unmount());
  });

  it("skips a blank Save when no name is stored", async () => {
    const request = vi.fn<(input: string, init?: RequestInit) => Promise<FetchResult>>();
    vi.stubGlobal("fetch", request);
    const { root, save } = await renderProfile();
    await act(async () => {
      save.click();
    });
    expect(request).not.toHaveBeenCalled();
    await act(async () => {
      root.unmount();
    });
  });

  it("does not dispatch configStatus when Save fails", async () => {
    const request = vi.fn<(input: string, init?: RequestInit) => Promise<FetchResult>>(async () => ({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      json: async () => ({ error: "save failed" }),
    }));
    vi.stubGlobal("fetch", request);

    const { host, root, name, save } = await renderProfile();
    await act(async () => {
      fillInput(name, "Ada");
      save.click();
    });
    await flush();

    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Could not save name.");

    await act(async () => {
      root.unmount();
    });
    const reopened = await renderProfile();
    expect(reopened.name.value).toBe("Ada");
    await act(async () => reopened.root.unmount());
  });

  it("keeps a typed name when another PC changes the profile before Save", async () => {
    const loaded = mock.config;
    mock.config = { profile: { name: "Ada", email: "" } };
    const { root, name } = await renderProfile();
    const arrives = (profileName: string) => act(async () => {
      mock.config = { profile: { name: profileName, email: "" } };
      root.render(createElement(ProfileFields));
    });
    await arrives("Home");
    expect(name.value).toBe("Home");
    await act(async () => fillInput(name, "서연 "));
    await arrives("Work");
    expect(name.value).toBe("서연 ");
    // its own Save comes back without the space, and the field follows the profile again
    await arrives("서연");
    expect(name.value).toBe("서연");
    await arrives("Home");
    expect(name.value).toBe("Home");
    await act(async () => root.unmount());
    const reopened = await renderProfile();
    expect(reopened.name.value).toBe("Home");
    await act(async () => reopened.root.unmount());
    mock.config = loaded;
  });
});

describe("ProfileFields photo", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    mock.dispatch.mockReset();
    mock.config = { profile: { name: "", email: "" } };
  });

  const button = (host: HTMLElement, label: string) =>
    [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === label) ?? null;

  function pick(host: HTMLElement, file: File) {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("holds a quiet placeholder, never an empty name or a ? photo, until the profile loads", async () => {
    const loaded = mock.config;
    mock.config = null;
    const { host, root, name, save } = await renderProfile();
    expect(name.disabled).toBe(true);
    expect(name.placeholder).toBe("");
    expect(save.disabled).toBe(true);
    expect(host.textContent).not.toContain("?");
    await act(async () => root.unmount());
    mock.config = loaded;
  });

  it("shows the last profile while the config is still on its way", async () => {
    const loaded = mock.config;
    mock.config = null;
    mock.cachedProfile = { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" };
    const { host, root, name } = await renderProfile();
    expect(name.value).toBe("Ada");
    expect(name.className).not.toContain("animate-pulse");
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/ada.png");
    await act(async () => root.unmount());
    mock.config = loaded;
    mock.cachedProfile = undefined;
  });

  it("clears a cached name on a blank Save", async () => {
    const loaded = mock.config;
    mock.config = null;
    mock.cachedProfile = { name: "Ada", email: "" };
    const request = vi.fn<(input: string, init?: RequestInit) => Promise<FetchResult>>(async () => ({ ok: true, json: async () => ({ profile: { name: "", email: "" } }) }));
    vi.stubGlobal("fetch", request);
    const { root, name, save } = await renderProfile();
    await act(async () => fillInput(name, " "));
    await act(async () => save.click());
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ profile: { name: "" } });
    await act(async () => root.unmount());
    mock.config = loaded;
    mock.cachedProfile = undefined;
  });

  it("never paints an empty editable name in the frame the profile arrives", async () => {
    const loaded = mock.config;
    mock.config = null;
    const frames: string[] = [];
    const host = document.body.appendChild(document.createElement("div"));
    const Probe = () => {
      useLayoutEffect(() => {
        const input = host.querySelector<HTMLInputElement>("#settings-profile-name")!;
        frames.push(`${input.disabled ? "pending" : "open"}:${input.value}`);
      });
      return null;
    };
    const root = createRoot(host);
    const draw = () => root.render(createElement(Fragment, null, createElement(ProfileFields), createElement(Probe)));
    await act(async () => draw());
    mock.config = { profile: { name: "Ada", email: "" } };
    await act(async () => draw());
    expect(frames).not.toContain("open:");
    expect(frames.at(-1)).toBe("open:Ada");
    await act(async () => root.unmount());
    host.remove();
    mock.config = loaded;
  });

  it("offers Change Photo and shows Remove Photo only when a photo is set", async () => {
    const empty = await renderProfile();
    expect(button(empty.host, "Change Photo")).toBeTruthy();
    expect(button(empty.host, "Remove Photo")).toBeNull();
    expect(empty.host.querySelector('input[type="file"]')?.getAttribute("accept")).toBe("image/png,image/jpeg,image/gif,image/webp");
    expect(empty.host.textContent).not.toContain("up to 10 MB");
    await act(async () => empty.root.unmount());

    mock.config = { profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" } };
    const set = await renderProfile();
    expect(button(set.host, "Remove Photo")).toBeTruthy();
    expect(set.host.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/ada.png");
    await act(async () => set.root.unmount());
  });

  it("uploads the picked image and saves it as the profile photo", async () => {
    const saved = { profile: { name: "", email: "", avatarUrl: "/api/attachments/new.png" } };
    const request = vi.fn(async (input: string, _init?: RequestInit): Promise<FetchResult> =>
      input === "/api/attachments"
        ? { ok: true, json: async () => ({ path: "C:/data/attachments/new.png", mime: "image/png", bytes: 4 }) }
        : { ok: true, json: async () => saved });
    vi.stubGlobal("fetch", request);

    const { root, host } = await renderProfile();
    await act(async () => pick(host, new File([new Uint8Array([1, 2, 3, 4])], "me.png", { type: "image/png" })));
    await flush();

    expect(request.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual(["POST /api/attachments", "PUT /api/config"]);
    expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({ profile: { avatarUrl: "/api/attachments/new.png" } });
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });
    await act(async () => root.unmount());
  });

  it("refuses a file that is not a supported image", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);

    const { root, host } = await renderProfile();
    await act(async () => pick(host, new File(["<svg/>"], "me.svg", { type: "image/svg+xml" })));
    await flush();

    expect(request).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Could not save photo.");
    expect(host.textContent).toContain("PNG, JPEG, GIF, or WebP · up to 10 MB");
    await act(async () => root.unmount());
  });

  it("removes the photo", async () => {
    mock.config = { profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" } };
    const saved = { profile: { name: "Ada", email: "", avatarUrl: "" } };
    const request = vi.fn(async (_input: string, _init?: RequestInit): Promise<FetchResult> => ({ ok: true, json: async () => saved }));
    vi.stubGlobal("fetch", request);

    const { root, host } = await renderProfile();
    await act(async () => button(host, "Remove Photo")!.click());
    await flush();

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1]?.method).toBe("PUT");
    expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ profile: { avatarUrl: "" } });
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });
    await act(async () => root.unmount());
  });

  it("shows Use Google Photo only when the server offers it", async () => {
    mock.config = { profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" } };
    const hidden = await renderProfile();
    expect(button(hidden.host, "Use Google Photo")).toBeNull();
    await act(async () => hidden.root.unmount());

    mock.config = { profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png", googlePhoto: true } };
    const shown = await renderProfile();
    expect(button(shown.host, "Use Google Photo")).toBeTruthy();
    await act(async () => shown.root.unmount());
  });

  it("uses the Google photo without sending a URL", async () => {
    mock.config = { profile: { name: "Ada", email: "", googlePhoto: true } };
    const saved = { profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/google.png", googlePhoto: false } };
    const request = vi.fn(async (_input: string, _init?: RequestInit): Promise<FetchResult> => ({ ok: true, json: async () => saved }));
    vi.stubGlobal("fetch", request);

    const { root, host } = await renderProfile();
    await act(async () => button(host, "Use Google Photo")!.click());
    await flush();

    expect(request.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual(["POST /api/profile/google-photo"]);
    expect(request.mock.calls[0]![1]?.body).toBeUndefined();
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });
    await act(async () => root.unmount());
  });

  it("shows the photo error when the Google photo fails", async () => {
    mock.config = { profile: { name: "Ada", email: "", googlePhoto: true } };
    const request = vi.fn(async (): Promise<FetchResult> => ({ ok: false, status: 409, json: async () => ({ error: "no Google photo to use" }) }));
    vi.stubGlobal("fetch", request);

    const { root, host } = await renderProfile();
    await act(async () => button(host, "Use Google Photo")!.click());
    await flush();

    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Could not save photo.");
    await act(async () => root.unmount());
  });
});
