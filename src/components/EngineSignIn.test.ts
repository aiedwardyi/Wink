import "./ProfileFields.test-dom.ts";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider, persistPreference } from "@/lib/i18n";
import { StoreProvider, type InstanceInfo } from "@/state/store";
import { EngineSignIn } from "./EngineSetup";
import { stubSetupFetch } from "./Onboarding.test-store";
import * as stats from "@/lib/usage-stats";
import { EngineRow as EngineRowView } from "./EnginesSettings";
import { ProviderRegistry } from "../../server/harness/registry.ts";
import { makeFakeDriver } from "../../server/testing/fake-driver.ts";
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";
import { engineSignInFlow } from "@/lib/devices-setup";
import { readFileSync } from "node:fs";

function EngineRow(props: ComponentProps<typeof EngineRowView>) {
  return createElement(StoreProvider, null, createElement(EngineRowView, props));
}

let root: Root | undefined;
let host: HTMLDivElement;
const capture = { url: "https://auth.example/device", code: "ABCD-EFGH" };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });

function instance(kind = "codex", partial: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: kind, driverKind: kind, displayName: kind,
    snapshot: { state: "available", authenticated: false },
    models: { default: "", options: [] }, cliDefault: kind,
    install: { login: { args: ["login"], deviceArgs: ["login", "--device-auth"] }, logout: ["logout"], signInCommand: `${kind} login`, docsUrl: "https://example.com/guide" },
    ...partial,
  };
}

async function render(element: ReactElement) {
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, element)));
}

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  applyLocale("en");
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  Object.assign(window, { ogb: undefined });
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

describe("engine sign-in row", () => {
  it.each(["claudeAgent", "codex"])("offers Sign In after an inconclusive %s registry probe", async (kind) => {
    const registry = new ProviderRegistry([makeFakeDriver({ kind }).driver]);
    try {
      await registry.load({ [kind]: { driver: kind } });
      registry.get(kind)!.snapshot = async () => ({ state: "available" });
      const [row] = await registry.describe();
      vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
      await render(createElement(EngineSignIn, { instance: instance(kind, { snapshot: row.snapshot }) }));
      expect(host.textContent).toBe("Sign In");
      await click("Sign In");
      expect(fetch).toHaveBeenCalledWith(`/api/instances/${kind}/sign-in`, expect.objectContaining({ method: "POST" }));
    } finally { await registry.disposeAll(); }
  });

  it("keeps Linux Gemini sign-in available after an unsupported authentication probe, with no terminal to paste in", async () => {
    Object.assign(window, { ogb: { platform: "linux", openEngineSignIn: vi.fn(async () => "opened") } });
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const row = instance("antigravityAgent", { instanceId: "antigravity", snapshot: { state: "available", authChecked: true } });
    await render(createElement(EngineRow, { instance: row }));
    expect(host.textContent).toContain("Sign In");
    await click("Sign In");
    expect(fetchMock).toHaveBeenCalledWith("/api/instances/antigravity/sign-in", expect.objectContaining({ method: "POST" }));
    expect(window.ogb!.openEngineSignIn).not.toHaveBeenCalled();
    expect(host.querySelector("code")).toBeNull();
  });

  it.each([
    ["checking", { state: "checking" }], ["unavailable", { state: "unavailable" }], ["signed in", { state: "available", authenticated: true }],
  ] as const)("keeps a waiting sign-in's link, code box and Cancel while its engine reads as %s", async (_, snapshot) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url.endsWith("/sign-in") ? { url: "https://auth.example/sign-in", inputGeneration: 7 } : { instances: [] })));
    const row = instance("antigravityAgent", { loginState: "pending", snapshot: { ...snapshot } });
    await render(createElement(EngineRow, { instance: row }));
    expect(host.querySelector("a")?.href).toBe("https://auth.example/sign-in");
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
    expect(host.textContent).toContain("Cancel");
  });

  it("keeps Windows Muse blank until its authentication probe answers", async () => {
    Object.assign(window, { ogb: { platform: "win32" } });
    const row = instance("museAgent", { snapshot: { state: "available" } });
    await render(createElement(EngineRow, { instance: row }));
    expect(host.textContent).not.toContain("Sign In");
    expect(host.textContent).not.toContain("Connected");
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineRow, { instance: { ...row, snapshot: { state: "available", authenticated: true } } }))));
    expect(host.querySelector("[data-engine-head]")!.textContent).toBe("museAgent");
    expect(host.querySelector("[data-account-row]")!.textContent).toBe("museAgentSign Out");
    expect(host.textContent).not.toContain("Sign In");
  });

  it.each(["claudeAgent", "codex", "grokAgent", "museAgent", "antigravityAgent"])("leaves the %s action empty until authentication is known", async (kind) => {
    const row = instance(kind, { snapshot: { state: "available" } });
    await render(createElement(EngineSignIn, { instance: row }));
    expect(host.textContent).toBe("");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: { ...row, snapshot: { state: "available", authenticated: true } } }))));
    expect(host.textContent).toBe("Connected");
  });

  it("keeps a refused start's error when cancelling another sign-in joined from a push", async () => {
    const result = vi.fn();
    const press = vi.spyOn(stats, "trackButton").mockReturnValue(result);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? new Response(JSON.stringify({ error: "Sign-in is busy", code: "login-busy" }), { status: 409 })
      : json({})));
    const row = instance("claudeAgent");
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    expect(result).toHaveBeenCalledWith("error");
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: { ...row, loginState: "pending" } }))));
    await click("Cancel");
    expect(press).toHaveBeenCalledExactlyOnceWith("engine-signin", row.instanceId);
    expect(result.mock.calls).toEqual([["error"]]);
  });

  it("cancels immediately and ignores pending pushes until a new sign-in", async () => {
    const result = vi.fn();
    const press = vi.spyOn(stats, "trackButton").mockReturnValue(result);
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn((_: string, init?: RequestInit) => init?.method === "DELETE"
      ? new Promise<Response>((resolve) => { finish = resolve; }) : Promise.resolve(json(capture)));
    vi.stubGlobal("fetch", fetchMock);
    const row = instance("claudeAgent");
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await click("Cancel");
    expect(press).toHaveBeenCalledWith("engine-signin", row.instanceId);
    expect(result).toHaveBeenLastCalledWith("cancelled");
    expect(host.textContent).toBe("Sign In");
    const push = async (loginState: InstanceInfo["loginState"]) => act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: { ...row, loginState } }))));
    await push("pending");
    expect(host.textContent).toBe("Sign In");
    await act(async () => finish(json({})));
    await push("pending");
    expect(host.textContent).toBe("Sign In");
    await push("cancelled");
    await act(async () => vi.advanceTimersByTimeAsync(7000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await click("Sign In");
    expect(host.textContent).toContain("Cancel");
  });

  describe("a sign-in that ends on the server", () => {
    const row = instance("claudeAgent");
    const push = (partial: Partial<InstanceInfo>) => act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: { ...row, ...partial } }))));

    it.each([["failed", "Didn't finish. Try again."], ["cancelled", ""]] as const)("gives Sign In back at once when it %s", async (loginState, words) => {
      vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
      await render(createElement(EngineSignIn, { instance: row }));
      for (const _press of [1, 2]) {
        await click("Sign In");
        await push({ loginState: "pending" });
        expect(host.textContent).toContain("Cancel");
        await push({ loginState });
        expect(host.textContent).not.toContain("Cancel");
        expect(host.textContent).toContain("Sign In");
        expect(host.textContent).toContain(words);
      }
    });

    it.each(["failed", "cancelled"] as const)("gives Sign In back when it %s while its AI is still being checked", async (loginState) => {
      vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
      await render(createElement(EngineSignIn, { instance: row }));
      await click("Sign In");
      await push({ loginState: "pending" });
      await push({ loginState, snapshot: { state: "checking" } });
      await push({ loginState });
      expect(host.textContent).not.toContain("Cancel");
      expect(host.textContent).toContain("Sign In");
    });

    it.each([undefined, "failed", "cancelled"] as const)("gives Sign In back when it ends before it showed as running, after %s", async (before) => {
      vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
      await render(createElement(EngineSignIn, { instance: { ...row, loginState: before } }));
      await click("Sign In");
      expect(host.textContent).toContain("Cancel");
      await push({ loginState: "failed" });
      expect(host.textContent).not.toContain("Cancel");
      expect(host.textContent).toContain("Didn't finish. Try again.");
    });

    it("gives Sign In back when its end arrives before the answer to the press", async () => {
      let answer!: (response: Response) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
      await render(createElement(EngineSignIn, { instance: row }));
      await click("Sign In");
      await push({ loginState: "failed" });
      await act(async () => answer(json(capture)));
      expect(host.textContent).not.toContain("Cancel");
      expect(host.textContent).toContain("Didn't finish. Try again.");
    });

    it("keeps a new one open when the one cancelled just before it ends late", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
      await render(createElement(EngineSignIn, { instance: row }));
      await click("Sign In");
      await click("Cancel");
      await click("Sign In");
      await push({ loginState: "cancelled" });
      expect(host.textContent).toContain("Cancel");
    });

    it("keeps the new one open when the one before it ends", async () => {
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "DELETE"
        ? new Response(JSON.stringify({ error: "Started elsewhere", code: "sign-in-elsewhere" }), { status: 403 }) : json(capture)));
      await render(createElement(EngineSignIn, { instance: { ...row, loginState: "pending" } }));
      await click("Cancel");
      await click("Sign In");
      await push({ loginState: "cancelled" });
      expect(host.textContent).toContain("Cancel");
      await push({ loginState: "pending" });
      expect(host.textContent).toContain("Cancel");
    });
  });

  it.each(["en", "ko"] as const)("uses the same browser-code hint in shared sign-in surfaces in %s", async (locale) => {
    vi.stubGlobal("localStorage", window.localStorage);
    persistPreference(locale);
    vi.stubGlobal("fetch", vi.fn(async () => json({ state: "pending", url: "https://example.com/login", inputGeneration: 1 })));
    await render(createElement(EngineSignIn, { instance: instance("claudeAgent", { loginState: "pending" }) }));
    expect(host.querySelector("input")?.placeholder).toBe(locale === "en" ? "Paste the code here" : "여기에 코드를 붙여넣으세요");
    expect(host.textContent).toContain(locale === "en" ? "Sign in with your browser" : "브라우저로 로그인하세요");
    persistPreference("en");
  });

  it("keeps stopped credentials actionable until the account is ready", async () => {
    const row = instance("claudeAgent", { accountState: "stopped", snapshot: { state: "available", authenticated: true } });
    const fetchMock = vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, loginState: "pending" }] } : capture));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: row }));
    expect(host.textContent).toBe("Sign In");
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toContain(capture.code);
    expect(host.textContent).not.toContain("Connected");
    fetchMock.mockImplementation(async () => json({ instances: [{ ...row, accountState: "ready" }] }));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toBe("Connected");
  });

  it("runs desktop login without opening a second browser, then cancels", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json(capture));
    vi.stubGlobal("fetch", fetchMock);
    const open = vi.spyOn(window, "open");
    await render(createElement(EngineSignIn, { instance: instance() }));
    await click("Sign In");
    expect(fetchMock.mock.calls[0]).toEqual(["/api/instances/codex/sign-in", expect.objectContaining({ method: "POST", body: '{"device":false}' })]);
    expect(host.textContent).toContain("Enter this code in your browser");
    expect(host.textContent).toContain(capture.code);
    expect(host.querySelector("a")?.href).toBe(capture.url);
    expect(host.querySelector("a")?.textContent).toBe("Open Again");
    expect(open).not.toHaveBeenCalled();
    await click("Cancel");
    expect(fetchMock.mock.calls.at(-1)).toEqual(["/api/instances/codex/sign-in", expect.objectContaining({ method: "DELETE" })]);
    expect(host.textContent).toBe("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refreshes every two seconds only while waiting and connects automatically", async () => {
    const row = instance();
    const fetchMock = vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, snapshot: { state: "available", authenticated: true } }] } : capture));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(1999));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(host.textContent).toBe("Connected");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resets the pending flow and stops polling when switching engines", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json(capture));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance() }));
    await click("Sign In");
    expect(host.textContent).toContain(capture.code);
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: instance("grokAgent") }))));
    expect(host.textContent).toBe("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await click("Sign In");
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/instances/grokAgent/sign-in");
  });

  it("clears a failed flow when switching engines", async () => {
    await render(createElement(EngineSignIn, { instance: instance("codex", { loginState: "failed" }) }));
    expect(host.textContent).toContain("Didn't finish");
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: instance("grokAgent") }))));
    expect(host.textContent).toBe("Sign In");
  });

  it("ignores the previous engine's late start response after switching", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => init?.method === "POST"
      ? new Promise<Response>((resolve) => { finish = resolve; }) : Promise.resolve(json({ state: "pending" }))));
    await render(createElement(EngineSignIn, { instance: instance() }));
    await click("Sign In");
    await act(async () => root!.render(createElement(I18nProvider, null,
      createElement(EngineSignIn, { instance: instance("grokAgent", { loginState: "pending" }) }))));
    await act(async () => finish(json(capture)));
    expect(host.querySelector("code, a")).toBeNull();
    expect(host.textContent).toContain("Cancel");
  });

  it.each(["codex", "grokAgent", "museAgent"])("uses the phone device flow for %s", async (kind) => {
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json(capture));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance(kind) }));
    await click("Sign In");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ body: '{"device":true}' });
    expect(host.textContent).toContain(capture.code);
    expect(host.textContent).toContain("Enter this code in your browser");
    expect(host.querySelector("a")?.textContent).toBe("Open Link");
  });

  it("offers Open Link when desktop Muse opened nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(capture)));
    await render(createElement(EngineSignIn, { instance: instance("museAgent", { install: { login: { args: ["login"], deviceArgs: ["login"] } } }) }));
    await click("Sign In");
    expect(host.querySelector("a")?.textContent).toBe("Open Link");
    expect(host.textContent).toContain("Enter this code in your browser");
  });

  it.each(["claudeAgent", "antigravityAgent"])("signs %s in from a phone with its link and a pasted code", async (kind) => {
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ url: "https://auth.example/sign-in", inputGeneration: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    const { install } = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!;
    await render(createElement(EngineSignIn, { instance: instance(kind, { install }) }));
    expect(host.querySelector("[data-computer-only]")).toBeNull();
    await click("Sign In");
    expect(fetchMock.mock.calls[0]).toEqual([`/api/instances/${kind}/sign-in`, expect.objectContaining({ method: "POST", body: '{"device":true}' })]);
    expect(host.querySelector("a")?.textContent).toBe("Open Link");
    expect(host.querySelector("a")?.href).toBe("https://auth.example/sign-in");
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect([...input.classList]).toEqual(expect.arrayContaining(["text-[12px]", "max-md:text-[16px]"]));
    await act(async () => {
      input.value = " returned-code#state ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    fetchMock.mockImplementation(async () => json({}));
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/accounts/${kind}/sign-in/code`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ code: "returned-code#state", generation: 3 }),
    }));
    expect(host.textContent).not.toContain("returned-code#state");
  });

  it("signs agy in from the server without opening a terminal and polls until connected", async () => {
    const openEngineSignIn = vi.fn(async () => "running" as const);
    Object.assign(window, { ogb: { platform: "win32", openEngineSignIn } });
    const row = instance("antigravityAgent", { install: { signInCommand: "agy" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, snapshot: { state: "available", authenticated: true } }] } : {})));
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    expect(fetch).toHaveBeenCalledWith("/api/instances/antigravityAgent/sign-in", expect.objectContaining({ method: "POST" }));
    expect(openEngineSignIn).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Sign in with your browser");
    expect(host.querySelector("code")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toBe("Connected");
  });

  it("shows retry when the server reports failure or timeout", async () => {
    const row = instance();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, loginState: "failed" }] } : capture)));
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toContain("Didn't finish. Try again.");
    expect(host.textContent).toContain("Sign In");
    expect(host.textContent).not.toContain(capture.code);
  });

  it.each([
    ["complete", false],
    ["failed", true],
    [undefined, true],
  ] as const)("tells a finished sign-in on a free Claude account from one that ended early (%s)", async (loginState, unfinished) => {
    const row = instance("claudeAgent");
    const free = { ...row, loginState, snapshot: { state: "available", authenticated: true, account: "me@example.test", reason: "inactive_subscription" } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [free] } : capture)));
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent?.includes("Didn't finish")).toBe(unfinished);
    expect(host.textContent).toContain("Sign In");
  });

  it("never shows Didn't finish when sign-in completed while the follow-up check is still inconclusive", async () => {
    const row = instance("claudeAgent");
    const pendingAuth = { ...row, loginState: "complete" as const, snapshot: { state: "available" as const, authenticated: undefined } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [pendingAuth] } : capture)));
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).not.toContain("Didn't finish");
  });

  it.each([
    ["update_offline", "Gemini needs an update to sign in, and there's no internet connection. Connect and try again."],
    ["update_failed", "Gemini needs an update to sign in, and it didn't install. Let running Gemini chats finish, then try again."],
  ])("says in plain words why Gemini on an old agy could not sign in (%s)", async (loginError, words) => {
    const row = instance("antigravityAgent");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, loginState: "failed", loginError }] } : {})));
    await render(createElement(EngineSignIn, { instance: row }));
    await click("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toContain(words);
    expect(host.textContent).not.toContain("Didn't finish");
    expect(host.textContent).toContain("Sign In");
  });

  it.each([
    ["code_refused", "That code didn't work. Sign in again for a new one.", "이 코드로는 로그인할 수 없어요. 다시 로그인해서 새 코드를 받으세요."],
    ["unreachable", "Can't reach the sign-in page. Check your connection and try again.", "로그인 페이지에 연결할 수 없어요. 인터넷 연결을 확인하고 다시 시도하세요."],
  ])("says why a started sign-in ended (%s)", async (loginError, en, ko) => {
    vi.stubGlobal("localStorage", window.localStorage);
    const row = instance();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/instances" ? { instances: [{ ...row, loginState: "failed", loginError }] } : {})));
    for (const [locale, press, words] of [["ko", "로그인", ko], ["en", "Sign In", en]] as const) {
      persistPreference(locale);
      await render(createElement(EngineSignIn, { instance: row }));
      await click(press);
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(host.textContent).toContain(words);
      await act(async () => root!.unmount());
    }
  });

  it("shows why sign-in could not start and leaves the other sign-in running", async () => {
    const reasons = [
      ["login-busy", "Finish or cancel the other sign-in first.", "다른 로그인을 먼저 끝내거나 취소하세요."],
      ["account-busy", "Finish this account's work first.", "이 계정의 작업이 끝나면 로그인하세요."],
      ["helper-open", "A Gemini helper is still open. Close it in Workers first.", "Gemini 작업자가 아직 열려 있어요. 작업자에서 먼저 닫아 주세요."],
      ["host-unknown", "Wink can't reach its workers right now, so it can't sign in yet. Try again in a minute.", "지금은 작업자에 연결할 수 없어서 아직 로그인할 수 없어요. 1분 뒤에 다시 해 보세요."],
      [undefined, "Didn't finish. Try again.", "완료되지 않았어요. 다시 시도하세요."],
    ] as const;
    vi.stubGlobal("localStorage", window.localStorage);
    for (const locale of ["en", "ko"] as const) {
      persistPreference(locale);
      for (const [code, en, ko] of reasons) {
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
          ? new Response(JSON.stringify({ error: "Sign-in is busy", ...code && { code } }), { status: 409 }) : json({}));
        vi.stubGlobal("fetch", fetchMock);
        await render(createElement(EngineSignIn, { instance: instance("antigravityAgent", { displayName: "Gemini (Antigravity)" }) }));
        await click(locale === "en" ? "Sign In" : "로그인");
        expect(host.textContent, code).toContain(locale === "en" ? en : ko);
        expect(host.textContent).not.toContain("Sign-in is busy");
        // the wrap marker stays so the card puts the reason under the title on narrow screens
        expect(host.querySelector("[data-sign-in-open]"), code).not.toBeNull();
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"), code).toEqual([]);
        await act(async () => root!.unmount());
      }
    }
    persistPreference("en");
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST" ? Promise.reject(new TypeError("Failed to fetch")) : json({}));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance("claudeAgent") }));
    await click("Sign In");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"), "no answer: cancel the half-started sign-in").toHaveLength(1);
  });

  it("keeps a still-authenticated engine signed in after failed sign-out without polling", async () => {
    const row = instance("museAgent", { snapshot: { state: "available", authenticated: true } });
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/sign-out")
      ? new Response(JSON.stringify({ error: "Sign-out failed" }), { status: 502 })
      : json({ instances: [row], candidates: [] }));
    stubSetupFetch(fetchMock);
    await render(createElement(EngineRow, { instance: row }));
    await click("Sign Out");
    expect([...host.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Sign Out"]);
    expect(host.textContent).toContain("Couldn't sign out");
    const calls = fetchMock.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("ignores a late start response after cancellation", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((_: string, init: RequestInit) => init.method === "POST" ? new Promise<Response>((resolve) => { finish = resolve; }) : Promise.resolve(json({}))));
    await render(createElement(EngineSignIn, { instance: instance() }));
    await click("Sign In");
    await click("Cancel");
    await act(async () => finish(json(capture)));
    expect(host.textContent).toBe("Sign In");
  });

  it("signs out from the connected row with no path or terminal controls", async () => {
    let signedOut = false;
    const row = instance("codex", { snapshot: { state: "available", authenticated: true } });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/sign-out")) signedOut = true;
      return json(/^\/api\/instances(\?|$)/.test(url) ? { instances: [{ ...row, snapshot: { state: "available", authenticated: !signedOut } }] } : {});
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineRow, { instance: row }));
    expect(host.querySelector("[data-engine-head]")!.textContent).toBe("codex");
    expect(host.querySelector("[data-account-row]")!.textContent).toBe("codexSign Out");
    expect(host.querySelector("input, select, code, a")).toBeNull();
    await click("Sign Out");
    expect(fetchMock).toHaveBeenCalledWith("/api/instances/codex/sign-out", expect.objectContaining({ method: "POST", body: '{"login":""}' }));
    expect(host.textContent).toContain("Sign In");
    expect(host.textContent).not.toContain("Connected");
  });

  it("offers only Sign In for a signed-out engine", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ candidates: [] })));
    await render(createElement(EngineRow, { instance: instance() }));
    expect([...host.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Sign In"]);
    expect(host.textContent).not.toContain("codex login");
    expect(host.querySelector("input, select, code, a")).toBeNull();
  });

  it("never offers agy sign-out", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ candidates: [] })));
    await render(createElement(EngineRow, { instance: instance("antigravityAgent", { snapshot: { state: "available", authenticated: true }, install: { signInCommand: "agy" } }) }));
    expect(host.querySelector("[data-engine-head]")!.textContent).toBe("antigravityAgent");
    expect(host.querySelector("[data-account-row]")!.textContent).toBe("antigravityAgentConnected");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("sign-in from a phone or another PC's window", () => {
  const ENGINES = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"] as const;
  const install = (kind: string) => BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!.install;
  function surface(name: "phone" | "PC window" | "this PC") {
    // SAFETY: the phone check reads only `matches`.
    vi.mocked(window.matchMedia).mockReturnValue({ matches: name === "phone" } as MediaQueryList);
    if (name !== "this PC") vi.stubGlobal("location", new URL("https://home.tail1234.ts.net/"));
  }

  it.each(["phone", "PC window", "this PC"] as const)("decides Sign In and Add Account the same way on %s", (name) => {
    surface(name);
    const elsewhere = name !== "this PC";
    for (const kind of ENGINES) {
      const login = install(kind)!.login;
      expect(engineSignInFlow(login), kind).toEqual({ device: elsewhere, computerOnly: false, deviceFlow: elsewhere || kind === "museAgent" });
      expect(engineSignInFlow(login, true).device, kind).toBe(elsewhere || !login?.deviceEnv);
      Object.assign(window, { ogb: { platform: "win32" } });
      expect(engineSignInFlow(login, true).device, kind).toBe(false);
      Object.assign(window, { ogb: undefined });
    }
  });

  it("leaves the code-flow decision to engineSignInFlow in both sign-in surfaces", () => {
    for (const name of ["EngineSetup.tsx", "AccountConnections.tsx"]) {
      const source = readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
      expect(source, name).not.toMatch(/\bisPhone\(|deviceEnv|deviceArgs\.(?:length|every|join)/);
    }
  });

  it.each(ENGINES.flatMap((kind) => [["phone", kind], ["PC window", kind]] as const))("signs %s in with the code flow for %s", async (name, kind) => {
    surface(name);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ url: "https://auth.example/sign-in", inputGeneration: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance(kind, { install: install(kind) }) }));
    expect(host.querySelector("[data-computer-only]")).toBeNull();
    await click("Sign In");
    expect(fetchMock.mock.calls[0]).toEqual([`/api/instances/${kind}/sign-in`, expect.objectContaining({ method: "POST", body: '{"device":true}' })]);
    expect(host.querySelector("a")?.textContent).toBe("Open Link");
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
  });

  it.each(["claudeAgent", "antigravityAgent"])("keeps the browser login for %s in a browser on this PC", async (kind) => {
    surface("this PC");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ url: "https://auth.example/sign-in" }));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance(kind, { install: install(kind) }) }));
    await click("Sign In");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ body: '{"device":false}' });
  });

  it.each(ENGINES.flatMap((kind) => [["phone", kind], ["PC window", kind]] as const))("offers a %s Sign In over a browser-mode %s sign-in pending on the PC", async (name, kind) => {
    surface(name);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ url: "https://auth.example/sign-in", inputGeneration: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance(kind, { install: install(kind), loginState: "pending", loginOpensBrowser: true }) }));
    expect(host.textContent).not.toContain("Sign in with your browser");
    await click("Sign In");
    expect(fetchMock.mock.calls[0]).toEqual([`/api/instances/${kind}/sign-in`, expect.objectContaining({ method: "POST", body: '{"device":true}' })]);
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("keeps following a browser-mode sign-in in a browser on this PC", async () => {
    surface("this PC");
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    await render(createElement(EngineSignIn, { instance: instance("antigravityAgent", { install: install("antigravityAgent"), loginState: "pending", loginOpensBrowser: true }) }));
    expect(host.textContent).toContain("Cancel");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Sign In")).toBe(false);
  });
});

describe("a sign-in started on another device or tab", () => {
  const elsewhere = () => new Response(JSON.stringify({ error: "This sign-in was started on another device", code: "sign-in-elsewhere" }), { status: 403, headers: { "content-type": "application/json" } });

  it.each(["Cancel", "code"] as const)("offers plain Sign In when its %s is refused, and that Sign In takes it over", async (action) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => init?.method === "DELETE" || url.endsWith("/sign-in/code") ? elsewhere()
      : !init?.method ? json({ state: "pending", url: "https://auth.example/theirs", inputGeneration: 3 })
      : json({ url: "https://auth.example/mine", inputGeneration: 4 }));
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(EngineSignIn, { instance: instance("claudeAgent", { loginState: "pending" }) }));
    if (action === "Cancel") await click("Cancel");
    else {
      const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => {
        input.value = "their-code";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    }
    expect(host.textContent).toBe("Sign In");
    await click("Sign In");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/instances/claudeAgent/sign-in", expect.objectContaining({ method: "POST" }));
    expect(host.querySelector("a")?.href).toBe("https://auth.example/mine");
  });
});
