import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { translate } from "./i18n.mjs";
import { nativePageLook } from "./skin-overlay.cjs";

import {
  BOOT_CONNECTING,
  BOOT_FAILED,
  BOOT_READY,
  buildConnectingPage,
  isConnectingPageUrl,
  isFailedBootPageUrl,
  isPackagedAppUrl,
  markFailedBootPage,
  shouldDeliverPackageInstall,
  shouldReloadPackagedWindow,
  shouldStartPackagedSmoke,
} from "./boot-page.mjs";

describe("packaged connecting page", () => {
  it("is a data URL that paints the skin color and connecting copy", () => {
    const href = buildConnectingPage({
      locale: "en",
      fontStack: "system-ui,sans-serif",
      backgroundColor: "#0a0a0b",
      message: "Connecting to Wink server…",
    });
    expect(href.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    const html = decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain('lang="en"');
    expect(html).toContain("#0a0a0b");
    expect(html).toContain("Connecting to Wink server…");
    expect(html).toContain("system-ui,sans-serif");
    expect(html).not.toContain("Couldn't start");
    expect(html).toContain('data-orbit-boot="connecting"');
    expect(html).toContain("#fcfcfc99");
    expect(isConnectingPageUrl(href)).toBe(true);
    expect(isFailedBootPageUrl(href)).toBe(false);
  });

  it("uses the supplied ink on a light ground instead of Midnight white", () => {
    const href = buildConnectingPage({
      locale: "en",
      fontStack: "system-ui,sans-serif",
      backgroundColor: "#e9e9e9",
      color: "#575757",
      message: "Connecting to Wink server…",
    });
    const html = decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain("#e9e9e9");
    expect(html).toContain("#575757");
    expect(html).not.toContain("#fcfcfc99");
  });
  it("keeps the packaged connecting URL compact with the bundled skin font", () => {
    const look = nativePageLook("github-dimmed", "'Geist', sans-serif");
    const href = buildConnectingPage({ locale: "en", fontStack: look.font, style: look.style, backgroundColor: look.color, color: look.symbolColor, message: "Connecting…" });
    const html = decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    expect(href.length).toBeLessThan(2048);
    expect(html).toContain("url(wink-font://bundle/Geist-Variable.woff2)");
    expect(html).toContain(`${look.style}<body `);
  });

  it("puts the Wink logo before the connecting words, and only where it is asked for", () => {
    const page = { locale: "en", fontStack: "sans-serif", backgroundColor: "#22272e", message: "Connecting to Wink server…" };
    const html = (href) => decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    const look = nativePageLook("github-dimmed", "'Geist', sans-serif");
    const marked = buildConnectingPage({ ...page, fontStack: look.font, style: look.style, mark: true, captionInset: 32 });
    expect(html(marked)).toMatch(/<svg [^>]*aria-hidden="true">.*<\/svg>Connecting to Wink server…<\/p>/);
    expect(marked.length).toBeLessThan(2048);
    expect(html(buildConnectingPage(page))).not.toContain("<svg");
  });

  it("draws its text in a layer of its own, so a maximized window need not draw it again", () => {
    const href = buildConnectingPage({ locale: "en", fontStack: "sans-serif", backgroundColor: "#22272e", message: "Connecting…" });
    const html = decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    // Text in the page's own layer is redrawn in tiles as wide as the window, and a late one shows as a white strip.
    expect(html).toMatch(/<div style="[^"]*will-change:transform">\s*<p [^>]*>Connecting…<\/p>/);
  });

  it("reserves a Windows caption drag strip when captionInset is set", () => {
    const href = buildConnectingPage({
      locale: "en",
      fontStack: "system-ui,sans-serif",
      backgroundColor: "#070707",
      color: "#b5b5b5",
      message: "Connecting…",
      captionInset: 32,
    });
    const html = decodeURIComponent(href.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain("padding-top:32px");
    expect(html).toContain("-webkit-app-region:drag");
    expect(html).toContain("height:32px");
  });
});

describe("the app page before React draws", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const cover = html.match(/<div id="root"><div id="connecting">(<svg .*<\/svg>)<span>(.*)<\/span><\/div><\/div>\s*<script>([\s\S]*?)<\/script>/);

  it("goes on with the connecting page's own mark and words", () => {
    const page = decodeURIComponent(buildConnectingPage({ locale: "en", message: translate("en", "packaged.connecting"), mark: true }));
    expect(page).toContain(`${cover[1]}${cover[2]}</p>`);
  });

  it("shows them in the desktop app only, in the app's language", () => {
    const open = (ogb, saved = null) => {
      const words = { textContent: cover[2] };
      const root = { dataset: {}, lang: "en" };
      vm.runInNewContext(cover[3], { ...(ogb && { ogb }), localStorage: { getItem: () => saved }, document: { documentElement: root, querySelector: () => words } });
      return { shown: root.dataset.desktop, lang: root.lang, words: words.textContent };
    };
    const pc = (tag, preference = "system") => ({ platform: "win32", getLocale: () => tag, getLocalePreference: () => preference });
    const en = { shown: "win32", lang: "en", words: translate("en", "packaged.connecting") };
    const ko = { shown: "win32", lang: "ko", words: translate("ko", "packaged.connecting") };
    expect(html).toMatch(/#connecting \{ display: none; \}\s*\[data-desktop\] #connecting \{/);
    expect(open(null).shown).toBeUndefined();
    expect(open(pc("en-US"))).toEqual(en);
    expect(open(pc("ko-KR"))).toEqual(ko);
    expect(open(pc("ko-KR"), "en")).toEqual(en);
    expect(open(pc("en-US"), "ko")).toEqual(ko);
    expect(open(pc("en-US", "ko"), "system")).toEqual(en);
  });
});

describe("the worker host's files", () => {
  it("are copied only once the first page has loaded", async () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const launchWorkerHost = vi.fn();
    const page = Promise.withResolvers();
    const launch = vm.runInNewContext(main.match(/createWorkerHostClient\(\{ launch: (.*?\)\)),/)[1], { firstPage: page.promise, launchWorkerHost });
    const launched = launch("input");
    await Promise.resolve();
    expect(launchWorkerHost).not.toHaveBeenCalled();
    page.resolve();
    await launched;
    expect(launchWorkerHost).toHaveBeenCalledWith("input");
  });
});

describe("packaged boot-phase URL policy", () => {
  const connecting = buildConnectingPage({
    locale: "en",
    fontStack: "system-ui",
    backgroundColor: "#111",
    message: "Connecting to Wink server…",
  });
  const failed = "data:text/html;charset=utf-8," + encodeURIComponent(markFailedBootPage('<html lang="en"><body>down</body>'));

  it("holds package-install until the real harness document loads", () => {
    expect(shouldDeliverPackageInstall(connecting)).toBe(false);
    expect(shouldDeliverPackageInstall(failed)).toBe(false);
    expect(shouldDeliverPackageInstall("http://127.0.0.1:8799/")).toBe(true);
    expect(shouldDeliverPackageInstall("http://127.0.0.1:8799/chat/abc")).toBe(true);
    expect(shouldDeliverPackageInstall("about:blank")).toBe(true);
  });

  it("starts smoke on the harness or the failed page, never the connecting page", () => {
    expect(shouldStartPackagedSmoke(connecting, 8799)).toBe(false);
    expect(shouldStartPackagedSmoke(failed, 8799)).toBe(true);
    expect(shouldStartPackagedSmoke("http://127.0.0.1:8799/", 8799)).toBe(true);
    expect(isFailedBootPageUrl(failed)).toBe(true);
  });

  it("does not reload a window that already shows the destination phase", () => {
    expect(shouldReloadPackagedWindow(connecting, 8799, BOOT_CONNECTING)).toBe(false);
    expect(shouldReloadPackagedWindow("http://127.0.0.1:8799/", 8799, BOOT_READY)).toBe(false);
    expect(shouldReloadPackagedWindow(failed, 8799, BOOT_FAILED)).toBe(false);
    expect(shouldReloadPackagedWindow(connecting, 8799, BOOT_READY)).toBe(true);
    expect(shouldReloadPackagedWindow(connecting, 8799, BOOT_FAILED)).toBe(true);
  });
});

describe("isPackagedAppUrl", () => {
  it("accepts only the loopback harness origin for this boot's port", () => {
    expect(isPackagedAppUrl("http://127.0.0.1:8799/", 8799)).toBe(true);
    expect(isPackagedAppUrl("http://127.0.0.1:8799", 8799)).toBe(true);
    expect(isPackagedAppUrl("http://127.0.0.1:18799/", 8799)).toBe(false);
    expect(isPackagedAppUrl("data:text/html,boot", 8799)).toBe(false);
    expect(isPackagedAppUrl("http://localhost:8799/", 8799)).toBe(false);
  });
});
