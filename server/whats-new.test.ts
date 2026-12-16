import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { openWhatsNew, releaseOf } from "./whats-new.ts";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "omb-whats-new-")));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const seenFile = () => JSON.parse(readFileSync(join(root, "whats-new.json"), "utf8"));

async function openWithLockedHistory(whileLocked?: (open: ReturnType<typeof openWhatsNew>) => void) {
  const path = join(root, "whats-new.json");
  const lock = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $file=[IO.File]::Open($env:LOCK_TARGET,'Open','Read','None'); [Console]::WriteLine('held'); [void][Console]::ReadLine(); $file.Dispose()",
  ], { env: { ...process.env, LOCK_TARGET: path }, windowsHide: true, timeout: 60_000 });
  const exited = once(lock, "exit");
  try {
    const [status] = await Promise.race([once(lock.stdout, "data"), exited]);
    expect(String(status).trim()).toBe("held");
    const open = openWhatsNew(root, "1.0.330");
    whileLocked?.(open);
    return open;
  } finally {
    lock.stdin.end("\r\n");
    await exited;
  }
}

// PowerShell can need more than ten seconds to start on a slow machine.
describe("whats new", { timeout: 60_000 }, () => {
  it("never shows on a fresh install, then offers the next update", () => {
    expect(openWhatsNew(root, "1.0.246").pending()).toBeNull();
    expect(seenFile()).toEqual({ seen: "1.0.246" });
    writeFileSync(join(root, "bots.json"), "[]");
    expect(openWhatsNew(root, "1.0.246").pending()).toBeNull();
    expect(openWhatsNew(root, "1.0.247").pending()).toEqual({ release: "1.0.247", seen: "1.0.246" });
  });

  it.runIf(process.platform === "win32").each([{ themes: undefined }, { themes: ["lagoon"] }])(
    "leaves a locked release marker alone until the next save (themes $themes)",
    async ({ themes }) => {
      const original = JSON.stringify({ seen: "1.0.329", themes });
      const path = join(root, "whats-new.json");
      writeFileSync(path, original);
      const open = await openWithLockedHistory();
      expect(open.fresh).toBe(false);
      expect(open.pending()).toBeNull();
      expect(readFileSync(path, "utf8")).toBe(original);
      open.markTheme("snow");
      expect(seenFile()).toEqual({ seen: "1.0.330", themes: [...(themes ?? []), "snow"] });
    },
  );

  it.runIf(process.platform === "win32")("skips a theme save while history is still locked and retries on the next save", async () => {
    const path = join(root, "whats-new.json");
    const original = JSON.stringify({ seen: "1.0.329", themes: ["lagoon"] });
    writeFileSync(path, original);
    const open = await openWithLockedHistory((notes) => notes.markTheme("snow"));
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(open.themes()).toEqual([]);
    open.markTheme("snow");
    expect(seenFile()).toEqual({ seen: "1.0.330", themes: ["lagoon", "snow"] });
  });

  it.runIf(process.platform === "win32")("keeps a newer release and all themes when history unlocks after startup", async () => {
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.331", themes: ["lagoon"] }));
    const open = await openWithLockedHistory();
    open.markTheme("snow");
    expect(seenFile()).toEqual({ seen: "1.0.331", themes: ["lagoon", "snow"] });
    expect(openWhatsNew(root, "1.0.331").pending()).toBeNull();
  });

  it.runIf(process.platform === "win32")("recovers theme history before placing or acknowledging release notes", async () => {
    writeFileSync(join(root, "bots.json"), "[]");
    const saved = { seen: "1.0.329", themes: ["lagoon"] };
    writeFileSync(join(root, "whats-new.json"), JSON.stringify(saved));
    (await openWithLockedHistory()).place("1.0.330", "m1");
    expect(seenFile()).toEqual({ ...saved, anchor: { release: "1.0.330", id: "m1" } });
    (await openWithLockedHistory()).markSeen("1.0.330");
    expect(seenFile()).toEqual({ ...saved, seen: "1.0.330" });
  });

  it("logs the disk error when the first release cannot be saved", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("write"), { code: "ENOSPC" });
    });
    expect(openWhatsNew(root, "1.0.330").pending()).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ENOSPC"));
  });

  it("keeps the first release in memory if the initial save fails", () => {
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("rename"), { code: "EPERM" });
    });
    try {
      const open = openWhatsNew(root, "1.0.330");
      expect(open.pending()).toBeNull();
      expect(write).toHaveBeenCalledTimes(1);
      open.markTheme("snow");
      expect(seenFile()).toEqual({ seen: "1.0.330", themes: ["snow"] });
    } finally {
      write.mockRestore();
    }
  });

  it("shows once on an install that ran a build from before the record", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    const first = openWhatsNew(root, "1.0.246");
    expect(first.pending()).toEqual({ release: "1.0.246", seen: null });
    first.markSeen("1.0.246");
    expect(first.pending()).toBeNull();
    expect(openWhatsNew(root, "1.0.246").pending()).toBeNull();
  });

  it("records the notes shown after a skipped release, not the running one", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    const open = openWhatsNew(root, "1.0.247");
    expect(open.pending()).toEqual({ release: "1.0.247", seen: "1.0.245" });
    open.markSeen("1.0.246");
    expect(seenFile()).toEqual({ seen: "1.0.246" });
    expect(open.pending()).toEqual({ release: "1.0.247", seen: "1.0.246" });
    expect(openWhatsNew(root, "1.0.248").pending()).toEqual({ release: "1.0.248", seen: "1.0.246" });
  });

  it("shows notes skipped by an install from before the record", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    const open = openWhatsNew(root, "1.0.248");
    expect(open.pending()).toEqual({ release: "1.0.248", seen: null });
    open.markSeen("1.0.246");
    expect(seenFile()).toEqual({ seen: "1.0.246" });
  });

  it("keeps a newer release pending when a stale card marks an older one seen", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    const open = openWhatsNew(root, "1.0.248");
    open.markSeen("1.0.246");
    expect(open.pending()).toEqual({ release: "1.0.248", seen: "1.0.246" });
    open.markSeen("1.0.248");
    open.markSeen("1.0.246");
    expect(seenFile()).toEqual({ seen: "1.0.248" });
    expect(open.pending()).toBeNull();
  });

  it("ignores a seen mark that is not a release up to the running one", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    const open = openWhatsNew(root, "1.0.247");
    for (const shown of [undefined, 1, "", "latest", "1.0.246-dev.1", "1.0.248", "1.0.245", "1.0.244"]) open.markSeen(shown);
    expect(seenFile()).toEqual({ seen: "1.0.245" });
    expect(open.pending()).toEqual({ release: "1.0.247", seen: "1.0.245" });
  });

  it("leaves the record alone on a release nobody marks seen", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.246" }));
    expect(openWhatsNew(root, "1.0.247").pending()).toEqual({ release: "1.0.247", seen: "1.0.246" });
    expect(seenFile()).toEqual({ seen: "1.0.246" });
    expect(openWhatsNew(root, "1.0.248").pending()).toEqual({ release: "1.0.248", seen: "1.0.246" });
  });

  it("keeps it pending across restarts until seen", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    expect(openWhatsNew(root, "1.0.246").pending()).toEqual({ release: "1.0.246", seen: "1.0.245" });
    expect(openWhatsNew(root, "1.0.246").pending()).toEqual({ release: "1.0.246", seen: "1.0.245" });
  });

  it("never shows on a downgrade or the same release", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.246" }));
    expect(openWhatsNew(root, "1.0.246").pending()).toBeNull();
    expect(openWhatsNew(root, "1.0.245").pending()).toBeNull();
  });

  it("shares one release across its dev builds", () => {
    expect(releaseOf("1.0.246-dev.3")).toBe("1.0.246");
    writeFileSync(join(root, "bots.json"), "[]");
    openWhatsNew(root, "1.0.246-dev.2").markSeen("1.0.246");
    expect(openWhatsNew(root, "1.0.246-dev.3").pending()).toBeNull();
  });

  it("does nothing without a version", () => {
    expect(openWhatsNew(root, "").pending()).toBeNull();
    writeFileSync(join(root, "bots.json"), "[]");
    const open = openWhatsNew(root, "");
    open.markSeen("1.0.246");
    expect(open.pending()).toBeNull();
    expect(() => seenFile()).toThrow();
  });

  it("keeps where the card showed until it is seen", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    const open = openWhatsNew(root, "1.0.247");
    for (const [shown, id] of [["1.0.248", "m1"], ["1.0.245", "m1"], ["1.0.246", ""], ["1.0.246", 7]]) open.place(shown, id);
    expect(seenFile()).toEqual({ seen: "1.0.245" });
    open.place("1.0.246", "m1");
    expect(seenFile()).toEqual({ seen: "1.0.245", anchor: { release: "1.0.246", id: "m1" } });
    expect(openWhatsNew(root, "1.0.247").pending()).toEqual({ release: "1.0.247", seen: "1.0.245", anchor: { release: "1.0.246", id: "m1" } });
    open.markSeen("1.0.246");
    expect(seenFile()).toEqual({ seen: "1.0.246" });
  });

  it("remembers each animated theme whose row showed, apart from the release notes", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245" }));
    const open = openWhatsNew(root, "1.0.247");
    expect(open.themes()).toEqual([]);
    for (const theme of [undefined, 7, "", "Lagoon!", "x".repeat(41)]) open.markTheme(theme);
    expect(seenFile()).toEqual({ seen: "1.0.245" });
    open.markTheme("lagoon");
    open.markTheme("lagoon");
    expect(seenFile()).toEqual({ seen: "1.0.245", themes: ["lagoon"] });
    open.place("1.0.246", "m1");
    open.markSeen("1.0.246");
    open.markTheme("snow");
    expect(seenFile()).toEqual({ seen: "1.0.246", themes: ["lagoon", "snow"] });
    expect(openWhatsNew(root, "1.0.247").themes()).toEqual(["lagoon", "snow"]);
    expect(open.pending()).toEqual({ release: "1.0.247", seen: "1.0.246" });
  });

  it("remembers a theme row without a version", () => {
    openWhatsNew(root, "").markTheme("snow");
    expect(openWhatsNew(root, "").themes()).toEqual(["snow"]);
  });

  it("does not count a theme whose record failed to write", () => {
    const dir = join(root, "data");
    const open = openWhatsNew(dir, "");
    writeFileSync(dir, "");
    expect(() => open.markTheme("snow")).toThrow();
    expect(open.themes()).toEqual([]);
    rmSync(dir);
    open.markTheme("snow");
    expect(openWhatsNew(dir, "").themes()).toEqual(["snow"]);
  });

  it("reads a record whose anchor it cannot parse", () => {
    writeFileSync(join(root, "bots.json"), "[]");
    writeFileSync(join(root, "whats-new.json"), JSON.stringify({ seen: "1.0.245", anchor: "m1" }));
    expect(openWhatsNew(root, "1.0.247").pending()).toEqual({ release: "1.0.247", seen: "1.0.245" });
  });
});
