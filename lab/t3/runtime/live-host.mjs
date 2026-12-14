import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const scratch = resolve(import.meta.dirname, "../../../.omb-scratch");
const invalid = () => new Error("Expected a staged Codex provider");

export const config = [
  'cli_auth_credentials_store = "file"',
  'forced_login_method = "chatgpt"',
  "check_for_update_on_startup = false",
  "project_root_markers = []",
  "[analytics]", "enabled = false",
  "[feedback]", "enabled = false", "",
].join("\n");

export function directory(path, entries) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw invalid();
  if (entries) {
    const names = readdirSync(path);
    if (names.length !== entries.length || names.some(name => !entries.includes(name))) throw invalid();
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

function identity(stat) {
  if (!stat.isFile() || stat.nlink !== 1n) throw invalid();
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

function file(path) {
  const id = identity(lstatSync(path, { bigint: true }));
  if (realpathSync.native(path) !== path) throw invalid();
  return id;
}

export function checkHome(path) {
  directory(path);
  const names = readdirSync(path);
  if (names.some(name => !["config.toml", "auth.json", "state"].includes(name))) throw invalid();
  const settings = join(path, "config.toml");
  const id = file(settings);
  if (!readFileSync(settings).equals(Buffer.from(config))) throw invalid();
  if (names.includes("state")) {
    const state = join(path, "state");
    directory(state);
    for (const name of readdirSync(state)) file(join(state, name));
  }
  const auth = names.includes("auth.json") ? file(join(path, "auth.json")) : undefined;
  return { id, auth };
}

function binaryDigest(tools, binaryPath) {
  const digest = basename(dirname(binaryPath));
  if (!/^[a-f0-9]{64}$/.test(digest) || binaryPath !== join(tools, digest, "codex.exe")) throw invalid();
  return digest;
}

// The parent stages a trusted Windows x64 release under its published SHA-256.
export function checkBinary(tools, binaryPath) {
  const digest = binaryDigest(tools, binaryPath);
  directory(tools, [digest]);
  directory(dirname(binaryPath), ["codex.exe"]);
  const id = file(binaryPath);
  const fd = openSync(binaryPath, "r");
  try {
    if (identity(fstatSync(fd, { bigint: true })) !== id) throw invalid();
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
    if (hash.digest("hex") !== digest || file(binaryPath) !== id) throw invalid();
    return id;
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
  const digest = binaryDigest(tools, binaryPath);
  return {
    binaryPath, model, tools, digest,
    guard: join(import.meta.dirname, "live-host-guard.mjs"),
    validator: import.meta.filename,
  };
}
