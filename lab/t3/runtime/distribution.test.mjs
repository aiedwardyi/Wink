import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { name, scratch } from "./release.mjs";

const files = {
  "t3.exe": "server",
  LICENSE: "license",
  "client/index.html": "client",
  "node_modules/pkg/index.js": "dependency",
  "resource-monitor/win32-x64/t3-resource-monitor.exe": "monitor",
};
const digest = data => createHash("sha256").update(data).digest("hex");

async function fixture(t) {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "distribution-"));
  t.after(async () => {
    assert.equal(dirname(root), scratch);
    await rm(root, { recursive: true });
  });
  const runtime = join(root, "lab/t3/runtime");
  const folder = join(root, ".omb-scratch", name);
  const archive = folder + ".zip";
  await mkdir(runtime, { recursive: true });
  const rows = ["client/", "node_modules/", "node_modules/pkg/", "resource-monitor/", "resource-monitor/win32-x64/"]
    .map(path => path + "\0");
  for (const [path, content] of Object.entries(files)) {
    const file = join(folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    rows.push(path + "\0" + digest(content));
  }
  await writeFile(archive, "archive");

  // Give the unparameterized verifier its own checkout with only the trusted digests replaced.
  const source = file => readFile(join(import.meta.dirname, file), "utf8");
  const release = (await source("release.mjs")).replace(/[a-f0-9]{64}/, digest(files["t3.exe"]));
  const distribution = (await source("distribution.mjs"))
    .replace(/archiveHash = "[a-f0-9]{64}"/, 'archiveHash = "' + digest("archive") + '"')
    .replace(/licenseHash = "[a-f0-9]{64}"/, 'licenseHash = "' + digest(files.LICENSE) + '"')
    .replace(/treeHash = "[a-f0-9]{64}"/, 'treeHash = "' + digest(rows.sort().join("\n") + "\n") + '"');
  await writeFile(join(runtime, "release.mjs"), release);
  const module = join(runtime, "distribution.mjs");
  await writeFile(module, distribution);
  const { verifyDistribution } = await import(pathToFileURL(module).href);
  await verifyDistribution();
  return { root, folder, archive, verifyDistribution };
}

test("checks the pinned sibling archive even when the extraction matches", async t => {
  const { archive, verifyDistribution } = await fixture(t);
  assert.equal(verifyDistribution.length, 0);
  await writeFile(archive, "changed");
  await assert.rejects(verifyDistribution);
  await unlink(archive);
  await assert.rejects(verifyDistribution);
});

test("detects same-size edits and missing files throughout the distribution", async t => {
  const { folder, verifyDistribution } = await fixture(t);
  for (const [path, content] of Object.entries(files)) {
    const file = join(folder, path);
    await writeFile(file, content.toUpperCase());
    await assert.rejects(verifyDistribution, path);
    await unlink(file);
    await assert.rejects(verifyDistribution, path);
    await writeFile(file, content);
  }
  await verifyDistribution();
});

test("rejects extra files, empty directories and renamed entries", async t => {
  const { folder, verifyDistribution } = await fixture(t);
  const extra = join(folder, "node_modules/pkg/extra");
  await writeFile(extra, "");
  await assert.rejects(verifyDistribution);
  await unlink(extra);
  await mkdir(extra);
  await assert.rejects(verifyDistribution);
  await rm(extra, { recursive: true });
  await rename(join(folder, "client/index.html"), join(folder, "client/other.html"));
  await assert.rejects(verifyDistribution);
});

test("rejects matching hard links inside the tree and at the archive path", async t => {
  const { folder, root, archive, verifyDistribution } = await fixture(t);
  const alias = join(root, "alias");
  for (const file of [archive, join(folder, "client/index.html"), join(folder, "LICENSE"), join(folder, "t3.exe")]) {
    await link(file, alias);
    await assert.rejects(verifyDistribution);
    await unlink(alias);
  }
  await verifyDistribution();
});

test("rejects a junction at the distribution root or a nested directory", async t => {
  const { folder, root, verifyDistribution } = await fixture(t);
  const target = join(root, "target");
  for (const path of [folder, join(folder, "node_modules/pkg")]) {
    await rename(path, target);
    await symlink(target, path, "junction");
    try {
      await assert.rejects(verifyDistribution);
    } finally {
      await unlink(path);
      await rename(target, path);
    }
  }
});

test("rejects a dangling junction without resolving its target", async t => {
  const { root, folder, verifyDistribution } = await fixture(t);
  const extra = join(folder, "extra");
  await symlink(join(root, "absent"), extra, "junction");
  try {
    await assert.rejects(verifyDistribution, /Unexpected T3 distribution/);
  } finally {
    await unlink(extra);
  }
});
