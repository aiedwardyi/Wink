// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { trackOnboard } from "@/lib/usage-stats";
import { Onboarding } from "./Onboarding";
import { inStore, stubSetupFetch } from "./Onboarding.test-store";

vi.mock("@/lib/usage-stats", async (original) => ({ ...(await original<typeof import("@/lib/usage-stats")>()), trackOnboard: vi.fn() }));

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];
let roots: Root[] = [];
// What setup asks for; the store's own start-up reads never reach it.
let fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response());
function serve(answer: (url: string, init?: RequestInit) => Promise<Response>) {
  fetch = vi.fn(answer);
  stubSetupFetch((url, init) => init ? fetch(url, init) : fetch(url));
}

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(trackOnboard).mockClear();
  document.body.innerHTML = "";
});

async function renderWith(status: number, onDone = vi.fn(), body: object = { error: "x" }) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  serve(async () => new Response(JSON.stringify(body), { status }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone })))));
  return host;
}

function browserInput(width: number, coarse: boolean) {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const max = query.match(/max-width: ([\d.]+)px/);
    const matches = max ? width <= Number(max[1]) : coarse && query === "(pointer: coarse)";
    return Object.defineProperty(matchMedia(query), "matches", { value: matches });
  });
}

describe("Onboarding engine check", () => {
  it.each([false, true])("skips setup on a browser with existing bots (phone %s)", async (phone) => {
    if (phone) browserInput(390, true);
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [], bots: [{ id: "existing" }] });
    expect(onDone).toHaveBeenCalledOnce();
    expect(host.textContent).toBe("");
    expect(fetch).toHaveBeenCalledWith("/api/bots?messages=0");
    expect(trackOnboard).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps setup on a fresh browser (phone %s)", async (phone) => {
    if (phone) browserInput(390, true);
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [], bots: [] });
    expect(host.textContent).toContain("Welcome to Wink");
    expect(onDone).not.toHaveBeenCalled();
    expect(trackOnboard).toHaveBeenCalledExactlyOnceWith("welcome");
  });

  it("asks for engines again until no first check is still running", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("ogb", { platform: "win32" });
      const row = (state: string) => ({ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state }, models: { default: "", options: [] } });
      const answers = [row("checking"), row("checking"), row("available")];
      serve(async () => Response.json({ instances: [answers.shift() ?? row("available")] }));
      const host = document.createElement("div");
      const root = createRoot(host);
      roots.push(root);
      await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone: vi.fn() })))));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(fetch).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps desktop setup even when bots exist", async () => {
    vi.stubGlobal("ogb", { platform: "win32" });
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [], bots: [{ id: "existing" }] });
    expect(host.textContent).toContain("Welcome to Wink");
    expect(onDone).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/instances");
  });

  it("focuses the link field when the desktop check replaces Welcome with sign-in", async () => {
    vi.stubGlobal("ogb", { platform: "win32" });
    const host = await renderWith(401);
    expect(document.activeElement).toBe(host.querySelector("input"));
  });

  it("waits for the browser's bot check without flashing Welcome", async () => {
    let answer!: (response: Response) => void;
    const bots = new Promise<Response>((resolve) => { answer = resolve; });
    serve(async (path: string) => path.startsWith("/api/bots") ? bots : Response.json({ instances: [] }));
    const host = document.createElement("div");
    const root = createRoot(host);
    roots.push(root);
    const onDone = vi.fn();
    await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone })))));
    expect(host.textContent).toBe("");
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => answer(Response.json({ bots: [{ id: "existing" }] })));
    expect(onDone).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps sign-in on an unpaired browser (phone %s)", async (phone) => {
    browserInput(phone ? 390 : 600, phone);
    const onDone = vi.fn();
    const host = await renderWith(401, onDone);
    expect(host.textContent).toContain(phone ? "Scan the code on your PC" : "Paste this PC's link");
    expect(onDone).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/instances");
  });

  it.each([
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", false],
    ["touch browser", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", true],
  ] as const)("keeps camera pairing on an 844 px landscape %s", async (_, userAgent, coarse) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    browserInput(844, coarse);
    const host = await renderWith(401);
    expect(host.textContent).toContain("Scan the code on your PC");
    expect(host.querySelector("form")).toBeNull();
  });

  describe("desktop browser without this PC's cookie", () => {
    const key = "ab".repeat(32);
    const desktop = async (remote: number | "offline" = 302) => {
      localStorage.setItem("omb-locale", "en");
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
      vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0);
      browserInput(1440, false);
      const host = await renderWith(401);
      vi.mocked(fetch).mockImplementation(async (path) => {
        if (!String(path).startsWith("/remote")) return new Response(null, { status: 401 });
        if (remote === "offline") throw new TypeError("Failed to fetch");
        return new Response(null, { status: remote });
      });
      const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
      const paste = async (value: string) => {
        const input = host.querySelector("input")!;
        await act(async () => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => host.querySelector("form")!.requestSubmit());
      };
      return { host, assign, paste };
    };

    it("is offered a link sign-in, not the phone camera", async () => {
      const { host } = await desktop();
      expect(host.textContent).not.toContain("this phone's camera");
      expect(host.textContent).toContain("Settings → Devices → Other ways to connect");
      expect(host.querySelector("input")).not.toBeNull();
      expect(document.activeElement).toBe(host.querySelector("input"));
    });

    it.each([["full link", `https://${location.host}/remote?key=${key}`], ["bare key", key], ["key with spaces", ` ${key}\n`]])("opens /remote from a pasted %s", async (_, value) => {
      const { host, assign, paste } = await desktop();
      await paste(value);
      expect(fetch).toHaveBeenLastCalledWith(`/remote?key=${key}`, { redirect: "manual" });
      expect(assign).toHaveBeenCalledExactlyOnceWith(`/remote?key=${key}`);
      expect(host.querySelector("[role=alert]")).toBeNull();
    });

    it.each([["wrong key", key, 401], ["another PC's link", `https://other.ts.net/remote?key=${key}`, 302], ["not a link", "hello", 302]] as const)("keeps the page and says so for %s", async (_, value, remote) => {
      const { host, assign, paste } = await desktop(remote);
      await paste(value);
      expect(assign).not.toHaveBeenCalled();
      expect(host.querySelector("[role=alert]")?.textContent).toBe("That is not this PC's phone link.");
      expect(host.querySelector("input")).not.toBeNull();
    });

    it.each([503, "offline"] as const)("keeps the pasted link available after a failed check (%s)", async (remote) => {
      const { host, assign, paste } = await desktop(remote);
      await paste(key);
      expect(assign).not.toHaveBeenCalled();
      expect(host.querySelector("[role=alert]")?.textContent).toBe("Wink couldn't finish that. Try again.");
      expect(host.querySelector("input")?.value).toBe(key);
      expect(host.querySelector("button")?.disabled).toBe(false);
    });
  });

  it("opens the all-set step from Skip when no engine is installed", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem("omb-locale", "en");
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "unavailable" }, models: { default: "", options: [] } }] });
    const click = async (label: string) => {
      const button = [...host.querySelectorAll("button")].find((node) => node.textContent === label);
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    await click("Connect an AI");
    await click("Skip for now");
    expect(onDone).not.toHaveBeenCalled();
    expect(host.textContent).toContain("You're all set");
    await click("Open Wink");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("grays Continue while the only engine reads as signed out, then opens the all-set step once it signs in", async () => {
    localStorage.setItem("omb-locale", "en");
    const onDone = vi.fn();
    const claude = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] } };
    const host = await renderWith(200, onDone, { instances: [claude] });
    const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
    await act(async () => button("Continue")!.click());
    expect(button("Open Wink")).toBeUndefined();
    expect(button("Continue")!.disabled).toBe(true);
    vi.mocked(fetch).mockImplementation(async () => Response.json({ instances: [{ ...claude, snapshot: { state: "available", authenticated: true } }] }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(button("Open Wink")).toBeUndefined();
    expect(button("Skip for now")).toBeUndefined();
    await act(async () => button("Continue")!.click());
    expect(host.textContent).toContain("You're all set");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("keeps the all-set step when an engine is ready", async () => {
    localStorage.setItem("omb-locale", "en");
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] } }] });
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!.click());
    expect(host.textContent).toContain("You're all set");
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([[undefined, false], [true, true]] as const)("Continue with Gemini signed in %s skips the accounts step: %s", async (authenticated, skips) => {
    localStorage.setItem("omb-locale", "en");
    vi.stubGlobal("ogb", { platform: "win32" });
    const gemini = { instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini", snapshot: { state: "available", authChecked: true, authenticated }, models: { default: "", options: [] }, install: { docsUrl: "https://example.com/gemini" } };
    const host = await renderWith(200, vi.fn(), { instances: [gemini], bots: [] });
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!.click());
    expect(host.textContent!.includes("You're all set")).toBe(skips);
    expect(host.textContent!.includes("Your AI accounts")).toBe(!skips);
    expect(host.querySelector('[data-engine-connect="antigravity"] [data-sign-in]') !== null).toBe(!skips);
  });

  it("updates the ready row and grays Continue again when the last engine signs out", async () => {
    let authenticated = false;
    const instance = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] },
      install: { login: { args: ["auth", "login"] }, logout: ["auth", "logout"] },
    };
    serve(async (url: string) => {
      if (url.endsWith("/sign-out")) authenticated = false;
      return new Response(JSON.stringify({ instances: [{ ...instance, snapshot: { state: "available", authenticated } }] }));
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone: vi.fn() })))));
    const click = async (label: string) => {
      const button = [...host.querySelectorAll("button")].find((node) => node.textContent === label);
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    await click("Continue");
    authenticated = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    const ready = () => host.querySelector("[data-onboarding-ready]");
    const next = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!;
    expect(ready()).not.toBeNull();
    expect(next().disabled).toBe(false);
    authenticated = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(ready()).toBeNull();
    expect(next().disabled).toBe(true);
  });

  it.each(["claude", "codex"])("focuses Continue when %s becomes ready on the engine step", async (readyId) => {
    localStorage.setItem("omb-locale", "en");
    const instances = [
      { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
        snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] },
        install: { docsUrl: "https://example.com/claude", signInCommand: "claude auth login" } },
      { instanceId: "codex", driverKind: "codex", displayName: "Codex",
        snapshot: { state: "unavailable", authenticated: false }, models: { default: "", options: [] },
        install: { docsUrl: "https://example.com/codex", command: { win32: "install-codex" } } },
    ];
    const host = await renderWith(200, vi.fn(), { instances });
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!.click());
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!;
    expect(next.disabled).toBe(true);
    const ready = instances.map((instance) => ({ ...instance,
      snapshot: { state: instance.instanceId === readyId ? "available" : "unavailable", authenticated: instance.instanceId === readyId },
    }));
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ instances: ready })));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    expect(host.textContent).not.toContain("You're all set");
  });

  it("reuses the sign-in row for an installed engine", async () => {
    const instance = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] },
      install: { login: { args: ["auth", "login"] }, signInCommand: "claude auth login" },
    };
    serve(async () => new Response(JSON.stringify({ instances: [instance] })));
    const host = document.createElement("div");
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone: vi.fn() })))));
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "Continue")!;
    await act(async () => next.click());
    expect(host.textContent).toContain("ClaudeSign In");
    expect(host.textContent).not.toContain("Sign in to Claude");
    expect(host.textContent).not.toContain("Details");
    expect(host.textContent).not.toContain("Open Sign-in in Terminal");
  });
  it("never counts a retired engine a cached probe calls ready", async () => {
    const retired = RETIRED_KINDS.map((driverKind) => ({
      instanceId: driverKind, driverKind, displayName: `Old ${driverKind}`,
      snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] },
      install: { docsUrl: "https://example.com" },
    }));
    const claude = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "unavailable" }, models: { default: "", options: [] }, install: { docsUrl: "https://claude.com" },
    };
    serve(async () => new Response(JSON.stringify({ instances: [...retired, claude] })));
    const onDone = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(I18nProvider, null, inStore(createElement(Onboarding, { onDone })))));
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "Connect an AI");
    expect(next).toBeDefined();
    await act(async () => next!.click());
    expect(onDone).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Claude");
    expect(host.textContent).not.toContain("Old ");
  });

  it("asks an unpaired phone to sign in instead of blaming the engines", async () => {
    browserInput(390, true);
    const host = await renderWith(401);
    expect(host.textContent).toContain("Scan the code on your PC");
    expect(host.textContent).toContain("Settings → Devices.");
    expect(host.textContent).not.toContain("Copy");
    expect(host.querySelector("button")?.textContent).toBe("Try Again");
    expect(host.textContent).not.toContain("couldn't check the engines");
  });

  it("opens a paired phone straight to the chat", async () => {
    browserInput(390, true);
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [], bots: [{ id: "existing" }] });
    expect(onDone).toHaveBeenCalledOnce();
    expect(host.textContent).toBe("");
  });

  it("still asks an unpaired phone to sign in, and welcomes a first launch of the desktop app", async () => {
    browserInput(390, true);
    expect((await renderWith(401)).textContent).toContain("Scan the code on your PC");
    vi.stubGlobal("ogb", { platform: "win32" });
    const onDone = vi.fn();
    expect((await renderWith(200, onDone)).textContent).toContain("Welcome to Wink");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("still reports a real engine check failure", async () => {
    const host = await renderWith(500);
    expect(host.textContent).toContain("Wink is still getting ready.");
    expect(host.textContent).not.toContain("Sign in to this PC");
  });

  it.each(["app", "browser"])("goes on by itself once the PC answers again, and the line stands still until then (%s)", async (where) => {
    vi.useFakeTimers();
    try {
      if (where === "app") vi.stubGlobal("ogb", { platform: "win32" });
      const host = await renderWith(500);
      const line = host.querySelector('[role="alert"]');
      expect(line?.textContent).toContain("Wink is still getting ready.");
      const seen = vi.fn();
      const watch = new MutationObserver(seen);
      watch.observe(host, { childList: true, subtree: true, attributes: true, characterData: true });
      for (let ask = 0; ask < 3; ask++) await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(fetch.mock.calls.length).toBeGreaterThan(2);
      expect(host.querySelector('[role="alert"]')).toBe(line);
      expect(seen).not.toHaveBeenCalled();
      watch.disconnect();
      serve(async () => Response.json({ instances: [], bots: [] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.textContent).toContain("Welcome to Wink");
      const asked = fetch.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
      expect(fetch).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the last check on open and asks for a fresh probe on retry and on focus", async () => {
    const host = await renderWith(500);
    const fetchMock = vi.mocked(fetch);
    const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    await act(async () => retry!.click());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/instances",
      "/api/instances?refresh=1",
      "/api/instances?refresh=1",
    ]);
  });
});

describe("first-run gate", () => {
  const claude = (authenticated: boolean | null) => ({ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
    snapshot: authenticated === null ? { state: "unavailable" } : { state: "available", authenticated }, models: { default: "", options: [] } });
  const setup = async (authenticated: boolean | null, locale: "en" | "ko" = "en") => {
    localStorage.setItem("omb-locale", locale);
    vi.stubGlobal("ogb", { platform: "win32" });
    const onDone = vi.fn();
    const host = await renderWith(200, onDone, { instances: [claude(authenticated)] });
    const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
    await act(async () => button(authenticated === null ? (locale === "en" ? "Connect an AI" : "AI를 연결하세요") : locale === "en" ? "Continue" : "계속")!.click());
    return { host, onDone, button };
  };

  it.each(["en", "ko"])("keeps initial focus on the welcome dialog through engine updates in %s", async (locale) => {
    localStorage.setItem("omb-locale", locale);
    vi.stubGlobal("ogb", { platform: "win32" });
    const host = await renderWith(200, vi.fn(), { instances: [claude(true)] });
    const dialog = host.querySelector('[role="dialog"]');
    expect(document.activeElement).toBe(dialog);
    expect(host.querySelector('[aria-pressed="true"]')?.getAttribute("lang")).toBe(locale);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(dialog);
  });

  it.each(["en", "ko"] as const)("grays Continue with no AI installed and offers Skip for now in %s", async (locale) => {
    const { button } = await setup(null, locale);
    expect(button(locale === "en" ? "Continue" : "계속")!.disabled).toBe(true);
    expect(button(locale === "en" ? "Skip for now" : "지금은 건너뛰기")!.disabled).toBe(false);
  });

  it("puts Skip for now in the footer row, left of Continue", async () => {
    const { host, button } = await setup(null);
    const row = button("Back")!.parentElement!;
    const open = button("Continue")!;
    const skip = button("Skip for now")!;
    expect(skip.parentElement).toBe(open.parentElement);
    expect(row.contains(skip)).toBe(true);
    expect(skip.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelectorAll("[data-engine-connect-panel] > div:last-child button")).toHaveLength(3);
  });

  it("grays Continue while Claude is installed but signed out", async () => {
    const { button } = await setup(false);
    expect(button("Continue")!.disabled).toBe(true);
    expect(button("Skip for now")).toBeDefined();
  });

  it.each([false, null] as const)("makes Continue live once one AI is signed in (was %s)", async (authenticated) => {
    const { host, onDone, button } = await setup(authenticated);
    expect(button("Continue")!.disabled).toBe(true);
    vi.mocked(fetch).mockImplementation(async () => Response.json({ instances: [claude(true)] }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(button("Continue")!.disabled).toBe(false);
    expect(button("Skip for now")).toBeUndefined();
    await act(async () => button("Continue")!.click());
    expect(host.textContent).toContain("You're all set");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("keeps a PC with a signed-in AI unchanged: Continue goes straight to the all-set step", async () => {
    const { host, onDone, button } = await setup(true);
    expect(host.textContent).toContain("You're all set");
    expect(button("Skip for now")).toBeUndefined();
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([null, false] as const)("opens the all-set step from Skip for now (signed in %s)", async (authenticated) => {
    const { host, onDone, button } = await setup(authenticated);
    await act(async () => button("Skip for now")!.click());
    expect(host.textContent).toContain("You're all set");
    await act(async () => button("Open Wink")!.click());
    expect(onDone).toHaveBeenCalledOnce();
  });
});
