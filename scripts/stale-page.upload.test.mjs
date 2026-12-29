import { describe, expect, it, vi } from "vitest";

import { missingStaticResponse } from "../server/static-fallback.ts";
import { holdReload, workHeld } from "../src/lib/reload-hold.ts";

describe("a page left open over an update", () => {
  it("leaves a live upload alone when a lazy view gets the server's missing module", async () => {
    const upload = Promise.withResolvers();
    const held = holdReload(upload.promise);
    const reload = vi.fn();
    const storage = new Map();
    const sessionStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
    const reply = missingStaticResponse("/assets/SettingsModal-OLDHASH0.js");
    try {
      expect(workHeld()).toBe(true);
      if (reply?.status === 200) {
        const load = new (Object.getPrototypeOf(async () => {}).constructor)("sessionStorage", "location", reply.body);
        void load(sessionStorage, { reload }).catch(() => {});
        await Promise.resolve();
      }
      expect(reload).not.toHaveBeenCalled();
    } finally {
      upload.resolve();
      await held;
    }
  });
});
