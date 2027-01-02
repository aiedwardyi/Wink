import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renamePlan = vi.hoisted(() => ({ calls: 0, codes: [] as string[], locked: undefined as (() => void) | undefined }));
const linkPlan = vi.hoisted(() => ({ codes: [] as string[] }));

const links = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (path: string, options: { throwIfNoEntry: false }) =>
      links.has(path) ? { isSymbolicLink: () => true } : actual.lstatSync(path, options),
    realpathSync: (path: string) => links.get(path) ?? actual.realpathSync(path),
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      const code = linkPlan.codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
      return actual.linkSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      renamePlan.calls += 1;
      const code = renamePlan.codes.shift();
      if (code) {
        renamePlan.locked?.();
        throw Object.assign(new Error(code), { code });
      }
      return actual.renameSync(...args);
    },
  };
});

// The test setup already loads atomic.ts (via config.ts), so reset the
// module graph to re-import it with the mocked renameSync.
vi.resetModules();
const { writeCache, writeFileAtomic } = await import("./atomic.ts");

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-atomic-"));
    links.clear();
    renamePlan.calls = 0;
    renamePlan.codes = [];
    renamePlan.locked = undefined;
    linkPlan.codes = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the latest cache when several checks land together", async () => {
    const path = join(dir, "checks.json");
    await Promise.all([writeCache(path, "a".repeat(100_000)), writeCache(path, "b"), writeCache(path, "last")]);
    expect(readFileSync(path, "utf8")).toBe("last");
    expect(readdirSync(dir)).toEqual(["checks.json"]);
  });

  it("replaces a linked setting beside its target and leaves the link in place", () => {
    const link = join(dir, "settings");
    const target = join(dir, "original");
    links.set(link, target);
    writeFileAtomic(target, "old");
    writeFileAtomic(link, "new", { followSymlinks: true });
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(link)).toBe(false);
  });

  it("keeps the newest cache when a later check lands while an earlier one is still writing", async () => {
    const path = join(dir, "checks.json");
    const first = writeCache(path, "first");
    const second = writeCache(path, "s".repeat(8_000_000));
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const third = writeCache(path, "last");
    await Promise.all([second, third]);
    expect(readFileSync(path, "utf8")).toBe("last");
    expect(readdirSync(dir)).toEqual(["checks.json"]);
  });

  it("writes the file", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, '{"a":1}');
    expect(readFileSync(p, "utf8")).toBe('{"a":1}');
  });

  it("replaces existing contents in full", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old-and-longer");
    writeFileAtomic(p, "new");
    expect(readFileSync(p, "utf8")).toBe("new");
  });

  it("can install a complete new file without replacing a concurrent edit", () => {
    const file = join(dir, "CLAUDE.md");
    writeFileAtomic(file, "personal");
    expect(() => writeFileAtomic(file, "import", { exclusive: true })).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(readFileSync(file, "utf8")).toBe("personal");
    expect(readdirSync(dir)).toEqual(["CLAUDE.md"]);
  });

  it("writes exclusive files on exFAT/FAT32 where linkSync throws EISDIR without overwriting existing files", () => {
    const file = join(dir, "avatar.png");
    linkPlan.codes = ["EISDIR"];
    writeFileAtomic(file, "first", { exclusive: true });
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(readdirSync(dir)).toEqual(["avatar.png"]);

    linkPlan.codes = ["EISDIR"];
    expect(() => writeFileAtomic(file, "second", { exclusive: true })).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(readdirSync(dir)).toEqual(["avatar.png"]);
  });

  it("leaves no temp files behind", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "a");
    writeFileAtomic(p, "b");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("preserves unicode across the write", () => {
    const p = join(dir, "u.json");
    const s = JSON.stringify({ msg: "café — 日本語 — 🚀" });
    writeFileAtomic(p, s);
    expect(readFileSync(p, "utf8")).toBe(s);
    expect(existsSync(p)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("applies the requested mode when replacing a file", () => {
    const p = join(dir, "secret.json");
    writeFileAtomic(p, "old");
    chmodSync(p, 0o644);

    writeFileAtomic(p, "new", { mode: 0o600 });

    expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  it("cleans up the temporary file when replacement fails", () => {
    const p = join(dir, "target");
    mkdirSync(p);
    expect(() => writeFileAtomic(p, "cannot replace a directory")).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });

  it.each(["EPERM", "EBUSY"] as const)("retries the rename twice on %s, then succeeds", (code) => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old");
    renamePlan.calls = 0;
    renamePlan.codes = [code, code];
    writeFileAtomic(p, "new");
    expect(readFileSync(p, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["x.json"]);
    expect(renamePlan.calls).toBe(3);
  });

  it("keeps the file it replaced, also one saved while a lock held the rename back", () => {
    const p = join(dir, "x.md");
    writeFileAtomic(p, "old");
    renamePlan.locked = () => {
      renamePlan.locked = undefined;
      writeFileAtomic(p, "saved meanwhile");
    };
    renamePlan.codes = ["EPERM"];
    writeFileAtomic(p, "new", { keep: join(dir, "held") });
    expect(readFileSync(p, "utf8")).toBe("new");
    expect(readFileSync(join(dir, "held"), "utf8")).toBe("saved meanwhile");
  });

  it("throws EPERM after six renames when the lock never clears", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old");
    renamePlan.calls = 0;
    renamePlan.codes = Array<string>(10).fill("EPERM");
    expect(() => writeFileAtomic(p, "new")).toThrow(expect.objectContaining({ code: "EPERM" }));
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["x.json"]);
    expect(renamePlan.calls).toBe(6);
  });

  it("removes the temporary link when a full disk prevents the swap", () => {
    const p = join(dir, "gemini-mcp-owned.json");
    writeFileAtomic(p, "old");
    renamePlan.codes = ["ENOSPC"];
    expect(() => writeFileAtomic(p, "new", { keep: join(dir, "previous") })).toThrow(expect.objectContaining({ code: "ENOSPC" }));
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["gemini-mcp-owned.json"]);
  });

  it("throws at once on EXDEV", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old");
    renamePlan.calls = 0;
    renamePlan.codes = ["EXDEV"];
    expect(() => writeFileAtomic(p, "new")).toThrow(expect.objectContaining({ code: "EXDEV" }));
    expect(renamePlan.calls).toBe(1);
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it.skipIf(process.platform !== "win32")("throws a retry code while another handle holds the target open", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old");
    // Windows refuses to replace a file any other handle has open, as Defender or the Drive client do.
    const fd = openSync(p, "r");
    try {
      expect(() => writeFileAtomic(p, "new")).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(EPERM|EBUSY)$/) }));
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });
});
