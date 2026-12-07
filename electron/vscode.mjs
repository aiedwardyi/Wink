import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";

import { resolveOpenTarget } from "./open-file.mjs";

// VS Code registers the vscode:// link wherever it is installed, and only there.
export async function vsCodePath(app) {
  try {
    return (await app.getApplicationInfoForProtocol("vscode://")).path || null;
  } catch {
    return null;
  }
}

export async function openInVsCode(rawPath, { app, spawn = nodeSpawn, fsp = fs.promises, platform = process.platform, env = process.env }) {
  const { filePath, directory } = await resolveOpenTarget(rawPath, { fsp, platform });
  if (directory) throw new Error("That path is not a file");
  const code = await vsCodePath(app);
  if (!code) throw new Error("VS Code is not installed");
  const [command, args] = platform === "darwin" ? ["/usr/bin/open", ["-a", code, filePath]] : [code, [filePath]];
  // Under this variable Code.exe runs as plain Node and would execute the file.
  const { ELECTRON_RUN_AS_NODE: _, ...rest } = env;
  const child = spawn(command, args, { detached: true, stdio: "ignore", env: rest });
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  child.unref();
}
