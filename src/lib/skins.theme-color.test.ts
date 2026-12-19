// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySkin, readSkin } from "./skins";

const styles = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");

describe("phone status bar", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const gray = styles.match(/\[data-skin="terminal-gray"\]\s*\{[^}]*\}/)?.[0] ?? "";
    document.head.innerHTML = `<meta name="theme-color" content="#121316" /><style>:root { --color-app: #121316; } [data-skin="wink-day"] { --color-app: #eeebf7; } ${gray}</style>`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.head.innerHTML = "";
    delete document.documentElement.dataset.skin;
    delete document.documentElement.dataset.readableMessages;
    localStorage.clear();
  });

  it("takes the active theme's app colour, and goes back with the theme", () => {
    const bar = () => document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content;
    applySkin("wink-day");
    expect(bar()).toBe("#eeebf7");
    applySkin("terminal-gray");
    expect(bar()).toBe("#22272e");
    applySkin("precision");
    expect(bar()).toBe("#121316");
  });

  it("restores the dark status bar for a saved Event Horizon chat", () => {
    document.head.querySelector("style")!.textContent += ' [data-skin="event-horizon"] { --color-app: #080710; }';
    localStorage.setItem("omb-skin", "event-horizon");
    applySkin(readSkin());
    expect(document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe("#080710");
  });
});
