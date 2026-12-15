// Run only during setup. openT3 never installs or downloads anything.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { name, scratch, verify, verifyExecutable } from "./release.mjs";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const upstream = "https://github.com/pingdotgg/t3code";
const registry = "https://registry.npmjs.org/t3";
const tag = "0.1.16";
const folder = join(scratch, name);
const zip = name + ".zip";
const release = upstream + "/releases/download/v" + tag + "/";
const integrity = "OYz0RAdFQosoufYy9wHMN/d2rR3T9KXPDolC/UJd5RwRe5HXElBNgWwXE9B+KSP0keJ6q+eDFi1gDRDxxZ1gSw==";
const archiveHash = "44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219";
const licenseHash = "935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43";
await mkdir(scratch, { recursive: true });

async function get(url) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(120000) });
  if (response.status === 302 && url.startsWith(release)) {
    const asset = new URL(response.headers.get("location"));
    assert.equal(asset.origin, "https://release-assets.githubusercontent.com");
    return get(asset.href);
  }
  assert.equal(response.status, 200);
  return response;
}

async function stage(path, url, expected, algorithm) {
  if (!existsSync(path)) {
    const response = await get(url);
    await pipeline(response.body, createWriteStream(path, { flags: "wx" }));
  }
  await verify(path, expected, algorithm);
}

function tar(...args) {
  return execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), args, {
    cwd: scratch, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 90000,
    env: { SystemRoot: process.env.SystemRoot, TMP: scratch, TEMP: scratch },
  });
}

const tgz = join(scratch, "t3-" + tag + ".tgz");
const tarball = registry + "/-/t3-" + tag + ".tgz";
if (!existsSync(tgz)) {
  const metadata = await (await get(registry + "/" + tag)).json();
  assert.equal(metadata.repository.url, "git+" + upstream + ".git");
  assert.equal(metadata.dist.tarball, tarball);
  assert.equal(metadata.dist.integrity, "sha512-" + integrity);
}
await stage(tgz, tarball, integrity, "sha512");
const metadata = JSON.parse(tar("-xOf", tgz, "package/package.json"));
assert.equal(metadata.name, "t3");
assert.equal(metadata.version, tag);
assert.equal(metadata.repository.url, upstream);
assert.equal(metadata.repository.directory, "apps/server");
assert.equal(metadata.license, "MIT");
const bin = tar("-xOf", tgz, "package/bin/t3.mjs");
assert.equal(createHash("sha256").update(bin).digest("hex"),
  "5ef5ac4af1fb92e5a6601117a248dd047b575843bba216ab0a0d363532b19742");

if (!existsSync(join(scratch, zip))) {
  const sums = await (await get(release + "SHA256SUMS")).text();
  assert.ok(sums.split(/\r?\n/).includes(archiveHash + "  " + zip));
}
await stage(join(scratch, zip), release + zip, archiveHash);
const entries = tar("-tf", zip).toString().trim().split(/\r?\n/);
assert.ok(entries.every(entry => entry.startsWith(name + "/") &&
    !entry.includes("..") && !/[\\:]/.test(entry)));
if (!existsSync(folder)) {
  await mkdir(folder);
  tar("-xf", zip, "-C", folder, "--strip-components=1");
}
await verifyExecutable();
await stage(join(folder, "LICENSE"),
  "https://raw.githubusercontent.com/pingdotgg/t3code/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/LICENSE",
  licenseHash);
console.log("Verified t3@" + tag + " and its Windows x64 runtime under .omb-scratch");
