import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, freemem, setPriority } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const gate = resolve(process.argv[2] ?? "");
if (basename(gate) !== "ram-gate.mjs" || !existsSync(gate)) {
  throw new Error("Pass the path to Orbit-cards/ram-gate.mjs");
}
const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, ".omb-scratch");
mkdirSync(scratch, { recursive: true });
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const home = mkdtempSync(join(scratch, "chat-home-"));
const env: NodeJS.ProcessEnv = {
  HOME: home, USERPROFILE: home, WINK_VERIFY_ROOT: home, CI: "true",
  RAYON_NUM_THREADS: "2", GOMAXPROCS: "2",
  PLAYWRIGHT_BROWSERS_PATH: join(scratch, "browsers"),
  PATH: [dirname(process.execPath), ...(process.platform === "win32"
    ? [join(process.env.SystemRoot!, "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
};
for (const key of ["SystemRoot", "windir", "SystemDrive", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"]) {
  if (process.env[key]) env[key] = process.env[key];
}

function run(...args: string[]) {
  execFileSync(process.execPath, ["--require", "./.claude/skills/verify-wink/hidden.cjs", ...args], {
    env, cwd: root, windowsHide: true, stdio: "inherit", timeout: args[1] === "preview" ? 0 : 1200000,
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
  const suites = {
    types: ["node_modules/typescript/bin/tsc", "-p", "lab/t3/chat/tsconfig.json"],
    chat: ["lab/t3/chat/bridge.test.ts", "lab/t3/chat/browser.test.ts"],
    isolation: ["lab/t3/runtime/isolation.test.mjs"],
    runtime: ["lab/t3/runtime/*.test.mjs"],
    native: ["lab/t3/compare/native*.test.ts", "lab/t3/inner/native.test.ts", "lab/t3/setup/isolated/*.test.mjs"],
    sidebar: ["lab/t3/chat/shell-native.test.ts"],
    joined: ["lab/t3/compare/joined-display.test.ts"],
    followup: ["lab/t3/compare/followup.test.ts"],
    promote: ["--test-name-pattern=queued controls", "lab/t3/compare/followup.test.ts"],
    adapters: ["lab/t3/live/*.test.mjs", "lab/t3/chat/join.test.ts",
      "lab/t3/chat/live-chat.test.ts", "lab/t3/chat/paging.test.ts", "lab/t3/chat/bridge.test.ts",
      "lab/t3/runtime/subscribe.test.mjs", "lab/t3/runtime/live-host.test.mjs"],
    look: ["lab/t3/chat/view-changes.test.ts", "lab/t3/chat/view.test.ts"],
    grant: ["lab/t3/compare/page-grant.test.ts"],
    activity: ["lab/t3/chat/activity.test.ts"],
    launch: ["lab/t3/chat/launch-row.test.ts"],
    ordering: ["lab/t3/live/ordering.test.mjs"],
    reclaim: ["lab/t3/chat/reclaim.test.ts"],
    diagram: ["lab/t3/compare/diagram.test.ts"],
    stage: ["lab/t3/setup/stage.test.mjs"],
    connected: ["lab/t3/compare/connected.test.ts"],
    actions: ["lab/t3/compare/connected-actions.test.ts"],
    approvals: ["--test-name-pattern=one-time approval", "lab/t3/compare/connected-actions.test.ts"],
    steer: ["lab/t3/compare/steer-approval.test.mjs"],
    answers: ["lab/t3/compare/answers.test.ts"],
    reload: ["lab/t3/compare/reload.test.ts"],
    recall: ["lab/t3/compare/recall.test.mjs"],
    history: ["lab/t3/compare/long-history.test.ts"],
    retry: ["lab/t3/compare/retry.test.mjs"],
    staged: ["lab/t3/compare/staged.test.mjs"],
    stale: ["lab/t3/compare/stale-approval.test.ts"],
    scope: ["lab/t3/runtime/live-host.test.mjs", "lab/t3/compare/per-model.test.ts"],
    policy: ["lab/t3/compare/native-approval.test.ts", "lab/t3/compare/persona.test.ts",
      "lab/t3/compare/native-routes.test.ts", "lab/t3/runtime/fixture-approval.test.mjs"],
    contracts: ["lab/t3/compare/contracts.test.ts"],
    stop: ["lab/t3/runtime/control.test.mjs", "lab/t3/runtime/projection.test.mjs", "lab/t3/chat/bridge.test.ts"],
    compare: ["lab/t3/compare/browser.test.ts", "lab/t3/compare/queue.test.ts"],
    queue: ["lab/t3/compare/queue.test.ts"],
    shared: ["lab/t3/compare/shared.test.ts"],
    baseline: ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1", "--reporter=verbose",
      "server/steer-queue-stop.test.ts", "src/lib/drafts.test.ts", "server/model-churn.e2e.test.ts",
      "-t", "user stop on queued sends|Stop puts a send back|Stop returns the queue|reruns a live switch|drops a delayed switch"],
  };
  for (const name of process.argv.length > 3 ? process.argv.slice(3) : ["types", "chat"]) {
    if (name === "connected-preview" || name === "connected-check") {
      checkMemory();
      env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.LOCALAPPDATA!, "ms-playwright");
      run("lab/t3/compare/drive.ts", name === "connected-preview" ? "preview" : "preview-check");
      continue;
    }
    if (name === "preview" || name === "preview-check") {
      checkMemory();
      env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.LOCALAPPDATA!, "ms-playwright");
      run("lab/t3/compare/try.ts", name);
      continue;
    }
    if (!Object.hasOwn(suites, name)) throw new Error("Unknown trial suite");
    checkMemory();
    const args = suites[name as keyof typeof suites];
    // These drive the sandboxed Chromium build the preview checks use.
    if (name === "retry" || name === "stale") env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.LOCALAPPDATA!, "ms-playwright");
    if (name === "types" || name === "baseline") run(...args);
    else run("--test", "--test-concurrency=1", "--test-isolation=none", ...args);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
