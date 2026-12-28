import { describe, expect, it } from "vitest";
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
