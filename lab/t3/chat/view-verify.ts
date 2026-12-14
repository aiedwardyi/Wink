import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, freemem, setPriority } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

const gate = resolve(process.argv[2] ?? "");
if (basename(gate) !== "ram-gate.mjs" || !existsSync(gate)) throw new Error("Pass Orbit-cards/ram-gate.mjs");
const root = resolve(import.meta.dirname, "../../..");
const scratch = join(root, ".omb-scratch");
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
mkdirSync(scratch, { recursive: true });
const home = mkdtempSync(join(scratch, "view-home-"));
const env: NodeJS.ProcessEnv = {
  HOME: home, USERPROFILE: home, WINK_VERIFY_ROOT: home, CI: "true",
  PLAYWRIGHT_BROWSERS_PATH: join(scratch, "browsers"),
  RAYON_NUM_THREADS: "2", GOMAXPROCS: "2",
  PATH: [dirname(process.execPath), join(process.env.SystemRoot!, "System32")].join(delimiter),
};
for (const key of ["SystemRoot", "windir", "SystemDrive", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"]) {
  if (process.env[key]) env[key] = process.env[key];
}

function run(...args: string[]) {
  execFileSync(process.execPath, ["--require", "./.claude/skills/verify-wink/hidden.cjs", ...args], {
    env, cwd: root, stdio: "inherit", windowsHide: true, timeout: 1200000,
  });
}

try {
  for (const name of ["APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "T3CODE_HOME", "OMB_DATA_DIR", "OGB_DATA_DIR"]) {
    env[name] = join(home, name);
    mkdirSync(env[name]!);
  }
  run(gate);
  const lock = join(dirname(gate), "HEAVY.lock");
  if (freemem() < 6 * 2 ** 30 || (existsSync(lock) && readFileSync(lock, "utf8").startsWith("GO-"))) {
    throw new Error("Heavy work unavailable");
  }
  run("--test", "--test-concurrency=1", "--test-isolation=none", "lab/t3/chat/view*.test.ts");
} finally {
  rmSync(home, { recursive: true, force: true });
}
