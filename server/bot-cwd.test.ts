import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { testHome } from "./testing/test-home.ts";

import { validateBotCwd } from "./bot-cwd.ts";

const dir = mkdtempSync(join(tmpdir(), "omb-cwd-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("validateBotCwd", () => {
  it("accepts an existing absolute directory", () => {
    expect(validateBotCwd(dir)).toEqual({ ok: true, cwd: dir });
  });

  it("treats null and empty as clearing the folder", () => {
    expect(validateBotCwd(null)).toEqual({ ok: true, cwd: null });
    expect(validateBotCwd("")).toEqual({ ok: true, cwd: null });
    expect(validateBotCwd("   ")).toEqual({ ok: true, cwd: null });
  });

  it.each(['""', "''", "' '", ' "  " '])("refuses %j, which names no folder, instead of clearing it", (input) => {
    expect(validateBotCwd(input)).toEqual({ ok: false, code: "NOT_ABSOLUTE", error: expect.stringMatching(/absolute/) });
  });

  it("expands a leading ~ to the home folder", () => {
    // compare against homedir() itself: a Windows home like C:\Users\RUNNER~1
    // legitimately contains "~", so "no ~ in the output" is not a valid check
    expect(validateBotCwd("~")).toEqual({ ok: true, cwd: resolve(testHome()) });
  });

  it("expands ~\\ the same as ~/", () => {
    const missing = validateBotCwd("~\\definitely-missing-orbit-folder");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain(resolve(testHome()));
  });

  it("accepts a quoted existing absolute folder", () => {
    expect(validateBotCwd(`"${dir}"`)).toEqual({ ok: true, cwd: dir });
    expect(validateBotCwd(`'${dir}'`)).toEqual({ ok: true, cwd: dir });
  });

  it("rejects relative paths, files, and missing folders with a reason", () => {
    expect(validateBotCwd("relative/path")).toEqual({ ok: false, code: "NOT_ABSOLUTE", error: expect.stringMatching(/absolute/) });
    const file = join(dir, "a-file.txt");
    writeFileSync(file, "x");
    expect(validateBotCwd(file)).toEqual({ ok: false, code: "NOT_A_FOLDER", error: expect.stringMatching(/not a folder/) });
    expect(validateBotCwd(join(dir, "nope"))).toEqual({ ok: false, code: "FOLDER_MISSING", error: expect.stringMatching(/doesn't exist/) });
    expect(validateBotCwd(42)).toEqual({ ok: false, error: expect.stringMatching(/path/) });
  });
});
