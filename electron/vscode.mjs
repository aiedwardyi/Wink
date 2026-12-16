import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { posix, win32 } from "node:path";

import { resolveOpenTarget } from "./open-file.mjs";

export async function vsCodePath(app, { platform = process.platform, env = process.env, fsp = fs.promises } = {}) {
  const paths = platform === "win32" ? win32 : posix;
  try {
    const { path } = await app.getApplicationInfoForProtocol("vscode://");
    if (path && paths.isAbsolute(path)) {
      const name = paths.basename(path).toLowerCase();
      if (platform === "darwin" ? name.endsWith(".app") : name === (platform === "win32" ? "code.exe" : "code")) return path;
    }
  } catch { /* A portable installation may have no link handler. */ }
  if (platform === "darwin") return null;
  for (const dir of (env.PATH ?? "").split(paths.delimiter)) {
    if (!paths.isAbsolute(dir)) continue;
    const names = platform === "win32" ? ["Code.exe", ...paths.basename(dir).toLowerCase() === "bin" ? ["../Code.exe"] : []] : ["code"];
    for (const name of names) {
      const file = paths.join(dir, name);
      try {
        if ((await fsp.stat(file)).isFile()) return file;
      } catch { /* Try the next location. */ }
    }
  }
  return null;
}

export async function openInVsCode(rawPath, { app, spawn = nodeSpawn, fsp = fs.promises, platform = process.platform, env = process.env }) {
  const { filePath, directory } = await resolveOpenTarget(rawPath, { fsp, platform });
  if (directory) throw new Error("That path is not a file");
  const code = await vsCodePath(app, { platform, env, fsp });
  if (!code) throw new Error("VS Code is not installed");
  const [command, args] = platform === "darwin" ? ["/usr/bin/open", ["-a", code, filePath]] : [code, [filePath]];
  // The inherited runtime flag would execute the file.
  const { ELECTRON_RUN_AS_NODE: _, ...rest } = env;
  const child = spawn(command, args, { detached: true, stdio: "ignore", env: rest });
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  child.unref();
}
