import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

import { verify } from "../runtime/release.mjs";
import { createCodex } from "./isolated/codex.mjs";
import { serveSetup } from "./isolated/http.mjs";
import { prepareProfile } from "./isolated/profile.mjs";
import { createSetup } from "./isolated/setup.mjs";

export async function startLiveSetup(root, options) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Requires Windows x64");
  const profile = await prepareProfile(root, options, { fs, verify, spawn });
  const { buildSetup } = await import("./isolated/assets.mjs");
  const assets = await buildSetup(join(root, "setup", "vite"));
  return serveSetup(createSetup(createCodex(profile)), assets, createServer);
}
