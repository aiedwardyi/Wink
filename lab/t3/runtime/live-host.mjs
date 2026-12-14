import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const scratch = resolve(import.meta.dirname, "../../../.omb-scratch");
const invalid = () => new Error("Expected a staged Codex provider");

function directory(path, only) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw invalid();
  if (only) {
    const entries = readdirSync(path);
    if (entries.length !== 1 || entries[0] !== only) throw invalid();
  }
}

// The parent stages a trusted Windows x64 release under its published SHA-256.
export function checkBinary(tools, binaryPath) {
  const digest = basename(dirname(binaryPath));
  const folder = join(tools, digest);
  if (!/^[a-f0-9]{64}$/.test(digest) || binaryPath !== join(folder, "codex.exe")) throw invalid();
  directory(tools, digest);
  directory(folder, "codex.exe");
  const stat = lstatSync(binaryPath);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(binaryPath) !== binaryPath) throw invalid();
  const fd = openSync(binaryPath, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    const count = readSync(fd, buffer);
    const pe = buffer.readUInt32LE(0x3c);
    if (buffer.readUInt16LE(0) !== 0x5a4d || pe < 64 || pe + 26 > count ||
        buffer.readUInt32LE(pe) !== 0x4550 || buffer.readUInt16LE(pe + 4) !== 0x8664 ||
        (buffer.readUInt16LE(pe + 22) & 0x2002) !== 2 || buffer.readUInt16LE(pe + 24) !== 0x20b) {
      throw invalid();
    }
    const hash = createHash("sha256").update(buffer.subarray(0, count));
    for (let n; (n = readSync(fd, buffer));) hash.update(buffer.subarray(0, n));
    if (hash.digest("hex") !== digest) throw invalid();
  } finally {
    closeSync(fd);
  }
}

export function isLiveRoot(root) {
  return typeof root === "string" && /^[A-Za-z]:\\/.test(root) &&
    /^t3-live-[a-zA-Z0-9_-]{6,64}$/.test(basename(root)) && root === join(scratch, basename(root));
}

export function liveProvider(root, provider) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Requires Windows x64");
  if (!isLiveRoot(root)) throw new Error("Expected a fresh live workspace");
  if (!provider || Object.getPrototypeOf(provider) !== Object.prototype ||
      Reflect.ownKeys(provider).length !== 2 || !Object.hasOwn(provider, "binaryPath") ||
      !Object.hasOwn(provider, "model")) throw invalid();
  const { binaryPath, model } = provider;
  if (typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model) ||
      typeof binaryPath !== "string") throw invalid();
  const tools = join(root, "tools");
  directory(scratch);
  directory(root, "tools");
  checkBinary(tools, binaryPath);
  return {
    binaryPath, model, tools,
    guard: join(import.meta.dirname, "live-host-guard.mjs"),
    validator: import.meta.filename,
    config: [
      'cli_auth_credentials_store = "file"',
      "check_for_update_on_startup = false",
      "project_root_markers = []",
      "[analytics]", "enabled = false",
      "[feedback]", "enabled = false", "",
    ].join("\n"),
  };
}
