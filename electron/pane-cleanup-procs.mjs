import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

const noMatches = Symbol("no matches");

function lsof(args) {
  return new Promise((resolve, reject) => {
    execFile("lsof", args, { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (stderr) return reject(new Error("incomplete process list"));
      if (error?.code === 1 && !stdout && !error.killed) return resolve(noMatches);
      if (error) return reject(error);
      resolve(stdout);
    });
  });
}

const nonFiles = new Set(["IPv4", "IPv6", "unix", "PIPE", "KQUEUE", "PSXSEM", "PSXSHM", "systm", "sock", "netlink", "a_inode"]);
const escapes = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" };

function decodeName(name) {
  // lsof can print UTF-8 as a run of escaped bytes in the C locale.
  return name.replace(/(?:\\x[\da-fA-F]{2})+|\\[xabfnrtv\\]/g, (sequence) => {
    if (sequence[1] !== "x") return escapes[sequence[1]];
    return decodeURIComponent(sequence.replaceAll("\\x", "%"));
  });
}

function lsofFiles(output, platform) {
  const files = new Set();
  if (output === noMatches) return files;
  if (!output || output.includes("\ufffd")) return null;
  const fields = output.split(/\0\n?/);
  if (fields.pop() !== "") return null;
  const add = (name) => files.add(platform === "darwin" ? name.normalize() : name);
  let processOnly = false;
  let fd = "";
  let type = "";
  const needsName = () => fd === "cwd" || !nonFiles.has(type);
  for (const field of fields) {
    const tag = field[0];
    const value = field.slice(1);
    if (tag === "p" || tag === "f") {
      if (!value || fd && needsName()) return null;
      if (tag === "p" && (processOnly || !/^\d+$/.test(value))) return null;
      processOnly = tag === "p";
      fd = processOnly ? "" : value;
      type = "";
    } else if (tag === "t" && fd && value && !type) {
      type = value;
    } else if (tag === "n") {
      if (path.isAbsolute(value)) {
        add(value);
        if (value.startsWith("/") && value.includes("\\")) {
          const decoded = decodeName(value);
          if (decoded.includes("\0")) return null;
          add(decoded);
        }
      } else if (needsName()) return null;
      processOnly = false;
      fd = type = "";
    } else return null;
  }
  if (processOnly || fd && needsName()) return null;
  return files;
}

async function procFiles() {
  const files = new Set();
  const read = async (file) => {
    try {
      const name = await fsp.readlink(file);
      if (name.includes("\ufffd")) throw new Error("incomplete process path");
      if (path.isAbsolute(name)) files.add(name);
      else if (file.endsWith("/cwd") || !/^(?:(?:pipe|socket):\[\d+\]|anon_inode:.+)$/.test(name)) throw new Error("unknown process path");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
  for (const pid of await fsp.readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = `/proc/${pid}`;
    try {
      await read(dir + "/cwd");
      for (const fd of await fsp.readdir(dir + "/fd")) await read(dir + "/fd/" + fd);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      // Other users' descriptors are private even on a readable procfs.
      if (error.code === "EACCES" && (await fsp.stat(dir)).uid !== process.getuid()) continue;
      throw error;
    }
  }
  return files.size ? files : null;
}

async function openFiles(run, platform) {
  try {
    return lsofFiles(await run(["-nP", "-F0ftn"]), platform);
  } catch (error) {
    if (platform === "linux" && error.code === "ENOENT") return procFiles();
    throw error;
  }
}

export async function processInUse(roots, { context = {}, run = lsof, platform = process.platform } = {}) {
  context.openFiles ??= openFiles(run, platform).catch(() => null);
  const files = await context.openFiles;
  if (!files) return "unknown";
  const normalize = (name) => platform === "darwin" ? name.normalize() : name;
  const candidates = new Set();
  for (const root of new Set(roots)) {
    candidates.add(normalize(root));
    try {
      candidates.add(normalize(await fsp.realpath(root)));
    } catch (error) {
      if (error.code !== "ENOENT") return "unknown";
    }
  }
  for (const root of candidates) {
    const sep = root.startsWith("/") ? "/" : path.sep;
    const prefix = root.endsWith(sep) ? root : root + sep;
    for (const name of files) {
      if (name === root || name.startsWith(prefix)) return "inUse";
    }
  }
  return null;
}
