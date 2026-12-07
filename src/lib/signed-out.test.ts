import { readFileSync } from "node:fs";

import { afterEach, expect, it, vi } from "vitest";

import { FACE_CACHE } from "./avatar-keep";
import { leaveSignedOut } from "./signed-out";

afterEach(() => vi.unstubAllGlobals());

it("deletes the kept pictures even when the sign-in page cannot be reached", async () => {
  const deleted: string[] = [];
  vi.stubGlobal("caches", { delete: async (name: string) => (deleted.push(name), true) });
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new TypeError("Failed to fetch");
  }));
  await leaveSignedOut();
  expect(deleted).toEqual([FACE_CACHE]);
});

it("deletes the cache the service worker keeps them in", () => {
  expect(readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")).toContain(`const FACE_CACHE = "${FACE_CACHE}";`);
});
