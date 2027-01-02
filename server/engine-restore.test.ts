import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { keepLauncher, keptLaunchers } from "./engine-restore.ts";
import { resetPathCacheForTests } from "./env-path.ts";
import { testHome } from "./testing/test-home.ts";

it("restart recovery replaces a hard-linked launcher without writing into the new version", () => {
  const dir = join(testHome(), "linked-launcher");
  const file = join(dir, "grok.exe");
  const next = join(dir, "next");
  mkdirSync(dir);
  vi.stubEnv("OMB_EXTRA_PATH", dir);
  resetPathCacheForTests();
  try {
    writeFileSync(file, "0.9.0");
    writeFileSync(next, "");
    keepLauncher(file, { dir, kind: "grokAgent", cli: "grok" });
    unlinkSync(file);
    linkSync(next, file);
    const [{ kept }] = keptLaunchers(dir);
    const restored = kept.restore();
    expect(readFileSync(next, "utf8")).toBe("");
    expect(restored).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("0.9.0");
    kept.settle();
    expect(readdirSync(dir).sort()).toEqual(["engine-restore", "grok.exe", "next"]);
    expect(existsSync(join(dir, "engine-restore", "grokAgent.json"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    resetPathCacheForTests();
  }
});
