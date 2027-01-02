import { describe, expect, it } from "vitest";

import { missingStaticResponse, staticName } from "./static-fallback.ts";

describe("missingStaticResponse", () => {
  it("answers a missing chunk with a no-store 404, never a cacheable stand-in script", () => {
    const res = missingStaticResponse("/assets/RemoteTerminalView-OLDHASH0.js");
    expect(res).toEqual({ status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" }, body: "not found" });
  });

  it("answers any other missing asset with 404", () => {
    expect(missingStaticResponse("/assets/SettingsModal-OLDHASH0.css")?.status).toBe(404);
    expect(missingStaticResponse("/assets/font.woff2")?.status).toBe(404);
  });

  it("keeps the app shell for every non-asset path", () => {
    expect(missingStaticResponse("/")).toBeNull();
    expect(missingStaticResponse("/remote")).toBeNull();
    expect(missingStaticResponse("/settings.js")).toBeNull();
  });
});

describe("staticName", () => {
  it.each(["/guest.html", "/Guest.html", "/GUEST.HTML", "/.../guest.html", "/..../guest.html", "/g..uest.html", "/guest...html", "/guest.html.", "/guest.html/", "/guest.html::$DATA", "/GUEST~1.HTM"])("never names the guests' page: %s", (path) => {
    expect(staticName(path)).toBe("/index.html");
  });

  it("keeps the pair page behind its own page policy on Windows", () => {
    expect(staticName("/Pair.html")).toBe("/index.html");
  });

  it("names every other file as the path does", () => {
    for (const path of ["/index.html", "/guest", "/guests.html", "/assets/guest-B1a2c3d4.js", "/favicon.ico"]) expect(staticName(path)).toBe(path);
    expect(staticName("/")).toBe("/index.html");
    expect(staticName("/assets/../../config.json")).toBe("/assets///config.json");
  });
});
