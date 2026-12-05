// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { trackOnboard, usageStatsSwitched } from "@/lib/usage-stats";
import { OnboardingFinish } from "./OnboardingFinish";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/state/store", () => ({ api: request }));
vi.mock("@/lib/usage-stats", async (original) => ({ ...(await original<typeof import("@/lib/usage-stats")>()), trackOnboard: vi.fn(), usageStatsSwitched: vi.fn() }));
let saved: { enabled: boolean; chosen: boolean };
beforeEach(() => {
  vi.clearAllMocks();
  request.mockImplementation(async (_path: string, init?: RequestInit) => {
    const { enabled, ifUnchosen } = JSON.parse(String(init?.body)) as { enabled: boolean; ifUnchosen?: boolean };
    if (ifUnchosen && saved.chosen) return { enabled: saved.enabled, capture: saved.enabled, period: 7 };
    return { enabled, capture: enabled, period: 7 };
  });
});

async function finish() {
  const done = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(OnboardingFinish, { onDone: done }))));
    expect(host.querySelector("input")).toBeNull();
    expect(host.textContent).not.toContain("Never sends chats, files, or names.");
    expect(request).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector("button")!.click();
      await new Promise((settle) => setTimeout(settle));
    });
    expect(trackOnboard).toHaveBeenCalledWith("finish");
    expect(done).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
}

it.each([
  ["fresh install", { enabled: false, chosen: false }],
  ["crash reports on, stats never answered", { enabled: true, chosen: false }],
  ["saved On", { enabled: true, chosen: true }],
])("turns stats on with no box to untick (%s)", async (_case, choice) => {
  saved = choice;
  await finish();
  expect(request.mock.calls).toEqual([["/api/analytics", { method: "PUT", body: JSON.stringify({ enabled: true, ifUnchosen: true }) }]]);
  expect(vi.mocked(usageStatsSwitched).mock.calls).toEqual([[true, 7]]);
});

it("ends the card with Star on GitHub below the footer line, with no glow behind the icon", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(OnboardingFinish, { onDone: vi.fn() }))));
  try {
    expect(host.querySelector('[class*="blur"]')).toBeNull();
    const footer = host.querySelector("a")!.parentElement!;
    expect(footer).toBe(host.firstElementChild!.lastElementChild);
    expect(footer.classList).toContain("border-t");
    expect(footer.previousElementSibling!.contains(host.querySelector("button"))).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps an Off saved on this PC when setup runs again", async () => {
  saved = { enabled: false, chosen: true };
  await finish();
  expect(request.mock.calls).toEqual([["/api/analytics", { method: "PUT", body: JSON.stringify({ enabled: true, ifUnchosen: true }) }]]);
  expect(vi.mocked(usageStatsSwitched).mock.calls).toEqual([[false, 7]]);
});
