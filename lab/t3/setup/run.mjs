import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const lab = dirname(fileURLToPath(import.meta.url));
const cwd = resolve(lab, "../../..");
const scratch = join(cwd, ".omb-scratch");
mkdirSync(scratch, { recursive: true });
const home = mkdtempSync(join(scratch, "setup-"));
const folder = (name) => {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const system = process.env.SystemRoot;
const env = {
  SystemRoot: system, WINDIR: system, ComSpec: join(system, "System32/cmd.exe"),
  PATH: [dirname(process.execPath), join(system, "System32"), "C:\\Program Files\\Git\\cmd"].join(";"),
  PATHEXT: ".EXE;.COM;.BAT;.CMD", CI: "true",
  HOME: home, USERPROFILE: home, TEMP: folder("temp"), TMP: folder("temp"),
  APPDATA: folder("roaming"), LOCALAPPDATA: folder("local"), OMB_DATA_DIR: folder("data"),
  CLAUDE_CONFIG_DIR: folder("claude"), CODEX_HOME: folder("codex"), GEMINI_CLI_HOME: folder("gemini"),
  GROK_HOME: folder("grok"), MUSE_HOME: folder("muse"),
  PLAYWRIGHT_BROWSERS_PATH: join(scratch, "browsers"), PLAYWRIGHT: join(scratch, "playwright"),
  NODE_OPTIONS: '--require="' + join(cwd, ".claude/skills/verify-wink/hidden.cjs").replaceAll("\\", "/") + '"',
};
const run = (args) => {
  const result = spawnSync(process.execPath, args, { env, cwd, windowsHide: true, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const cards = "C:/Users/user/Desktop/Projects/Orbit-extras/Orbit-cards";
run([join(cards, "ram-gate.mjs")]);
run([join(lab, "preview.mjs"), ...process.argv.slice(2)]);
