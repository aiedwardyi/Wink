import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, freemem, setPriority } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const gate = resolve(process.argv[2] ?? "");
if (basename(gate) !== "ram-gate.mjs" || !existsSync(gate)) {
  throw new Error("Pass the path to Orbit-cards/ram-gate.mjs");
}
const shared = process.argv[3] === "--shared";
const trial = shared ? "" : resolve(process.argv[3] ?? "");
if (!process.argv[3] || process.platform !== "win32" || process.arch !== "x64" || (!shared && !/^[a-z]:\\/i.test(trial))) {
  throw new Error("On Windows x64 pass --shared or a local trial root with the reviewed runtime and offline archive");
}
const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, ".omb-scratch");
mkdirSync(scratch, { recursive: true });
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const prefix = shared ? "T3-SHARED-1214.home-" : "T3-INNER-1214.home-";
const home = mkdtempSync(join(scratch, prefix));
const env: NodeJS.ProcessEnv = {
  HOME: home, USERPROFILE: home, WINK_VERIFY_ROOT: home, CI: "true",
  PLAYWRIGHT_BROWSERS_PATH: join(scratch, "browsers"),
  PATH: [dirname(process.execPath), join(process.env.SystemRoot!, "System32")].join(delimiter),
};
for (const key of ["SystemRoot", "windir", "SystemDrive", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"]) {
  if (process.env[key]) env[key] = process.env[key];
}

function run(...args: string[]) {
  execFileSync(process.execPath, ["--require", "./.claude/skills/verify-wink/hidden.cjs", ...args], {
    env, cwd: root, windowsHide: true, stdio: "inherit", timeout: 1200000,
  });
}

try {
  for (const key of ["APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "T3CODE_HOME", "OMB_DATA_DIR", "OGB_DATA_DIR"]) {
    env[key] = join(home, key);
    mkdirSync(env[key]!);
  }
  const lock = join(dirname(gate), "HEAVY.lock");
  function checkMemory() {
    run(gate);
    if (freemem() < 6 * 2 ** 30) throw new Error("Insufficient free RAM for the trial");
    if (existsSync(lock) && readFileSync(lock, "utf8").startsWith("GO-")) throw new Error("Heavy work is reserved");
  }
  checkMemory();
  run("node_modules/typescript/bin/tsc", "-p", "lab/t3/inner/tsconfig.json");
  checkMemory();
  run("--test", "--test-concurrency=1", "--test-isolation=none",
    "lab/t3/inner/mount.test.ts");
  checkMemory();
  if (shared) {
    run("--test", "--test-concurrency=1", "--test-isolation=none", "lab/t3/compare/shared-styled.test.ts");
  } else {
    run("lab/t3/inner/proof.ts", trial);
  }
} finally {
  if (dirname(home) === scratch && basename(home).startsWith(prefix)) {
    rmSync(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
