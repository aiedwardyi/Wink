import { describe, expect, it } from "vitest";
import { checkOldBrowsers, oldBrowserHits } from "./check-old-browsers.mjs";

const check = (source) => oldBrowserHits("src/fixture.ts", source).map((hit) => hit.name);

describe("old browser gate", () => {
  it.each([
    ["URL.parse", "const url = URL.parse(href);"],
    ["URL.canParse", "if (window.URL.canParse(href)) open(href);"],
    ["AbortSignal.any", "fetch(url, { signal: AbortSignal.any([a, b]) });"],
    ["checkVisibility", "function focus() { if (input.checkVisibility()) input.focus(); }"],
    ["requestIdleCallback", "const wait = () => { window.requestIdleCallback(run); };"],
    ["URLSearchParams.size", "const query = new URLSearchParams(); const path = query.size ? `?${query}` : '';"],
    ["URLSearchParams.size", "if (url.searchParams.size) go();"],
  ])("rejects %s: %s", (name, source) => {
    expect(check(source)).toEqual([name]);
  });

  it.each([
    "try { return new URL(href); } catch { return null; }",
    "if (input.checkVisibility?.() === false) return;",
    "const idle = () => { if (window.requestIdleCallback) window.requestIdleCallback(run); };",
    "const idle = () => { if (!window.requestIdleCallback) return; later(() => window.requestIdleCallback(run)); };",
    "const seen = new Set(); if (seen.size) go(); JSON.parse(text);",
  ])("accepts %s", (source) => {
    expect(check(source)).toEqual([]);
  });

  it("names the file, the line and what to use instead", () => {
    expect(checkOldBrowsers(["src/a.ts"], () => "\nURL.parse(href);")).toEqual([
      "src/a.ts:2: URL.parse is missing in Safari 16.4 or Chrome 111, which Wink still runs in; use new URL() in a try",
    ]);
  });

  it("accepts the repository", () => {
    expect(checkOldBrowsers()).toEqual([]);
  });
});
