import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

function lsof(args) {
  return new Promise((resolve, reject) => {
    execFile("lsof", args, { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (stderr || stdout.includes("\ufffd")) return reject(new Error("incomplete process list"));
      if (error && !(error.code === 1 && !stdout && !error.killed)) return reject(error);
      resolve(stdout);
    });
  });
}

async function procFiles() {
  const files = new Set();
  const read = async (file) => {
    try {
      const name = await fsp.readlink(file);
      if (path.isAbsolute(name)) files.add(name);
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
  return files;
}

async function openFiles(run, platform) {
  try {
    const output = await run(["-nP", "-F0n"]);
    return new Set(output.split("\0").filter((field) => field.startsWith("n")).map((field) => field.slice(1)));
  } catch (error) {
    if (platform === "linux" && error.code === "ENOENT") return procFiles();
    throw error;
  }
}

export async function processInUse(roots, { context = {}, run = lsof, platform = process.platform } = {}) {
  context.openFiles ??= openFiles(run, platform).catch(() => null);
  const files = await context.openFiles;
  if (!files) return "unknown";
  for (const name of files) {
    if (roots.some((root) => name === root || name.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) return "inUse";
  }
  return null;
}
