// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const android = "Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  ["Chrome", android, true],
  ["Samsung Internet", android + " SamsungBrowser/28.0", true],
  ["Edge", android + " EdgA/140.0", true],
  ["desktop", "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36", false],
  ["app", android, false],
  ["installed", android, false],
  ["insecure", android, false],
  ["Kakao", android + " KAKAOTALK/11", false],
  ["Instagram", android + " Instagram 341", false],
  ["WebView", android.replace("K)", "K; wv)"), false],
] as const)("only takes a usable install prompt before chat starts in %s", async (name, agent, eligible) => {
  vi.resetModules();
  vi.stubGlobal("isSecureContext", name !== "insecure");
  vi.stubGlobal("ogb", name === "app" ? { platform: "win32" } : undefined);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent);
  const media = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => media(query === "(display-mode: standalone)" && name === "installed" ? "all" : query));
  const listeners = vi.spyOn(window, "addEventListener");
  try {
    await import("./notify");
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: vi.fn(), userChoice: Promise.resolve({ outcome: "accepted" }),
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(eligible);
    expect(event.prompt).not.toHaveBeenCalled();
    if (!eligible) expect(listeners.mock.calls.some(([type]) => type === "beforeinstallprompt")).toBe(false);
    if (eligible) {
      const saved = localStorage.length;
      window.dispatchEvent(new Event("appinstalled"));
      expect(localStorage.length, "saved before the tab can close").toBe(saved + 1);
    }
  } finally {
    for (const [type, fn, options] of listeners.mock.calls) window.removeEventListener(type, fn, options);
  }
});
