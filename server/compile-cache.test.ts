import { constants } from "node:module";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { enableHarnessCompileCache } from "./compile-cache.ts";

const { ENABLED, ALREADY_ENABLED, FAILED, DISABLED } = constants.compileCacheStatus;
const packaged = { OMB_PACKAGED: "1", OMB_USER_DATA: join("C:", "Users", "me", "AppData", "Roaming", "Wink") };

describe("harness compile cache", () => {
  it("is on in a packaged build, under userData", () => {
    const enable = vi.fn(() => ({ status: ENABLED }));
    expect(enableHarnessCompileCache(packaged, enable)).toBe(true);
    expect(enable).toHaveBeenCalledWith(join(packaged.OMB_USER_DATA, "compile-cache"));
    expect(enableHarnessCompileCache(packaged, () => ({ status: ALREADY_ENABLED }))).toBe(true);
  });

  it("stays off outside a packaged build", () => {
    const enable = vi.fn(() => ({ status: ENABLED }));
    expect(enableHarnessCompileCache({ OMB_USER_DATA: packaged.OMB_USER_DATA }, enable)).toBe(false);
    expect(enableHarnessCompileCache({ OMB_PACKAGED: "1" }, enable)).toBe(false);
    expect(enable).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => ({ status: FAILED })],
    ["is disabled", () => ({ status: DISABLED })],
    ["throws", () => { throw new Error("EACCES"); }],
  ])("leaves the boot alone when the cache %s", (_case, enable) => {
    expect(enableHarnessCompileCache(packaged, enable)).toBe(false);
  });

  it("leaves the boot alone when the runtime has no compile cache", () => {
    // SAFETY: null stands in for the missing API; undefined would select the real default.
    expect(enableHarnessCompileCache(packaged, null as never)).toBe(false);
  });
});
