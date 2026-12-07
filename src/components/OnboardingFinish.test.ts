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
beforeEach(() => {
  vi.clearAllMocks();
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

// The app turns stats on as setup closes (App.stats-on.test.ts), the same for every way out.
it("closes setup with no box to untick and leaves stats to the app", async () => {
  await finish();
  expect(request).not.toHaveBeenCalled();
  expect(usageStatsSwitched).not.toHaveBeenCalled();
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
