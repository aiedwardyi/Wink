import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkHeavy } from "./heavy.mjs";

test("heavy work waits only for a GO- reservation or under 6 GB free RAM", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-heavy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, "HEAVY.lock");
  const free = 34 * 2 ** 30;
  checkHeavy(lock, free);
  for (const holder of ["", "runner 4242"]) {
    writeFileSync(lock, holder);
    checkHeavy(lock, free);
  }
  writeFileSync(lock, "GO-build");
  assert.throws(() => checkHeavy(lock, free), /Heavy work is reserved/);
  writeFileSync(lock, "");
  assert.throws(() => checkHeavy(lock, 6 * 2 ** 30 - 1), /Insufficient free RAM/);
});
