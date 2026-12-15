import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { scratch } from "./release.mjs";

export async function fresh(t) {
  const root = await mkdtemp(join(scratch, "t3-live-"));
  t.after(async () => {
    assert.equal(dirname(root), scratch);
    await rm(root, { recursive: true });
  });
  return root;
}

export async function fixture(t, data) {
  const root = await fresh(t);
  // Only the header fields used by the validator. No code or sections.
  if (!data) {
    data = Buffer.alloc(256);
    data.write("MZ");
    data.writeUInt32LE(128, 60);
    data.write("PE", 128);
    data.writeUInt16LE(0x8664, 132);
    data.writeUInt16LE(2, 150);
    data.writeUInt16LE(0x20b, 152);
  }
  const sha256 = createHash("sha256").update(data).digest("hex");
  const folder = join(root, "tools", sha256);
  const provider = { binaryPath: join(folder, "codex.exe"), model: "trial-1.0" };
  async function stage() {
    await mkdir(folder, { recursive: true });
    await writeFile(provider.binaryPath, data, { flag: "wx" });
  }
  return { root, provider, sha256, stage };
}
