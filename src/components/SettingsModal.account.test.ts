// @vitest-environment happy-dom
import { act, createElement, Fragment, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type AppSettingsSection, type ConfigStatus } from "@/state/store";
import { SettingsModal } from "./SettingsModal";

const config: ConfigStatus = {
  composio: { configured: false },
  gemini: { configured: false },
  box: { configured: false },
  vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 5 },
  localVm: { mode: "shared", maxInstances: 1 },
  profile: { name: "Edward", email: "" },
  features: { showToolCalls: false },
};

class FakeEventSource {
  onmessage = null;
  close() {}
}

function SettingsView({ section }: { section: AppSettingsSection }) {
  const { state, dispatch } = useStore();
  useEffect(() => {
    dispatch({ type: "configStatus", config });
    dispatch({ type: "toggleAppSettings", open: true, section });
  }, [dispatch, section]);
  return createElement(Fragment, null,
    state.appSettingsOpen && createElement(SettingsModal),
    createElement("output", null, state.appSettingsSection),
  );
}

describe("Account settings", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let phoneAvailable: boolean;
  let url: string;
  const request = vi.fn();

  beforeEach(() => {
    phoneAvailable = true;
    url = "https://desktop.wink.test/remote?key=fixture";
    request.mockReset();
    request.mockImplementation(async (path: string) => {
      if (path === "/api/google-sync") return Response.json({ state: "signed-out" });
      if (path === "/api/phone-relay/status") return Response.json({ configured: false, available: phoneAvailable });
      if (path === "/api/remote-link?setup=1") return Response.json({ url: url || null });
      if (path === "/api/key-uses") return Response.json({ uses: {} });
      return Response.json({ error: `no route ${path}` }, { status: 404 });
    });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("ogb", undefined);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem("omb-locale", "en");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function render(section: AppSettingsSection = "account") {
    await act(async () => root.render(createElement(I18nProvider, null,
      createElement(StoreProvider, null, createElement(SettingsView, { section })),
    )));
    return host.querySelector(".overflow-y-auto")!;
  }

  it("orders Usage and Devices after Connections with the matching icons", async () => {
    await render();
    const buttons = [...host.querySelectorAll("nav button")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Account", "Import Memory", "General", "Connections", "Usage", "Devices", "Themes", "Model Index", "Shortcuts",
    ]);
    expect(buttons.map((button) => button.querySelector("svg")?.classList.item(1))).toEqual([
      "lucide-user", "lucide-import", "lucide-settings", "lucide-key-round", "lucide-coins", "lucide-monitor-smartphone", "lucide-palette", "lucide-chart-scatter", "lucide-keyboard",
    ]);
  });

  it("keeps Profile and Sync in one band without phone sections or their requests", async () => {
    const pane = await render();
    const cards = [...pane.children];
    expect(cards).toHaveLength(1);
    expect(pane.textContent).not.toContain("Import Memory");
    expect(cards[0].querySelector("#settings-profile-name")).not.toBeNull();
    expect(cards[0].querySelector<HTMLElement>('[style*="width: 56px"]')).not.toBeNull();
    expect(cards[0].textContent).not.toContain("Profile");
    expect(cards[0].textContent).toContain("SyncSyncing across your PCs is off.");
    expect(pane.querySelector("[data-phone-settings]")).toBeNull();
    expect(pane.querySelector("[data-phone-access-setup]")).toBeNull();
    expect(request.mock.calls.some(([path]) => path === "/api/remote-link?setup=1" || path === "/api/phone-relay/status")).toBe(false);
  });

  it("renders Sync as a column of the band, not a card inside a card", async () => {
    const pane = await render();
    expect(pane.children[0].querySelector(".bg-card")).toBeNull();
    const sync = pane.querySelector(".border-l > div")!;
    expect(sync.children[1]?.textContent).toBe("Syncing across your PCs is off.");
  });

  it("labels Account in Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    await render();
    expect(host.querySelector('nav [aria-current="page"]')?.getAttribute("aria-label")).toBe("계정");
  });

  it("leaves General without Profile", async () => {
    const pane = await render("general");
    expect(pane.querySelector("#settings-profile-name")).toBeNull();
    expect(pane.textContent).not.toContain("Profile");
    expect(pane.textContent).toContain("Language");
    expect(pane.textContent).not.toContain("Work Steps");
    expect(pane.textContent).toContain("Advanced");
  });

  it("keeps both Advanced switches when Longer Replies finishes last", async () => {
    let finish!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => { finish = resolve; });
    const replies = { ...config, features: { detailedReplies: true, showToolCalls: false } };
    const both = { ...config, features: { detailedReplies: true, showToolCalls: true } };
    const pane = await render("general");
    await act(async () => [...pane.querySelectorAll("button")].find((button) => button.textContent === "Advanced")!.click());
    const toggle = (label: string) => pane.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    request.mockReturnValueOnce(first).mockResolvedValueOnce(Response.json(both));
    await act(async () => toggle("Longer Replies").click());
    await act(async () => toggle("Work Steps").click());
    expect(toggle("Work Steps").getAttribute("aria-checked")).toBe("true");
    await act(async () => finish(Response.json(replies)));
    expect(toggle("Longer Replies").getAttribute("aria-checked")).toBe("true");
    expect(toggle("Work Steps").getAttribute("aria-checked")).toBe("true");
  });

  it("gives About You its own entry, right under Account", async () => {
    const pane = await render("about-you");
    expect(host.querySelector('nav [aria-current="page"]')?.getAttribute("aria-label")).toBe("Import Memory");
    expect(pane.querySelectorAll("[data-import-card]")).toHaveLength(1);
    expect(pane.querySelector("[data-import-card] textarea")?.closest("[data-fold]")).toBeNull();
    expect(pane.querySelector('button[aria-label="Don\'t import"]')).toBeNull();
    expect(pane.textContent).toContain("Open your AI. The prompt is copied for you.");
    expect(pane.textContent).toContain("Paste its answer here");
    expect(pane.querySelector("#settings-profile-name")).toBeNull();
  });

  it.each([false, true])("keeps the Import Memory draft across Settings tabs (existing sources: %s)", async (hasSources) => {
    request.mockImplementation(async (path: string) => path === "/api/about-you"
      ? Response.json({ sources: hasSources ? [{ source: "ChatGPT", facts: ["Speaks Korean."] }] : [] })
      : Response.json({}, { status: 404 }));
    const nav = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`nav button[aria-label="${label}"]`)!.click());
    const box = () => host.querySelector<HTMLTextAreaElement>("textarea");
    const type = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render("about-you");
    expect(box()).not.toBeNull();
    expect(host.textContent).not.toContain("Add More");
    const draft = "- 한국어로 답변해 주세요.\n- Keep the first line.";
    await type(draft);
    expect(box()?.value).toBe(draft);
    await nav("General");
    expect(box()).toBeNull();
    await nav("Import Memory");
    expect(box()?.value).toBe(draft);
    await type("");
  });

  it("leaves the call voices to the call menu, not General", async () => {
    const pane = await render("general");
    expect(pane.querySelector("[data-call-voices]")).toBeNull();
    expect(pane.textContent).not.toContain("Call voice");
  });

  it("leaves General without the Memory card", async () => {
    const pane = await render("general");
    expect([...pane.children].map((card) => card.firstElementChild?.textContent)).not.toContain("Memory");
    expect(pane.textContent).not.toContain("Auto Notes");
    expect(pane.querySelector('[aria-label="Auto Notes"]')).toBeNull();
  });

  it("leaves Connections without phone components or their requests", async () => {
    const pane = await render("connections");
    expect(pane.textContent).not.toContain("Phone Link");
    expect(pane.textContent).not.toContain("Phone Access");
    expect(request.mock.calls.some(([path]) => path === "/api/remote-link?setup=1")).toBe(false);
    expect(request.mock.calls.some(([path]) => path === "/api/phone-relay/status")).toBe(false);
  });

  it("preserves the Sync deep link to Account", async () => {
    const pane = await render("sync");
    expect(host.querySelector('nav [aria-current="page"]')?.getAttribute("aria-label")).toBe("Account");
    expect(pane.querySelector("#settings-profile-name")).not.toBeNull();
    expect(host.querySelector("output")?.textContent).toBe("sync");
  });

  it("lands the companion deep link on Devices and sends a PC with no relay to other ways, never a setup code", async () => {
    const pane = await render("companion");
    expect(host.querySelector('nav [aria-current="page"]')?.getAttribute("aria-label")).toBe("Devices");
    expect(pane.querySelector("[data-phone-settings]")).not.toBeNull();
    expect(pane.querySelector("#settings-profile-name")).toBeNull();
    expect(pane.querySelector("input")).toBeNull();
    expect(pane.querySelector('[role="switch"]')).toBeNull();
    await act(async () => [...pane.querySelectorAll("button")].find((node) => node.textContent === "Set Up Tailscale")!.click());
    expect(document.querySelector('input[aria-label="Setup Code"]')).toBeNull();
    expect(pane.querySelector('[aria-controls="devices-other"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(pane.querySelector("#devices-tailscale [data-devices-settings]")).not.toBeNull();
  });

  it("shows Devices even on a packaged PC without the legacy companion service", async () => {
    vi.stubGlobal("ogb", { platform: "win32", packaged: true });
    phoneAvailable = false;
    url = "";
    const pane = await render("companion");
    expect(host.querySelector('nav [aria-current="page"]')?.getAttribute("aria-label")).toBe("Devices");
    expect(pane.textContent).toContain("Not available on this PC yet. Use Tailscale below.");
    await act(async () => [...pane.querySelectorAll("button")].find((node) => node.textContent === "Other ways to connect")!.click());
    await act(async () => [...pane.querySelectorAll("button")].find((node) => node.textContent === "Set Up")!.click());
    expect(pane.querySelectorAll("ol > li")).toHaveLength(5);
  });
});
