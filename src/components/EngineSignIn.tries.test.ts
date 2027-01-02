// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signInAs } from "@/lib/accounts";
import { I18nProvider } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

import { EngineSignIn } from "./EngineSetup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const FAILED = "Didn't finish. Try again.";
const signedOut: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: { default: "", options: [] }, install: { login: { args: ["login"], deviceArgs: ["login"] } },
};
type Row = Pick<InstanceInfo, "loginState" | "loginGeneration">;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false, addEventListener: () => {}, removeEventListener: () => {} } as unknown as MediaQueryList);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (row: Partial<InstanceInfo> = {}) => act(async () => root.render(createElement(I18nProvider, null, createElement(EngineSignIn, { instance: { ...signedOut, ...row } }))));
const press = (label: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
const button = () => [...host.querySelectorAll("button")].map((each) => each.textContent).join();

/** Each press gets the next number; `rows` is what the two-second look finds. */
function server(first: number, rows: () => Row = () => ({})) {
  let next = first;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => init?.method === "POST" ? json({ url: "https://auth.example/device", loginGeneration: next++ })
    : url === "/api/instances" ? json({ instances: [{ ...signedOut, ...rows() }] }) : json({})));
}

describe("a sign-in window follows its own try", () => {
  it("stays open when a late row still tells the end of the try before", async () => {
    server(2);
    await show({ loginState: "failed", loginGeneration: 1 });
    await press("Sign In");
    for (const loginState of ["failed", "cancelled"] as const) await show({ loginState, loginGeneration: 1 });
    expect(button()).toBe("Cancel");
    expect(host.textContent).not.toContain(FAILED);
    await show({ loginState: "failed", loginGeneration: 2 });
    expect(button()).toBe("Sign In");
    expect(host.textContent).toContain(FAILED);
  });

  it("stays open when the two-second look still finds the try before", async () => {
    const row: Row = { loginState: "failed", loginGeneration: 1 };
    server(2, () => row);
    await show({ ...row });
    await press("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(button()).toBe("Cancel");
    Object.assign(row, { loginGeneration: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(button()).toBe("Sign In");
  });

  it("gives Sign In back at once when a try after a Cancel ends before it showed as running", async () => {
    server(1);
    await show();
    await press("Sign In");
    await press("Cancel");
    await show({ loginState: "cancelled", loginGeneration: 1 });
    await press("Sign In");
    await show({ loginState: "cancelled", loginGeneration: 1 });
    expect(button()).toBe("Cancel");
    await show({ loginState: "failed", loginGeneration: 2 });
    expect(button()).toBe("Sign In");
    expect(host.textContent).toContain(FAILED);
  });

  it.each(["failed", "cancelled"] as const)("gives Sign In back when a second try %s before the press is answered", async (loginState) => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    await show({ loginState: "failed", loginGeneration: 1 });
    await press("Sign In");
    await show({ loginState, loginGeneration: 2 });
    await act(async () => answer(json({ loginGeneration: 2 })));
    expect(button()).toBe("Sign In");
    expect(host.textContent!.includes(FAILED)).toBe(loginState === "failed");
  });

  it("says nothing when a cancelled try ends as failed", async () => {
    server(1);
    await show();
    await press("Sign In");
    await press("Cancel");
    await show({ loginState: "failed", loginGeneration: 1 });
    expect(host.textContent).toBe("Sign In");
  });

  it.each([1, undefined])("keeps why a press was refused when another try ends (number %s)", async (loginGeneration) => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "Busy", code: "login-busy" }, 409)));
    await show();
    await press("Sign In");
    await show({ loginState: "cancelled", loginGeneration });
    expect(host.textContent).toContain("Finish or cancel the other sign-in first.");
  });

  it("follows a newer try that took its place, and ends with it", async () => {
    server(1);
    await show();
    await press("Sign In");
    await show({ loginState: "pending", loginGeneration: 1 });
    await show({ loginState: "pending", loginGeneration: 2 });
    await show({ loginState: "cancelled", loginGeneration: 1 });
    expect(button()).toBe("Cancel");
    await show({ loginState: "cancelled", loginGeneration: 2 });
    expect(button()).toBe("Sign In");
  });

  it("says one thing at a time when a press without an answer started it after all", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "No answer" }, 500)));
    await show();
    await press("Sign In");
    expect(host.textContent).toContain(FAILED);
    await show({ loginState: "pending", loginGeneration: 1 });
    expect(button()).toBe("Cancel");
    expect(host.textContent).toContain("Sign in with your browser");
    expect(host.textContent).not.toContain(FAILED);
    await show({ loginState: "failed", loginGeneration: 1 });
    expect(button()).toBe("Sign In");
    expect(host.textContent).toContain(FAILED);
    expect(host.textContent).not.toContain("Sign in with your browser");
  });

  it("gives Sign In back when Wink restarted and knows of no try", async () => {
    server(5);
    await show();
    await press("Sign In");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(button()).toBe("Sign In");
  });

  it("gets the Main account's number on its AI's row", () => {
    const main: InstanceInfo = { ...signedOut, instanceId: "main", accountOf: "claude", accountMain: true, loginState: "pending", loginGeneration: 4 };
    expect(signInAs([signedOut, main], signedOut)).toMatchObject({ instanceId: "main", loginState: "pending", loginGeneration: 4 });
  });
});
