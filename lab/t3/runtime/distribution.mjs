import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { name, scratch, verify, verifyExecutable } from "./release.mjs";

const archiveHash = "44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219";
const licenseHash = "935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43";
// Derived from the pinned ZIP entries plus LICENSE, with the enclosing directory stripped.
const treeHash = "ba631457411feaa0510eec8b0bf0f2f7144d3f8cebccd73d4d5d4a042140b294";
const invalid = () => new Error("Unexpected T3 distribution");

async function check(path) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) throw invalid();
  if (await realpath(path) !== path) throw invalid();
  return stat;
}

async function digest(path, expected, buffer) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.nlink !== 1n) throw invalid();
    const hash = createHash("sha256");
    for (;;) {
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) return hash.digest("hex");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

export async function verifyDistribution() {
  const archive = join(scratch, name + ".zip");
  const root = join(scratch, name);
  if (!(await check(scratch)).isDirectory() || !(await check(archive)).isFile() ||
      !(await check(root)).isDirectory()) throw invalid();
  await verify(archive, archiveHash);

  const rows = [];
  const buffer = Buffer.allocUnsafe(256 * 1024);
  async function visit(folder, prefix) {
    for (const entry of await readdir(folder)) {
      const path = join(folder, entry);
      const relative = prefix + entry;
      const stat = await check(path);
      if (stat.isDirectory()) {
        rows.push(relative + "/\0");
        await visit(path, relative + "/");
      } else {
        rows.push(relative + "\0" + await digest(path, stat, buffer));
      }
    }
  }

  await visit(root, "");
  const tree = createHash("sha256").update(rows.sort().join("\n") + "\n").digest("hex");
  if (tree !== treeHash) throw invalid();
  await verify(join(root, "LICENSE"), licenseHash);
  await verifyExecutable();
}
