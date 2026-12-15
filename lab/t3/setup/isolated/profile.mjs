import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { directory } from "../../runtime/live-host.mjs";
import { createProfile } from "../../runtime/profile.mjs";

export async function prepareProfile(root, { provider, sha256, stage }, { spawn }) {
  if (stage !== undefined && typeof stage !== "function") throw new Error("Invalid Codex staging callback");
  const profile = createProfile(root, provider, { sha256 });
  const { provider: approved } = profile;
  const home = join(root, "setup");
  const cwd = join(home, "work");
  const env = {
    SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, PATH: join(home, "bin"),
    APPDATA: join(home, "app"), LOCALAPPDATA: join(home, "local"), TEMP: join(home, "tmp"),
    TMP: join(home, "tmp"), ...profile.env,
    GIT_CEILING_DIRECTORIES: home, GIT_TERMINAL_PROMPT: "0", DO_NOT_TRACK: "1", CI: "1", NO_COLOR: "1",
  };
  const folders = [home, env.PATH, env.APPDATA, env.LOCALAPPDATA, env.TEMP, cwd];
  for (const path of folders) mkdirSync(path, { mode: 0o700 });

  async function launch(signal, signingIn) {
    signal.throwIfAborted();
    if (!profile.check()) return null;
    for (const path of folders) directory(path, path === cwd || path === env.PATH ? [] : undefined);
    signal.throwIfAborted();
    return spawn(approved.binaryPath, ["app-server"], {
      cwd, env: { ...env }, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      timeout: signingIn ? 15 * 60_000 : 8_000,
    });
  }

  return {
    ...profile, launch,
    stage: stage && (async signal => {
      signal.throwIfAborted();
      if (profile.check()) throw new Error("Codex already staged");
      await stage(approved, signal);
      signal.throwIfAborted();
      profile.check({ installed: true });
    }),
  };
}
