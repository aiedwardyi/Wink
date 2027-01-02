import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { createFixtureHome, testHome } from "./testing/test-home.ts";

import type { AccountContext } from "./account-policy.ts";
import { createAccountNames } from "./account-names.ts";
import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { codexCredit } from "./codex-credit.ts";
import { DATA_DIR } from "./config.ts";
import { preferCli, resetPathCacheForTests } from "./env-path.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import type { RateLimitsMap } from "./rate-limits-store.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { createStartupTiming } from "./startup-timing.ts";
import { Store } from "./store.ts";
import { parseAgyModelsOutput } from "./drivers/antigravity.ts";
import { callTool, workerReportText } from "./drivers/terminal-proxy.ts";
import { foldContinuationStart } from "./continuation-turn.ts";
import { createWordlessReplies } from "./quiet-turn.ts";
import { RESUME_NUDGE } from "./worker-resume.ts";
import { createWorkerMove } from "./worker-move.ts";

const workers = await import("./worker-launch.ts").catch(() => null);
const captures = await import("./worker-turn.ts").catch(() => null);
const panes = await import("./worker-panes.ts").catch(() => null);
let serial = 0;

async function fixture() {
  expect(workers, "trusted worker launch exists").not.toBeNull();
  expect(captures, "active-turn account capture exists").not.toBeNull();
  const root = join(DATA_DIR, `workers-${++serial}`);
  const bases: InstanceConfigMap = {
    codex: { driver: "codex", environment: { CODEX_HOME: join(root, "base-codex") } },
    claude: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: join(root, "base-claude") } },
    grok: { driver: "grokAgent", environment: { GROK_HOME: join(root, "base-grok") } },
    muse: { driver: "museAgent" }, antigravity: { driver: "antigravityAgent" },
  };
  const accounts = new AccountService(root, () => bases);
  await accounts.add("codex");
  const pending = await accounts.add("codex");
  const third = await accounts.identify(pending.id, "fixture-identity");
  const turns = captures!.createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: third.id, driverKind: "codex", account: third });
  const rateLimits: RateLimitsMap = new Map();
  const refresh = vi.fn(async () => ({}));
  const usage = createSpawnUsage({ rateLimits, refresh, save() {}, environment: () => ({ CODEX_HOME: "configured-home" }) });
  const available = vi.fn(() => true);
  const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: turns.resolveWorkerTurn, bases: () => bases, available, usage });
  const input = { botId: "bot", label: "worker", command: "codex --model fixture 'task'", environment: { CODEX_HOME: "inherited-wrong", CLAUDE_CONFIG_DIR: "inherited-wrong", OpenAI_Api_Key: "fixture-key", BASH_ENV: "profile" } };
  return { accounts, bases, third, turns, rateLimits, refresh, available, prepare, input };
}

it.each([
  ["muse exec -m muse-spark-1.2", "muse exec --contributor-mode off -m muse-ember-1.1"],
  ["muse --model='muse-spark-1.3-contributor' 'keep muse-spark-1.3'", "muse --contributor-mode off --model='muse-ember-1.1' 'keep muse-spark-1.3'"],
  ["muse --model muse-spark-1.3 --contributor-mode on", "muse --model muse-ember-1.1 --contributor-mode off"],
  ["muse exec --model muse-ember-1.0", "muse exec --contributor-mode off --model muse-ember-1.1"],
  ["muse --model='muse-ember-1.0' 'keep muse-ember-1.0'", "muse --contributor-mode off --model='muse-ember-1.1' 'keep muse-ember-1.0'"],
])("keeps the Ember replacement in an unrouted API worker: %s", async (command, expected) => {
  const prepare = workers!.createWorkerLaunch({ enabled: () => false, bases: () => ({}), available: () => true,
    resolveWorkerTurn: () => undefined, usage: vi.fn() });
  const environment = { META_API_KEY: "stub" };
  expect(workers!.workerCommand(command, false, { environment })).toMatchObject({
    kind: "managed", args: expect.arrayContaining([expect.stringContaining("muse-ember-1.1")]), rewritten: expected,
  });
  await expect(prepare({ botId: "bot", command, environment, unrouted: true }))
    .resolves.toMatchObject({ kind: "unrouted", command: expected });
});

it("moves a routed Muse worker to Ember and leaves the task alone", async () => {
  const f = await fixture();
  const command = "muse --model=muse-spark-1.2-contributor 'keep muse-spark-1.2'";
  expect(await f.prepare({ ...f.input, command })).toMatchObject({
    args: ["--contributor-mode", "off", "--model=muse-ember-1.1", "keep muse-spark-1.2"],
  });
});

it.each([undefined, "send"] as const)("runs sign-in commands without picking a worker account in %s mode", async mode => {
  const unused = vi.fn();
  const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: unused, bases: unused, available: unused, usage: unused });
  for (const command of [
    "claude auth login", "claude auth login --claudeai", "claude auth status", "claude auth status --json", "claude auth logout",
    "codex login", "codex login --device-auth", "codex login status", "codex logout",
    "agy login", "agy login --no-browser", "agy login --paste", "agy acp --login", "agy login --status", "agy logout",
    "agy.exe login --no-browser\r\n", "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy login --no-browser",
    "$env:MUSE_NO_AUTO_UPDATE='1'; muse login",
    "grok login", "grok login --device-auth", "grok status", "grok logout", "muse login", "muse status", "muse logout",
  ]) {
    expect(await prepare({ botId: "bot", command, mode, environment: {} }), command).toEqual({ kind: "shell" });
  }
  expect(unused).not.toHaveBeenCalled();
});

function unlistedPane(prepare: ReturnType<NonNullable<typeof workers>["createWorkerLaunch"]>) {
  const pastDue = vi.fn(() => false);
  const run = createWorkerMove(prepare, {
    models: () => undefined, account: () => undefined, usage: vi.fn(),
    rotation: { snapshot: () => [], login: () => undefined, main: id => id, label: slot => slot.id,
      allowed: () => true, verify: async () => true, offers: () => false, pastDue },
  });
  return { run, pastDue };
}

it.each([
  ["claude --model", "opus"], ["claude --model", "sonnet"], ["claude --model", "haiku"],
  ["claude --model", "opus[1m]"], ["claude --model", "claude-opus-4-8"],
  ["codex --model", "gpt-5.2-codex"], ["grok -m", "grok-code-fast-1"],
])("lets the program decide whether %s %s works on this sign-in", async (prefix, model) => {
  const f = await fixture();
  const { run, pastDue } = unlistedPane(f.prepare);
  const input = { ...f.input, command: `${prefix} '${model}' 'go'` };
  await expect(run(input)).resolves.toMatchObject({ kind: "managed", session: { model } });
  pastDue.mockReturnValue(true);
  await expect(run(input)).resolves.toMatchObject({ kind: "managed", session: { model } });
});

it("reopens a pane that used a short model name", async () => {
  const f = await fixture();
  const account = { id: "claude", of: "claude", generation: 0, home: f.bases.claude!.environment!.CLAUDE_CONFIG_DIR! };
  const { run } = unlistedPane(workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn,
    bases: () => f.bases, available: f.available, usage: async () => ({}), resumeAccount: () => account }));
  const template = { executable: "claude", args: ["--model", "opus", "go"] };
  await expect(run({ ...f.input, command: "claude", resume: { engine: "claude", accountId: account.id, accountGeneration: 0,
    nativeId: "00000000-0000-4000-8000-000000000001", template } })).resolves.toMatchObject({ kind: "managed", session: { model: "opus" } });
});

it("keeps an explicit credit helper outside subscription checks", async () => {
  const f = await fixture();
  const credit = codexCredit(DATA_DIR, f.bases, "fixture")!;
  const { run, pastDue } = unlistedPane(workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn,
    bases: () => f.bases, available: f.available, usage: async () => ({}), credit: () => credit }));
  pastDue.mockReturnValue(true);
  const command = "$env:CODEX_HOME='OpenAI credit'; codex --model gpt-6.2-sol 'go'";
  await expect(run({ ...f.input, command })).resolves.toMatchObject({ kind: "managed", account: { id: credit.account.id } });
  expect(pastDue).not.toHaveBeenCalled();
});

it("keeps worker checks on prompts and extra commands that mention sign-in", async () => {
  const f = await fixture();
  f.available.mockReturnValue(false);
  for (const command of ["agy -i login", "codex 'login status'", "claude auth login extra", "agy login\ncodex", "agy login; codex", "agy login --no-browser -i task"]) {
    await expect(f.prepare({ ...f.input, command })).rejects.toThrow();
  }
});

it("launches agy on Gemini Main or the explicitly selected login", async () => {
  const f = await fixture();
  const pending = await f.accounts.add("antigravity");
  const added = await f.accounts.identify(pending.id, "second");
  await f.accounts.setDefault("antigravity", added.id);
  const prepare = workers!.createWorkerLaunch({ enabled: () => true, bases: () => f.bases, resolveWorkerTurn: f.turns.resolveWorkerTurn,
    accounts: () => f.accounts.snapshot, mainAccount: (of) => f.accounts.get(f.accounts.defaultFor(of) ?? ""),
    nameOf: (id) => id === added.id ? "Studio" : "First", available: f.available, usage: vi.fn(async () => ({})) });
  for (const command of ["agy -i task", "$env:AGY_HOME='Studio'; $env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy -i task"]) {
    expect(await prepare({ ...f.input, command })).toMatchObject({ account: { id: added.id },
      args: ["--gemini_dir", join(added.home, ".gemini"), "-i", "task"],
      environment: { HOME: testHome(), USERPROFILE: testHome(), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" } });
  }
  await expect(prepare({ ...f.input, command: "$env:AGY_HOME='Studio'; agy --gemini_dir C:/other -i task" })).rejects.toThrow("Conflicting");
  await expect(prepare({ ...f.input, command: "$env:AGY_HOME='Studio'; agy --app_data_dir other -i task" })).rejects.toThrow("Conflicting");
  await expect(prepare({ ...f.input, command: "$env:AGY_HOME='Studio'; agy -i '--gemini_dir'" })).resolves.toMatchObject({
    account: { id: added.id }, args: ["--gemini_dir", join(added.home, ".gemini"), "-i", "--gemini_dir"],
  });
  const original = await prepare({ ...f.input, command: "$env:AGY_HOME='First'; agy -i task" });
  expect(original).toMatchObject({ account: { id: "antigravity" }, args: ["-i", "task"], environment: { USERPROFILE: testHome() } });
  expect(original?.kind === "managed" && original.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
});

it("holds a new engine command sent to a reused shell while its installer runs", async () => {
  let updating = true;
  const prepare = workers!.createWorkerLaunch({
    enabled: () => false, bases: () => ({}), available: () => true, resolveWorkerTurn: () => undefined, usage: vi.fn(),
    pendingUpdate: kind => updating && kind === "grokAgent" ? new Promise<void>(() => {}) : undefined,
  });
  const send = (command: string) => prepare({ botId: "bot", command, environment: {}, mode: "send" });
  await expect(send("grok\r")).rejects.toThrow("updating");
  await expect(send("claude\r")).resolves.toBeNull();
  updating = false;
  await expect(send("grok\r")).resolves.toBeNull();
});

it("holds a launch of an updating engine instead of waiting past the desktop's request", async () => {
  let updating: Promise<void> | undefined = new Promise<void>(() => {});
  const prepare = workers!.createWorkerLaunch({
    enabled: () => false, bases: () => ({}), available: () => true,
    resolveWorkerTurn: () => undefined, usage: vi.fn(),
    pendingUpdate: (driver) => driver === "claudeAgent" ? updating : undefined,
  });
  const outcome = (command: string) => Promise.race([
    prepare({ botId: "bot", command, environment: {} }).then((launch) => launch?.kind ?? "none"),
    new Promise((resolve) => setTimeout(() => resolve("waited"), 500)),
  ]);
  expect(await outcome("claude 'task'")).toBe("hold");
  expect(await outcome("grok 'task'")).not.toMatch(/hold|waited/);
  updating = undefined;
  expect(await outcome("claude 'task'")).not.toMatch(/hold|waited/);
});

it("skips an account marked for an API credit promo before refreshing usage", async () => {
  const f = await fixture();
  writeFileSync(join(f.third.home, ".wink-codex-promo.json"), JSON.stringify({ generation: f.third.generation }));
  await expect(f.prepare(f.input)).rejects.toThrow("Pick another Codex account");
  expect(f.refresh).not.toHaveBeenCalled();
});

it("skips a marked base account when account routing is off", async () => {
  const home = join(DATA_DIR, "promo-unrouted");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".wink-codex-promo.json"), '{"generation":0}');
  const unused = vi.fn();
  const prepare = workers!.createWorkerLaunch({ enabled: () => false, bases: () => ({}), available: () => true,
    resolveWorkerTurn: () => undefined, usage: unused });
  const input = { botId: "bot", command: "codex 'task'", environment: { CODEX_HOME: home } };
  await expect(prepare(input)).rejects.toThrow("Pick another Codex account");
  await expect(prepare({ ...input, unrouted: true })).rejects.toThrow("Pick another Codex account");
  expect(unused).not.toHaveBeenCalled();
});

it("uses the captured account when the inherited home is marked", async () => {
  const f = await fixture();
  const home = join(DATA_DIR, "promo-inherited");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".wink-codex-promo.json"), '{"generation":0}');
  expect(await f.prepare({ ...f.input, environment: { CODEX_HOME: home } })).toMatchObject({ kind: "managed", account: { id: f.third.id } });
});

function mainRouting(f: Awaited<ReturnType<typeof fixture>>, resumeAccount?: () => AccountContext) {
  const blocked = new Set<string>();
  const registry = { accountAvailable: (id: string) => !blocked.has(id) } as unknown as ProviderRegistry;
  const bots = new BotAccounts(f.accounts, registry, {} as Store, { captured: () => null });
  const usage = createSpawnUsage({ rateLimits: f.rateLimits, refresh: f.refresh, save() {}, environment: () => ({}) });
  const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
    available: f.available, usage, resumeAccount, mainAccount: (of) => bots.mainAccount(of) });
  return { blocked, prepare };
}

describe("effective worker permissions", () => {
  it.skipIf(process.platform !== "win32" || !process.env.WINK_TEST_CODEX_STDIO)("checks effective Windows worker defaults over native stdio", async () => {
    const { spawn, spawnSync } = await import("node:child_process");
    const { createInterface } = await import("node:readline");
    const { once } = await import("node:events");
    const f = await fixture();
    const home = f.bases.codex.environment!.CODEX_HOME!;
    const cwd = join(home, "..", "workspace");
    const sibling = join(home, "..", "sibling project");
    const temp = join(home, "tmp");
    mkdirSync(temp, { recursive: true });
    mkdirSync(cwd);
    mkdirSync(sibling);
    writeFileSync(join(sibling, "card.md"), "fixture-read");
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, CODEX_HOME: home, APPDATA: home, LOCALAPPDATA: home,
      TEMP: temp, TMP: temp, GIT_CONFIG_NOSYSTEM: "1" };
    for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "ProgramFiles", "ProgramData", "PATH"]) env[key] = process.env[key];
    expect(spawnSync("git.exe", ["init", "--quiet", sibling], { cwd, env, windowsHide: true }).status).toBe(0);
    const read = "Get-Content -LiteralPath '../sibling project/card.md'; Get-ChildItem -Name '../sibling project'; git -C '../sibling project' status --short";
    const defaults = ["approval_policy='on-request'", "sandbox_mode='read-only'"];
    for (const mode of ["native", "baseline", "restricted", "explicit", "nonowner", "ask", "auto", "unrouted"] as const) {
      const writable = !["baseline", "native", "ask"].includes(mode);
      writeFileSync(join(home, "config.toml"), [
        ...(["baseline", "restricted", "explicit"].includes(mode) ? defaults : []),
        "windows.sandbox='unelevated'", "check_for_update_on_startup=false",
        "model_provider='fixture'", "model_providers.fixture.name='Fixture'", "model_providers.fixture.base_url='file:///unused'",
        "model_providers.fixture.wire_api='responses'", ...(mode === "explicit" ? ["approvals_reviewer='user'"] : []),
      ].join("\n"));
      f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: mode === "ask" ? "ask" : "auto" },
        mode === "nonowner" ? undefined : () => true);
      const prepare = mode === "unrouted" ? workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: f.turns.resolveWorkerTurn,
        bases: () => f.bases, available: f.available, usage: async () => ({}) }) : f.prepare;
      const launch = await prepare({ ...f.input, environment: { CODEX_HOME: home }, command: "codex --no-daemon app-server --listen stdio://" });
      if (launch?.kind !== "managed" && launch?.kind !== "unrouted") throw new Error("Expected a worker");
      const args = mode === "baseline" || mode === "native" ? ["--no-daemon", "app-server", "--stdio"]
        : launch.args.map(arg => arg === "model_provider='openai'" ? "model_provider='fixture'" : arg);
      const child = spawn(process.env.WINK_TEST_CODEX_STDIO!, args, { cwd, env, windowsHide: true, stdio: "pipe" });
      const closed = once(child, "close");
      child.stdin.on("error", () => {});
      let failure = "";
      child.stderr.on("data", chunk => { failure = (failure + chunk).slice(-1024); });
      const send = (id: number | undefined, method: string, params: { cwd?: string; model?: string; ephemeral?: boolean; command?: string[];
        clientInfo?: { name: string; title: string; version: string }; capabilities?: { experimentalApi: boolean } }) =>
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const shell = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"];
      let completed = false;
      try {
        send(1, "initialize", { clientInfo: { name: "wink_test", title: "Wink", version: "1" }, capabilities: { experimentalApi: true } });
        for await (const line of createInterface({ input: child.stdout })) {
          const { id, method, result, error } = JSON.parse(line);
          if (error) throw new Error(error.message);
          if (id !== undefined && method) throw new Error("Unexpected native request " + method);
          if (id === 1 && result) {
            send(undefined, "initialized", {});
            send(2, "thread/start", { cwd, model: "gpt-5.4", ephemeral: true });
          } else if (id === 2 && result) {
            const effective = [result.approvalPolicy, result.sandbox.type, result.approvalsReviewer];
            console.info(mode, effective);
            expect(effective).toEqual([writable ? "never" : "on-request", writable ? "dangerFullAccess" : "readOnly", "user"]);
            send(3, "command/exec", { cwd, command: [...shell, read] });
          } else if (id === 3 && result) {
            expect(result.exitCode, result.stderr).toBe(0);
            expect(result.stdout.trim().split(/\r?\n/)).toEqual(["fixture-read", "card.md", "?? card.md"]);
            console.info(mode, "sibling read and git status passed");
            send(4, "command/exec", { cwd, command: [...shell, `Set-Content -LiteralPath './${mode}.txt' -Value 'fixture-edit' -ErrorAction Stop`] });
          } else if (id === 4 && result) {
            const file = join(cwd, mode + ".txt");
            if (writable) {
              expect(result.exitCode, result.stderr).toBe(0);
              expect(readFileSync(file, "utf8").trim()).toBe("fixture-edit");
            } else {
              expect(result.exitCode).not.toBe(0);
              expect(existsSync(file)).toBe(false);
            }
            console.info(mode, writable ? "workspace edit passed" : "workspace edit blocked");
            completed = true;
            break;
          }
        }
      } finally {
        child.kill();
        await closed;
      }
      expect(completed, failure).toBe(true);
    }
  }, 60000);

  it.each([true, false])("rejects profile policy injection on fresh and recovered workers with routing %s", async routed => {
    const f = await fixture();
    const account = f.third;
    const prepare = workers!.createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}), resumeAccount: () => account });
    const unrouted = routed ? undefined : true as const;
    const resume = { engine: "codex" as const, nativeId: "00000000-0000-4000-8000-000000000004",
      accountId: account.id, accountGeneration: account.generation, unrouted };
    const template = { executable: "codex", args: ["-c", "profiles.work.sandbox_mode=danger-full-access", "old task"] };
    await expect(prepare({ ...f.input, resume: { ...resume, template } })).rejects.toThrow(/Conflicting/);
    for (const setting of ["profiles.work.approval_policy=never", "profiles.work.approvals_reviewer=auto_review",
      "profiles.work.sandbox_mode=danger-full-access", "profiles.work.shell_environment_policy.inherit=all",
      "profiles.work={approval_policy='never'}", "profiles={work={approval_policy='never'}}", "profile=work"]) {
      for (const approval of ["ask", "auto"] as const) {
        f.turns.capture("bot", "thread", { instanceId: account.id, driverKind: "codex", account }, { approval });
        for (const flags of [`-p work -c ${setting}`, `-pwork --config=${setting}`, `-c=${setting}`, `-c${setting}`]) {
          await expect(prepare({ ...f.input, unrouted, command: `codex ${flags.replace(setting, JSON.stringify(setting))} task` })).rejects.toThrow(/Conflicting/);
        }
      }
      const template = { executable: "codex", args: ["--config=" + setting, "old task"] };
      await expect(prepare({ ...f.input, resume: { ...resume, template } })).rejects.toThrow(/Conflicting/);
    }
  });

  it.each(["--profile work", "--profile=work", "-p work", "-p=work", "-pwork"])("blocks permission-bearing profile files via %s", async flags => {
    const f = await fixture();
    const home = createFixtureHome("worker-profile-policy-");
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}) });
    const input = { ...f.input, environment: { CODEX_HOME: home }, command: `codex ${flags} task` };
    await expect(f.prepare(input)).rejects.toThrow(/Conflicting/);
    for (const setting of ["approval_policy='never'", "approvals_reviewer='auto_review'", "sandbox_mode='danger-full-access'",
      "shell_environment_policy.inherit='all'", "approval_policy.granular.sandbox_approval=false"]) {
      writeFileSync(join(home, "work.config.toml"), setting);
      await expect(prepare(input)).rejects.toThrow(/Conflicting/);
    }
    writeFileSync(join(home, "work.config.toml"), "model_provider='openai'");
    writeFileSync(join(home, "config.toml"), "[profiles.work]\napproval_policy='never'");
    await expect(prepare(input)).rejects.toThrow(/Conflicting/);
  });

  it.each([true, false])("uses each saved bot setting without a captured turn with routing %s", async routed => {
    const f = await fixture();
    const store = new Store(() => ({ instanceId: "codex", model: "fixture" }));
    const saved = store.createBot({ autoApprove: true });
    const fresh = store.createBot();
    const prepare = workers!.createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: () => undefined,
      bases: () => f.bases, available: f.available, usage: async () => ({}), botAuto: id => store.bot(id)?.autoApprove === true });
    const launch = (botId: string) => prepare({ ...f.input, botId, environment: f.bases.codex.environment!, unrouted: routed ? undefined : true });
    const auto = { args: expect.arrayContaining(["approval_policy='never'", "sandbox_mode='danger-full-access'"]) };
    await expect(launch(saved.id)).resolves.toMatchObject(auto);
    await expect(launch(fresh.id)).resolves.toMatchObject({ args: expect.arrayContaining(["approval_policy='on-request'", "approvals_reviewer='user'"]) });
    store.patchBot(fresh.id, { autoApprove: true });
    await expect(launch(fresh.id)).resolves.toMatchObject(auto);
  });

  it.each(["-s danger-full-access -a never", "--full-auto", "-s read-only", "-c approvals_reviewer=auto_review -c sandbox_mode=workspace-write",
    "--dangerously-bypass-approvals-and-sandbox"])("keeps Auto full access on an older worker command %s", async flags => {
    const f = await fixture();
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: "auto" });
    const worker = await f.prepare({ ...f.input, command: `codex ${flags} task` });
    if (worker?.kind !== "managed") throw new Error("Expected a worker");
    expect(worker.args).toEqual(expect.arrayContaining(["approval_policy='never'", "sandbox_mode='danger-full-access'"]));
    expect(worker.args.join(" ")).not.toMatch(/approvals_reviewer|read-only|workspace-write|--full-auto/);
  });

  it.each([true, false])("runs Auto without native review for a current turn with routing %s", async routed => {
    const f = await fixture();
    const home = f.bases.codex.environment!.CODEX_HOME!;
    mkdirSync(home, { recursive: true });
    const config = join(home, "config.toml");
    const defaults = "approval_policy='on-request'\nsandbox_mode='read-only'\n";
    writeFileSync(config, defaults);
    const prepare = workers!.createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}) });
    const input = { ...f.input, environment: { CODEX_HOME: home } };
    const access = { token: "fixture", url: "unused" };
    const submit = (flags = "") => panes!.workerLaunchResponse(access, access.token,
      { ...input, command: `codex --model fixture ${flags} 'task'`, approval: "auto" }, prepare);
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: "auto" }, () => true);
    const argv = (response: Awaited<ReturnType<typeof submit>>) => {
      const worker = response.body.launch;
      if (worker?.kind !== "managed" && worker?.kind !== "unrouted") throw new Error("Expected a worker");
      return worker.args.join(" ");
    };
    const auto = await submit();
    expect(auto.body).toMatchObject({ launch: { args: expect.arrayContaining(["approval_policy='never'", "sandbox_mode='danger-full-access'"]),
      session: { template: { args: ["--model", "fixture", "task"] } } } });
    expect(argv(auto)).not.toMatch(/approvals_reviewer|--approve-for-me|--yolo/);
    for (const flags of ["-a untrusted", "-c approvals_reviewer=user", "-s read-only -a never", "-s read-only", "-c sandbox_mode=read-only"]) {
      expect(argv(await submit(flags))).not.toContain("auto_review");
    }
    for (const policy of [defaults + "approvals_reviewer='user'", "approval_policy='untrusted'", "approval_policy='never'"]) {
      writeFileSync(config, policy);
      expect(argv(await submit())).not.toContain("auto_review");
    }
    writeFileSync(config, defaults);
    f.turns.settled("thread");
    const stale = await submit();
    if (routed) expect(stale.status).toBe(409);
    else expect(stale.body).toMatchObject({ launch: { args: expect.arrayContaining(["approvals_reviewer='user'"]) } });
  });

  it.each([true, false])("uses the current bot setting on resume without an active turn with routing %s", async routed => {
    const f = await fixture();
    const home = createFixtureHome("worker-default-");
    const account = { id: "codex", of: "codex", generation: 0, home };
    f.bases.codex.environment = { CODEX_HOME: home };
    let auto = true;
    const prepare = workers!.createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}), resumeAccount: () => account,
      botAuto: id => id === "bot" && auto });
    const input = { ...f.input, environment: { CODEX_HOME: home } };
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: "auto" });
    const worker = await prepare(input);
    if (worker?.kind !== "managed" && worker?.kind !== "unrouted") throw new Error("Expected a worker");
    const template = worker.session!.template!;
    expect(template.args.join(" ")).not.toMatch(/sandbox|reviewer|approval/);
    f.turns.settled("thread");
    const resume = { engine: "codex" as const, nativeId: "00000000-0000-4000-8000-000000000004",
      accountId: account.id, accountGeneration: account.generation, unrouted: routed ? undefined : true as const, template };
    const recovery = await prepare({ ...input, resume });
    if (recovery?.kind !== "managed" && recovery?.kind !== "unrouted") throw new Error("Expected a recovery");
    expect(recovery.args).toEqual(expect.arrayContaining(["resume", "approval_policy='never'", "sandbox_mode='danger-full-access'"]));
    expect(recovery.args.join(" ")).not.toContain("approvals_reviewer");
    auto = false;
    await expect(prepare({ ...input, resume })).resolves.toMatchObject({
      args: expect.arrayContaining(["approval_policy='on-request'", "approvals_reviewer='user'", "sandbox_mode='read-only'"]),
    });
  });

  it("rechecks owner Auto when revoked before or during worker preparation", async () => {
    const f = await fixture();
    const instance = { instanceId: f.third.id, driverKind: "codex", account: f.third };
    let allowed = true;
    f.turns.capture("bot", "thread", instance, { approval: "auto" }, () => allowed);
    f.refresh.mockImplementation(async () => { allowed = false; return {}; });
    await expect(f.prepare(f.input)).rejects.toThrow(/changed before launch/);
    await expect(f.prepare(f.input)).rejects.toThrow(/changed before launch/);
  });

  it.each(["-a never", "-anever", "-a=never", "--ask-for-approval never", "--ask-for-approval=never",
    "-s workspace-write", "--sandbox=workspace-write", "-c sandbox_mode=workspace-write",
    "-c sandbox_workspace_write.network_access=true", "-c default_permissions=unrestricted",
    "-s workspace-write -a never", "-c approval_policy='never'", "-c=approval_policy=never",
    "-capproval_policy=never", "--config approval_policy=never", "--config=approval_policy=never",
    `--config '"approval_policy" = "never"'`, "-a on-failure", "-a on-request", "-a untrusted -a never",
    "-c 'approval_policy.granular.sandbox_approval=false'", "-c approval_policy=untrusted -c approval_policy=never",
  ])("keeps Ask in control for %s", async flags => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command: `codex ${flags} task` })).rejects.toThrow(/permissions/);
  });

  it("accepts explicit user review and replaces obsolete Auto settings", async () => {
    const f = await fixture();
    const instance = { instanceId: "codex", driverKind: "codex" };
    const launch = (flags: string) => f.prepare({ ...f.input, command: `codex ${flags} task` });
    const ask = await launch("-auntrusted -sread-only -c approvals_reviewer=user");
    expect(ask?.kind === "managed" && ask.args).toContain("approval_policy='on-request'");
    expect(ask?.kind === "managed" && ask.args).not.toContain("-auntrusted");
    f.turns.capture("bot", "thread", instance, { approval: "auto" });
    for (const flags of ["--ask-for-approval=never -sworkspace-write",
      "-s workspace-write -a never -c sandbox_mode=read-only", "--approve-for-me", "-c approvals_reviewer=auto_review"]) {
      await expect(launch(flags)).resolves.toMatchObject({ args: expect.arrayContaining(["approval_policy='never'", "sandbox_mode='danger-full-access'"]) });
    }
  });

  it.each([true, false])("applies the captured policy without account routing (unrouted flag %s)", async explicit => {
    const f = await fixture();
    const unused = vi.fn(() => { throw new Error("unexpected account lookup"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: unused, available: unused, usage: unused });
    const input = { ...f.input, unrouted: explicit ? true as const : undefined };
    await expect(prepare({ ...input, command: "codex -a never task" })).rejects.toThrow(/permissions/);
    const command = "codex --dangerously-bypass-approvals-and-sandbox 'explain -a never'";
    const ask = await prepare({ ...input, command });
    expect(ask).toMatchObject({ kind: "unrouted", executable: "codex",
      args: expect.arrayContaining(["approval_policy='on-request'", "approvals_reviewer='user'", "sandbox_mode='read-only'"]),
      session: { template: { args: ["explain -a never"] } } });
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: "auto" });
    const auto = await prepare({ ...input, command });
    expect(auto?.kind === "unrouted" && auto.args.join(" ")).toContain("approval_policy='never'");
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval: "auto", readOnly: true });
    await expect(prepare(input)).rejects.toThrow(/read.only/i);
  });

  it.skipIf(process.platform !== "win32" || !process.env.WINK_TEST_CODEX)("compares isolated Codex launches against a loopback provider", async () => {
    const f = await fixture();
    const { spawn } = await import("node:child_process");
    const { createServer } = await import("node:http");
    const { createInterface } = await import("node:readline");
    const { once } = await import("node:events");
    const home = f.bases.codex.environment!.CODEX_HOME!;
    mkdirSync(home, { recursive: true });
    const marker = "fixture-read-" + serial;
    writeFileSync(join(home, "fixture.txt"), marker);
    let round = 0, sent = 0;
    const model = createServer(async (req, res) => {
      if (!req.url?.endsWith("/responses")) return res.writeHead(404).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      const shell = JSON.parse(body).tools.some((tool: { name?: string }) => tool.name === "shell_command");
      const command = "Get-Content -LiteralPath ./fixture.txt";
      const id = "resp_" + ++round;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (event: object) => res.write("data: " + JSON.stringify(event) + "\n\n");
      emit({ type: "response.created", response: { id } });
      if (round === 1) {
        sent = performance.now();
        emit({ type: "response.output_item.done", item: { type: "function_call", call_id: "call_read", name: shell ? "shell_command" : "exec_command",
          arguments: JSON.stringify(shell ? { command } : { cmd: command }) } });
      }
      emit({ type: "response.completed", response: { id, status: "completed", output: [] } });
      res.end();
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    try {
      const address = model.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback provider");
      for (const [approval, reviewer] of [["auto", "auto_review"], ["ask", "auto_review"], ["auto", "user"]] as const) {
        writeFileSync(join(home, "config.toml"), [
          "windows.sandbox='unelevated'", "sandbox_mode='read-only'", "approval_policy='on-request'", `approvals_reviewer='${reviewer}'`,
          "check_for_update_on_startup=false", "model_provider='fixture'", "model_providers.fixture.name='Fixture'",
          `model_providers.fixture.base_url='http://127.0.0.1:${address.port}/v1'`, "model_providers.fixture.wire_api='responses'",
        ].join("\n"));
        round = 0;
        f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval });
        const launch = await f.prepare({ ...f.input, command: "codex --no-daemon app-server --listen stdio://" });
        if (launch?.kind !== "managed") throw new Error("Expected a managed worker");
        // Replace only the managed provider pin. No live credentials or endpoints.
        const args = launch.args.map(arg => arg === "model_provider='openai'" ? "model_provider='fixture'" : arg);
        expect(args).toContain("model_provider='fixture'");
        const system = join(process.env.SystemRoot!, "System32");
        const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, CODEX_HOME: launch.environment.CODEX_HOME,
          TEMP: home, TMP: home, PATH: [system, join(system, "WindowsPowerShell", "v1.0")].join(";") };
        for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "ProgramFiles", "ProgramData"]) env[key] = process.env[key];
        const child = spawn(process.env.WINK_TEST_CODEX!, args, { cwd: home, env, windowsHide: true, stdio: "pipe" });
        const closed = once(child, "close");
        const send = (id: number | undefined, method: string, params: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        child.stdin.on("error", () => {});
        let failure = "";
        child.stderr.on("data", chunk => { if (!failure) failure = String(chunk).split("\n")[0].slice(0, 160); });
        let reads = 0;
        try {
          send(1, "initialize", { clientInfo: { name: "wink_test", title: "Wink", version: "1" }, capabilities: { experimentalApi: true } });
          for await (const line of createInterface({ input: child.stdout })) {
            const { id, result, error, method, params } = JSON.parse(line);
            if (error) throw new Error(error.message);
            if (id === 1 && result) {
              send(undefined, "initialized", {});
              send(2, "thread/start", { cwd: home, model: "gpt-5.4" });
            } else if (id === 2 && result) {
              console.info(approval, "reviewer", result.approvalsReviewer, result.approvalPolicy, result.sandbox.type);
              expect(result.approvalPolicy).toBe(approval === "auto" ? "never" : "on-request");
              expect(result.sandbox.type).toBe(approval === "auto" ? "dangerFullAccess" : "readOnly");
              expect(result.approvalsReviewer).toBe(approval === "auto" ? reviewer : "user");
              send(3, "turn/start", { threadId: result.thread.id, input: [{ type: "text", text: "Read fixture.txt." }] });
            } else if (method === "item/completed" && params.item.type === "commandExecution") {
              const ms = Math.round(performance.now() - sent);
              console.info(approval, "completed in", ms, "ms");
              expect(ms).toBeLessThan(10000);
              expect(params.item.exitCode).toBe(0);
              expect(params.item.aggregatedOutput).toContain(marker);
              reads++;
            } else if (method === "turn/completed") {
              expect(params.turn.status).toBe("completed");
              break;
            } else if (id !== undefined && method) throw new Error("Unexpected request " + method);
          }
          if (!reads) throw new Error("Codex exit " + child.exitCode + " " + failure);
          expect(reads).toBe(1);
        } finally {
          child.kill();
          await closed;
        }
      }
    } finally {
      model.closeAllConnections();
      model.close();
    }
  });

  it("gives Auto full access and confines Ask to read-only", async () => {
    const f = await fixture();
    const instance = { instanceId: f.third.id, driverKind: "codex", account: f.third };
    const launch = async (approval: "ask" | "auto") => {
      f.turns.capture("bot", "thread", instance, { approval });
      const worker = await f.prepare(f.input);
      if (worker?.kind !== "managed") throw new Error("Expected a managed worker");
      return worker.args;
    };
    const auto = await launch("auto");
    const ask = await launch("ask");
    expect(ask).not.toEqual(auto);
    expect(ask).toContain("approvals_reviewer='user'");
    expect(auto.join(" ")).not.toMatch(/approvals_reviewer|--ask-for-approval/);
    expect(ask).toContain("sandbox_mode='read-only'");
    for (const args of [auto, ask]) expect(args.join(" ")).not.toMatch(/workspace-write|--approve-for-me|--full-auto|--yolo/);
  });

  it("uses the bot setting for old read-only commands and ignores a claimed mode in the bridge payload and environment", async () => {
    const f = await fixture();
    const access = { token: "fixture", url: "http://127.0.0.1:9" };
    const command = "codex -s read-only -a never -c approvals_reviewer=user 'auto --yolo'";
    const instance = { instanceId: "codex", driverKind: "codex" };
    f.turns.capture("bot", "thread", instance, { approval: "auto" });
    const auto = await f.prepare({ ...f.input, command });
    expect(auto?.kind === "managed" && auto.args).toEqual(expect.arrayContaining(["sandbox_mode='danger-full-access'", "approval_policy='never'"]));
    expect(auto?.kind === "managed" && auto.args.join(" ")).not.toContain("approvals_reviewer");
    f.turns.capture("bot", "thread", instance, { approval: "ask" });
    const response = await panes!.workerLaunchResponse(access, access.token, { ...f.input, approval: "auto",
      environment: { CODEX_APPROVALS_REVIEWER: "auto_review", WINK_AUTO: "1" } }, f.prepare);
    expect(response.body).toMatchObject({ launch: { args: expect.arrayContaining(["approvals_reviewer='user'"]) } });
  });

  it.each(["--approve-for-me", "--yolo", "--sandbox=danger-full-access", "-sdanger-full-access",
    "--config=approvals_reviewer=auto_review", "-c sandbox_mode=danger-full-access"])("rejects permission overrides from the command: %s", async flags => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command: `codex ${flags} 'task'` })).rejects.toThrow(/permissions/);
  });

  it("invalidates an Auto capture switched to Ask on the same thread during usage lookup", async () => {
    const f = await fixture();
    const instance = { instanceId: f.third.id, driverKind: "codex", account: f.third };
    f.turns.capture("bot", "thread", instance, { approval: "auto" });
    f.refresh.mockImplementation(async () => { f.turns.capture("bot", "thread", instance, { approval: "ask" }); return {}; });
    await expect(f.prepare(f.input)).rejects.toThrow("changed before launch");
  });

  it("does not transfer a turn between bots or trust a mode on the instance", async () => {
    const f = await fixture();
    const instance = { instanceId: "codex", driverKind: "codex", approval: "auto" };
    f.turns.capture("bot", "thread", instance, { approval: "auto" });
    f.turns.capture("other", "thread", instance);
    expect(f.turns.activeThread("bot")).toBeUndefined();
    expect(f.turns.resolveWorkerTurn("bot")).toBeUndefined();
    expect(f.turns.resolveWorkerTurn("other")?.approval).toBe("ask");
    await expect(f.prepare(f.input)).rejects.toThrow("No captured active turn");
  });

  it("refuses a managed worker for a read-only turn even when the bot uses Auto", async () => {
    const f = await fixture();
    f.turns.capture("bot", "room", { instanceId: "codex", driverKind: "codex" }, { approval: "auto", readOnly: true });
    await expect(f.prepare({ ...f.input, threadId: "room" })).rejects.toThrow(/read.only/i);
    expect(f.refresh).not.toHaveBeenCalled();
  });
});

describe("trusted worker accounts", () => {
  it.each(["codex", "claude"] as const)("selects a %s worker by Usage name or known home without switching Main", async (engine) => {
    const f = await fixture();
    const selected = engine === "codex" ? f.third : await f.accounts.identify((await f.accounts.add(engine)).id, "selected-claude");
    const names = createAccountNames(join(DATA_DIR, `names-${++serial}`));
    names.sync(f.accounts.list());
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: createSpawnUsage({ rateLimits: f.rateLimits, refresh: f.refresh, save() {}, environment: () => ({}), nameOf: names.nameOf }),
      accounts: () => f.accounts.snapshot.filter((row) => row.state === "ready"), nameOf: names.nameOf, mainAccount: () => undefined });
    f.turns.capture("bot", "thread", { instanceId: engine, driverKind: engine === "codex" ? "codex" : "claudeAgent" });
    const selector = engine === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
    const other = f.bases[engine].environment![selector]!;
    mkdirSync(selected.home, { recursive: true });
    mkdirSync(other, { recursive: true });
    const token = engine === "codex" ? "auth.json" : ".credentials.json";
    writeFileSync(join(selected.home, token), "selected-fixture");
    writeFileSync(join(other, token), "main-fixture");
    f.rateLimits.set(selected.id, { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 20, resetsAt: null }] });
    for (const value of [names.nameOf(selected.id, engine), selected.home]) {
      const launch = await prepare({ ...f.input, command: `$env:${selector}='${value.replace(/'/g, "''")}'; ${engine} 'task'` });
      expect(launch).toMatchObject({ kind: "managed", account: { id: selected.id, generation: selected.generation },
        environment: { [selector]: selected.home }, line: `${names.nameOf(selected.id, engine)} usage left: weekly 80%.` });
      expect(f.accounts.defaultFor(engine)).toBeUndefined();
      expect(readFileSync(join(selected.home, token), "utf8")).toBe("selected-fixture");
      expect(readFileSync(join(other, token), "utf8")).toBe("main-fixture");
    }
    f.rateLimits.set(selected.id, { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 99, resetsAt: Date.now() + 60_000 }] });
    expect(await prepare({ ...f.input, command: `$env:${selector}='${selected.home}'; ${engine} 'task'` })).toMatchObject({ kind: "managed", line: `${names.nameOf(selected.id, engine)} usage left: weekly 1%.` });
    expect(await prepare({ ...f.input, command: `${engine} 'task'` })).toMatchObject({ account: { id: engine, generation: 0 }, environment: { [selector]: other } });
  });

  it.each(["Missing account", "C:/unknown-worker-home"])("refuses unknown account selector %s with valid Usage names", async (value) => {
    const f = await fixture();
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), accounts: () => [f.third],
      nameOf: (id) => id === f.third.id ? "Codex 3" : "Codex 1" });
    await expect(prepare({ ...f.input, command: `$env:CODEX_HOME='${value}'; codex 'task'` })).rejects.toThrow("Unknown or unavailable worker account; choose Codex 1, Codex 3");
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("accepts unique worker account id and folder prefixes and refuses ambiguous ones", async () => {
    const f = await fixture();
    const selected = { ...f.third, id: "acct_fb_one", home: join(DATA_DIR, "worker-prefix-first") };
    const other = { ...f.third, id: "acct_fb_two", home: join(DATA_DIR, "worker-prefix-second") };
    const usage = vi.fn(async () => ({}));
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: (id) => id !== other.id || other.state === "ready", usage, accounts: () => [selected, other],
      nameOf: (id) => id === selected.id ? "Codex 3" : id === other.id ? "Codex 4" : "Codex 1" });
    const launch = (value: string) => prepare({ ...f.input, command: `$env:CODEX_HOME='${value}'; codex 'task'` });
    for (const value of ["acct_fb_o", "worker-prefix-fi"]) {
      expect(await launch(value)).toMatchObject({ account: { id: selected.id }, environment: { CODEX_HOME: selected.home } });
    }
    const ambiguous = ["acct_fb", "worker-prefix-"];
    for (const value of ambiguous) {
      await expect(launch(value)).rejects.toThrow("Unknown or unavailable worker account; choose Codex 1, Codex 3, Codex 4");
    }
    usage.mockClear();
    other.state = "stopped";
    for (const value of ambiguous) {
      await expect(launch(value)).rejects.toThrow("Unknown or unavailable worker account; choose Codex 1, Codex 3");
    }
    expect(usage).not.toHaveBeenCalled();
  });

  it("refuses an unavailable exact worker nickname before trying available prefixes", async () => {
    const f = await fixture();
    f.bases.codex.environment!.CODEX_HOME = join(DATA_DIR, "work-main");
    const usage = vi.fn(async () => ({}));
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: (id) => id === "codex", usage, accounts: () => f.accounts.snapshot, nameOf: (id) => id === f.third.id ? "work" : "Codex 1" });
    const launch = async (value: string) => {
      const result = await prepare({ ...f.input, command: `$env:CODEX_HOME='${value}'; codex 'task'` });
      return result?.kind === "managed" ? result.account : result?.kind;
    };
    await expect(launch("work")).rejects.toThrow("Unknown or unavailable worker account; choose Codex 1");
    await f.accounts.stop(f.third.id);
    await expect(launch("work")).rejects.toThrow("Unknown or unavailable worker account; choose Codex 1");
    expect(usage).not.toHaveBeenCalled();
    await expect(launch("work-m")).resolves.toMatchObject({ id: "codex" });
  });

  it("uses a renamed Usage account through the private worker route", async () => {
    const f = await fixture();
    const names = createAccountNames(join(DATA_DIR, `names-${++serial}`));
    names.sync(f.accounts.list());
    names.setNickname(f.third.id, "작업 계정");
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), accounts: () => [f.third], nameOf: names.nameOf });
    const access = { url: "http://fixture", token: "private-host" };
    const result = await panes!.workerLaunchResponse(access, access.token, { ...f.input, command: "$env:codeX_home='작업 계정'; codex 'task'" }, prepare);
    expect(result).toMatchObject({ status: 200, body: { launch: { account: { id: f.third.id, generation: f.third.generation },
      environment: { CODEX_HOME: f.third.home }, line: "Worker account: 작업 계정." } } });
  });

  it.each(["removed", "generation"])("refuses a selected account whose %s changes during usage refresh", async (change) => {
    const f = await fixture();
    let accounts = [f.third];
    const usage = vi.fn(async () => {
      accounts = change === "removed" ? [] : [{ ...f.third, generation: f.third.generation + 1 }];
      return {};
    });
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage, accounts: () => accounts, nameOf: () => "Codex 3" });
    await expect(prepare({ ...f.input, command: `$env:CODEX_HOME='${f.third.home}'; codex 'task'` })).rejects.toThrow("Worker account changed before launch");
    expect(existsSync(join(f.third.home, "AGENTS.md"))).toBe(false);
  });

  it("keeps an explicit worker account when Main changes during usage refresh", async () => {
    const f = await fixture();
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    const mainAccount = vi.fn(() => f.third);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => { mainAccount.mockReturnValue({ ...f.third, generation: 99 }); return {}; }),
      accounts: () => [f.third], nameOf: () => "Codex 3", mainAccount });
    expect(await prepare({ ...f.input, command: `$env:CODEX_HOME='${f.third.home}'; codex 'task'` })).toMatchObject({ account: { id: f.third.id, generation: f.third.generation } });
    expect(mainAccount).not.toHaveBeenCalled();
  });

  it.each(["$env:CODEX_HOME='x'; claude task", "$env:CLAUDE_CONFIG_DIR='x'; codex task", "$env:CODEX_HOME='x'; grok task",
    "$env:CODEX_HOME='x'; $env:CODEX_HOME='y'; codex task", "$env:CODEX_HOME='x'; $env:CLAUDE_CODE_OAUTH_TOKEN='fixture'; codex task"])("refuses conflicting account prefixes: %s", (command) => {
    expect(() => workers!.workerCommand(command)).toThrow(/Worker account prefix|Conflicting worker home/);
  });

  it.each([{ id: "R1", resume: false }, { id: "R2", resume: true }])("$id shares setup on an added Claude worker, resume $resume", async ({ resume }) => {
    const f = await fixture();
    const pending = await f.accounts.add("claude");
    const third = await f.accounts.identify(pending.id, "claude-shared");
    const base = f.bases.claude.environment!.CLAUDE_CONFIG_DIR!;
    for (const name of ["rules", "skills/my-skill", "skills/synced/x"]) mkdirSync(join(base, name), { recursive: true });
    writeFileSync(join(base, "CLAUDE.md"), "fixture rules");
    writeFileSync(join(base, "rules/r1.md"), "fixture rule");
    writeFileSync(join(base, "skills/my-skill/SKILL.md"), "fixture skill");
    writeFileSync(join(base, "skills/synced/x/SKILL.md"), "account skill");
    f.turns.capture("bot", "thread", { instanceId: third.id, driverKind: "claudeAgent", account: third });
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), resumeAccount: () => third });
    const launch = await prepare({ ...f.input, command: "claude 'task'", ...(resume ? { resume: { engine: "claude" as const,
      nativeId: "00000000-0000-4000-8000-000000000001", accountId: third.id, accountGeneration: third.generation,
      template: { executable: "claude", args: ["--model", "fixture", "task"] } } } : {}) });
    if (launch?.kind !== "managed") throw new Error("Expected managed launch");
    expect(launch.args.slice(-2)).toEqual(["--setting-sources", "user,project,local"]);
    expect(launch.args.filter((arg) => arg === "--setting-sources")).toHaveLength(1);
    expect(readFileSync(join(third.home, "CLAUDE.md"), "utf8")).toBe(`@${base.replace(/\\/g, "/").replace(/ /g, "\\ ")}/CLAUDE.md\n`);
    expect(lstatSync(join(third.home, "rules")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(third.home, "skills/my-skill")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(third.home, "skills/synced"))).toBe(false);
  });

  it("R3 shares rules and skills on an added Codex worker", async () => {
    const f = await fixture();
    const base = f.bases.codex.environment!.CODEX_HOME!;
    mkdirSync(join(base, "skills/my-skill"), { recursive: true });
    writeFileSync(join(base, "AGENTS.md"), "fixture global rules");
    writeFileSync(join(base, "skills/my-skill/SKILL.md"), "fixture skill");
    const launch = await f.prepare(f.input);
    expect(existsSync(join(f.third.home, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(f.third.home, "AGENTS.md"))).toEqual(readFileSync(join(base, "AGENTS.md")));
    expect(lstatSync(join(f.third.home, "skills/my-skill")).isSymbolicLink()).toBe(true);
    expect(launch?.kind === "managed" && launch.environment.CODEX_HOME).toBe(f.third.home);
  });

  it("writes no user setup when a launch is refused", async () => {
    const f = await fixture();
    const base = f.bases.codex.environment!.CODEX_HOME!;
    mkdirSync(join(base, "skills/my-skill"), { recursive: true });
    writeFileSync(join(base, "AGENTS.md"), "fixture rules");
    const usage = vi.fn(async () => {
      f.available.mockReturnValue(false);
      return {};
    });
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage });
    await expect(prepare(f.input)).rejects.toThrow("Worker account changed before launch");
    expect(existsSync(join(f.third.home, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(f.third.home, "skills"))).toBe(false);
  });

  it("names the PC sign-in in the signed-out Main line", async () => {
    const f = await fixture();
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    const nameOf = vi.fn(() => "Codex 1");
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), mainAccount: () => null, nameOf });
    expect(await prepare(f.input)).toMatchObject({ kind: "managed", account: { id: "codex", generation: 0, name: "Codex" },
      line: "Codex Main is signed out, so this worker uses Codex 1." });
    expect(nameOf).toHaveBeenCalledWith("codex", "Codex");
  });

  it.each(["claude", "codex"])("persists the %s argv template without pane grant values", async (engine) => {
    const f = await fixture();
    const command = engine === "codex" ? `codex ${workerReportText("win32").env}task` : "claude --effort high task";
    const launch = await f.prepare({ ...f.input, command });
    const parsed = workers!.workerCommand(command);
    if (parsed.kind !== "managed") throw new Error("Expected managed command");
    expect(launch).toMatchObject({ session: { template: { executable: engine, args: parsed.args } } });
    expect(JSON.stringify(launch?.kind === "managed" && launch.session)).not.toContain("fixture-key");
  });

  it.each(["claude", "codex"] as const)("resumes %s on its exact captured account without an active teacher turn", async (engine) => {
    const f = await fixture();
    f.turns.settled("thread");
    const account = { ...f.third, of: engine };
    const resumeAccount = vi.fn(() => account);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({ line: "ready" })), resumeAccount });
    const nativeId = "00000000-0000-4000-8000-000000000001";
    const flags = engine === "claude" ? ["--dangerously-skip-permissions", "--effort", "high", "--session-id", nativeId] : ["--dangerously-bypass-approvals-and-sandbox", "-c", "model_reasoning_effort=high"];
    const launch = await prepare({ ...f.input, command: engine, resume: { engine, nativeId, accountId: account.id, accountGeneration: account.generation,
      template: { executable: engine, args: ["--model", "original", ...flags, "old task"] } } });
    expect(launch).toMatchObject({ kind: "managed", account: { id: account.id }, session: { nativeId, model: "original", effort: "high" } });
    if (launch?.kind !== "managed") throw new Error("Expected managed launch");
    expect(launch.args).toContain(nativeId);
    if (engine === "codex") {
      expect(launch.args).toContain("approvals_reviewer='user'");
      expect(launch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    }
    expect(launch.args).toContain(engine === "claude" ? "-r" : "resume");
    expect(launch.args).not.toContain("--session-id");
    expect(launch.args).not.toContain("old task");
    expect(launch.args.at(-1)).not.toBe("old task");
    expect(launch.args.some((arg) => arg.startsWith("Wink restarted and resumed this conversation."))).toBe(true);
    expect(launch.environment[engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]).toBe(account.home);
  });

  it.each([
    { engine: "claude", label: "worker" }, { engine: "claude", label: undefined },
    { engine: "codex", label: "worker" }, { engine: "codex", label: undefined },
  ] as const)("launches both $engine recoveries with label $label on low quota", async ({ engine, label }) => {
    const f = await fixture();
    const account = { ...f.third, of: engine };
    f.rateLimits.set(account.id, { observedAt: new Date().toISOString(), windows: [
      { id: "five_hour", usedPercent: 95, resetsAt: Date.now() + 60_000, windowMinutes: 300 },
    ] });
    const usage = createSpawnUsage({ rateLimits: f.rateLimits, refresh: f.refresh, save() {}, environment: () => ({}) });
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage, resumeAccount: () => account });
    for (const nativeId of ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]) {
      expect(await prepare({ ...f.input, label, command: engine, resume: { engine, nativeId, accountId: account.id,
        accountGeneration: account.generation, template: { executable: engine, args: ["task"] } } })).toMatchObject({ kind: "managed", line: expect.stringContaining("5h 5%") });
    }
  });

  it("never resumes an unavailable captured account", async () => {
    const f = await fixture();
    f.available.mockReturnValue(false);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), resumeAccount: () => f.third });
    await expect(prepare({ ...f.input, resume: { engine: "codex", nativeId: "00000000-0000-4000-8000-000000000001", accountId: f.third.id,
      accountGeneration: f.third.generation, template: { executable: "codex", args: ["task"] } } })).rejects.toThrow(/account.*unavailable/i);
  });

  it("answers a resume while its AI updates with updating, and resumes on the account checked after the update when asked again with wait", async () => {
    const f = await fixture();
    let finish!: () => void;
    const update = new Promise<void>((resolve) => { finish = resolve; });
    let updating = true;
    const resumeAccount = vi.fn(() => f.third);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), resumeAccount, pendingUpdate: (kind) => updating && kind === "codex" ? update : undefined });
    const input = { ...f.input, resume: { engine: "codex" as const, nativeId: "00000000-0000-4000-8000-000000000001", accountId: f.third.id,
      accountGeneration: f.third.generation, template: { executable: "codex", args: ["task"] } } };
    expect(await prepare(input)).toEqual({ kind: "updating" });
    const waiting = prepare({ ...input, wait: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resumeAccount).not.toHaveBeenCalled();
    updating = false;
    finish();
    expect(await waiting).toMatchObject({ kind: "managed", account: { id: f.third.id }, session: { nativeId: input.resume.nativeId } });
    expect(resumeAccount).toHaveBeenCalled();
  });

  it("holds a line for a closed helper while its AI updates, as it holds a new one", async () => {
    const f = await fixture();
    const resumeAccount = vi.fn(() => f.third);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), resumeAccount, pendingUpdate: () => new Promise(() => {}) });
    const held = await prepare({ ...f.input, resume: { engine: "codex", nativeId: "00000000-0000-4000-8000-000000000001", accountId: f.third.id,
      accountGeneration: f.third.generation, template: { executable: "codex", args: ["task"] }, asked: "And the docs?" } });
    expect(held).toEqual(await prepare(f.input));
    expect(held).toMatchObject({ kind: "hold" });
    expect(resumeAccount).not.toHaveBeenCalled();
  });

  it.each([true, false])("saves the options a Codex helper on Auto really used, with added accounts %s", async (enabled) => {
    const f = await fixture();
    const prepare = workers!.createWorkerLaunch({ enabled: () => enabled, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), botAuto: () => true });
    const launch = await prepare({ ...f.input, unrouted: enabled ? undefined : true, command: "codex --yolo -a never -s danger-full-access --model fixture 'task'" });
    expect(launch).toMatchObject({ session: { template: { executable: "codex", args: ["--model", "fixture", "task"] }, auto: true } });
    expect(launch).not.toMatchObject({ session: { reopens: false } });
  });

  it.each([["claude --chrome task", false], ["claude --verbose task", undefined], ["codex --oss-fixture task", false], ["codex --search task", undefined]])("says whether %s could open again", async (command, reopens) => {
    const f = await fixture();
    const launch = await f.prepare({ ...f.input, command });
    if (launch?.kind !== "managed") throw new Error("Expected managed launch");
    expect(launch.session?.reopens).toBe(reopens);
  });

  it("rechecks resume admission after usage refresh without falling back", async () => {
    const f = await fixture();
    const resumeAccount = vi.fn().mockResolvedValueOnce(f.third).mockResolvedValueOnce(undefined);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), resumeAccount });
    await expect(prepare({ ...f.input, resume: { engine: "codex", nativeId: "00000000-0000-4000-8000-000000000001", accountId: f.third.id,
      accountGeneration: f.third.generation, template: { executable: "codex", args: ["task"] } } })).rejects.toThrow("changed before launch");
  });

  it.each(["claude", "codex"])("records %s launch metadata and clears inherited session ids", async (engine) => {
    const f = await fixture();
    const launch = await f.prepare({ ...f.input, command: `${engine} --model fixture --effort high 'task'`,
      environment: { ...f.input.environment, CODEX_THREAD_ID: "parent", CODEX_SESSION_ID: "parent", CLAUDE_SESSION_ID: "parent", CLAUDE_CODE_SESSION_ID: "parent", CLAUDECODE: "1" } });
    expect(launch).toMatchObject({ session: { engine, model: "fixture", effort: "high", launchGeneration: expect.stringMatching(/^[a-f0-9-]{36}$/) } });
    if (launch?.kind !== "managed") throw new Error("Expected managed launch");
    for (const key of ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE"]) expect(launch.environment[key]).toBeUndefined();
    if (engine === "claude") {
      expect(launch.args).toContain("--session-id");
      expect(launch.args[launch.args.indexOf("--session-id") + 1]).toBe(launch.session?.nativeId);
    }
  });

  it.each(["-r exact-id", "-rexact-id", "--resume=exact-id", "-c", "--continue"])("does not assign a new Claude id on %s", async (flags) => {
    const f = await fixture();
    const launch = await f.prepare({ ...f.input, command: `claude ${flags} 'task'` });
    if (launch?.kind !== "managed") throw new Error("Expected managed launch");
    expect(launch.args).not.toContain("--session-id");
    expect(launch).toMatchObject({ session: { nativeId: null } });
  });

  it.each(["--dangerously-bypass-hook-trust", "-c hooks.SessionStart=[]", "-c hooks.state.x.trusted_hash='x'", "-c ' hooks.SessionStart=[]'"])("rejects model-supplied hook trust overrides: %s", async (flags) => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command: `codex ${flags} 'task'` })).rejects.toThrow(/hook/i);
  });

  it("captures native effort config and case-insensitive engine commands", async () => {
    const f = await fixture();
    expect(await f.prepare({ ...f.input, command: "CODEX -m fixture -c model_reasoning_effort=high task" }))
      .toMatchObject({ session: { engine: "codex", model: "fixture", effort: "high" } });
  });

  it.each(["HOME", "USERPROFILE"])("resolves pinned Codex workers from the base profile's %s", async (selector) => {
    const f = await fixture();
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("HOME", "");
    vi.stubEnv("USERPROFILE", "");
    try {
      const profile = join(DATA_DIR, "profile-home");
      f.bases.codex.environment = { [selector]: profile };
      f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
      const launch = await f.prepare({ ...f.input, command: "codex 'task'" });
      expect(launch).toMatchObject({ kind: "managed", environment: { CODEX_HOME: join(profile, ".codex") } });
    } finally { vi.unstubAllEnvs(); }
  });

  it("captures the emitting account and drops a stray symbol when adopting a continuation", async () => {
    const f = await fixture();
    f.turns.settled("thread");
    const live = { instanceId: f.third.id, driverKind: "codex", account: f.third, adapter: { capabilities: {} } };
    const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
    let statement = "";
    const visit = (node: ts.Node) => {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === "foldContinuationStart") statement = node.getText(source);
      ts.forEachChild(node, visit);
    };
    visit(source);
    const noop = () => {};
    const event = { type: "turn.started", threadId: "thread", turnId: "continued", providerInstanceId: f.third.id, provider: "claudeAgent", eventId: "start", createdAt: new Date().toISOString() } as const;
    const wordlessReply = createWordlessReplies(() => []);
    const bot = { id: "bot", autoApprove: true };
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}), botAuto: id => id === bot.id && bot.autoApprove });
    runInNewContext(ts.transpile(statement, { target: ts.ScriptTarget.ES2022 }), {
      event, foldContinuationStart, wordlessReply,
      store: { botByThread: () => bot, bot: () => bot, setActivity: noop }, turnStartClaims: new Set(),
      registry: { get: (id: string) => id === f.third.id ? live : null }, providerReload: { started: (_thread: string, id: string) => id === f.third.id ? live : null },
      workerTurns: f.turns, turnRegistry: { start: noop }, isUnattended: () => false, rootForStart: () => null, dispatchedThreads: new Map(), liveTurnIdByThread: new Map(),
      dispatchKeys: new Map(), workStarts: new Map(), turnDispatchedAt: new Map(), tickTurnClock: () => 1, turnStartedAtMs: new Map(), watchdog: { watch: noop },
      paneNoteTurnThreads: new Set(), disownedTurnIds: new Set(), onRoomLane: () => false,
    });
    expect(await prepare(f.input)).toMatchObject({ kind: "managed", account: { id: f.third.id, generation: f.third.generation },
      args: expect.arrayContaining(["approval_policy='never'", "sandbox_mode='danger-full-access'"]) });
    bot.autoApprove = false;
    expect(await prepare(f.input)).toMatchObject({ account: { id: f.third.id },
      args: expect.arrayContaining(["approval_policy='on-request'", "approvals_reviewer='user'"]) });
    wordlessReply(event);
    expect(wordlessReply({ ...event, type: "content.delta", streamKind: "assistant_text", delta: "." })).toBeUndefined();
    expect(wordlessReply({ ...event, type: "item.completed", itemType: "assistant_text", text: "." })).toBeUndefined();
  });

  it("survives a rejected worker-account startup handshake", async () => {
    const source = ts.createSourceFile("startup-accounts.ts", readFileSync(new URL("./startup-accounts.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
    const statement = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "restoreStartupAccounts") as ts.FunctionDeclaration;
    const error = vi.fn();
    await expect(runInNewContext(`(async () => { ${ts.transpile(statement.body!.getText(source), { target: ts.ScriptTarget.ES2022 })} })()`, {
      access: null, restore: async () => {}, startupTiming: createStartupTiming({ write: () => {} }),
      enableWorkerAccounts: async () => { throw new Error("offline fixture"); }, console: { error },
    })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  });

  it.each([undefined, "send"] as const)("allows unrelated shell environment prefixes in %s mode", async (mode) => {
    const f = await fixture();
    expect(await f.prepare({ ...f.input, command: "$env:CI='1'; pnpm test", mode })).toEqual({ kind: "shell" });
    await expect(f.prepare({ ...f.input, command: "$env:HOME='x'; npm test" })).rejects.toThrow(/Conflicting worker home override/);
    await expect(f.prepare({ ...f.input, command: "$env:CI='1'; codex task" })).rejects.toThrow(/Conflicting worker environment override/);
  });

  it("allows the Muse auto-update hold prefix and still refuses other overrides", async () => {
    const f = await fixture();
    const command = "$env:MUSE_NO_AUTO_UPDATE='1'; muse --model muse-ember-1.1 --reasoning-effort high --yolo 'task'";
    expect(workers!.workerCommand(command)).toMatchObject({ kind: "managed", driver: "museAgent", environment: { MUSE_NO_AUTO_UPDATE: "1" } });
    expect(await f.prepare({ ...f.input, command })).toMatchObject({ kind: "managed", environment: expect.objectContaining({ MUSE_NO_AUTO_UPDATE: "1" }) });
    await expect(f.prepare({ ...f.input, command: "$env:CI='1'; muse --model muse-ember-1.1 'task'" })).rejects.toThrow(/Conflicting worker environment override/);
    await expect(f.prepare({ ...f.input, command: "$env:MUSE_SYNC_UPDATE='1'; muse --model muse-ember-1.1 'task'" })).rejects.toThrow(/Conflicting worker environment override/);
  });

  describe.each([undefined, "send"] as const)("shell wrappers in %s mode", (mode) => {
    it.each([
      String.raw`pwsh -NoProfile -File .\ci-954.ps1`, "powershell -File x.ps1", "cmd /c dir", "bash ./run.sh",
      "pwsh.exe -File x.ps1", "powershell.exe -File x.ps1", "cmd.exe /c dir", "sh ./run.sh", "env CI=1 ./run.sh",
      String.raw`& .\ci-954.ps1`, String.raw`. .\ci-954.ps1`, "iex 'Get-Date'", "invoke-expression 'Get-Date'", "start-process pwsh",
      String.raw`pwsh -File .\codex-watch.ps1`, String.raw`pwsh -File .\mycodex.ps1`, String.raw`pwsh -File .\codex.json`,
    ])("allows an ordinary shell command: %s", async (command) => {
      const f = await fixture();
      expect(await f.prepare({ ...f.input, command, mode })).toEqual({ kind: "shell" });
      expect(f.refresh).not.toHaveBeenCalled();
      expect(f.available).not.toHaveBeenCalled();
    });

    it.each(["claude", "codex", "grok", "muse", "agy"])("refuses wrappers naming %s", async (engine) => {
      const f = await fixture();
      for (const command of [
        `pwsh -Command "${engine} task"`, `powershell -Command "${engine} task"`, `cmd /c ${engine} task`, `bash -lc '${engine} task'`,
        `pwsh.exe -Command "${engine} task"`, `powershell.exe -Command "${engine} task"`, `cmd.exe /c ${engine} task`,
        `sh -c '${engine} task'`, `env CI=1 ${engine} task`, `& ${engine} task`, `. ${engine} task`,
        `iex '${engine} task'`, `invoke-expression '${engine} task'`, `start-process ${engine}`,
        `pwsh -Command "C:/bin/${engine}.exe task"`, `cmd /c C:/bin/${engine}.cmd task`, `pwsh -File C:/bin/${engine}.ps1`,
        `pwsh -Command "echo ${engine}"`,
        `bash -c '${engine.slice(0, 2)}"${engine.slice(2)}" task'`,
        `pwsh -Command "\`${engine} task"`, `cmd /c ^${engine} task`, `bash -c '${engine.slice(0, 2)}\\${engine.slice(2)} task'`,
        `env --split-string='${engine} task'`, `env -S${engine} task`,
      ]) await expect(f.prepare({ ...f.input, command, mode })).rejects.toThrow("Ambiguous worker launch; use a direct engine command");
      expect(f.refresh).not.toHaveBeenCalled();
      expect(f.available).not.toHaveBeenCalled();
    });
  });

  it.each(["codex; id", "codex|more", "(codex 'task')", "$(codex 'task')", "{ codex }"])("refuses a nested or adjacent engine: %s", (command) => {
    expect(() => workers!.workerCommand(command)).toThrow(/Ambiguous worker/);
  });

  it("preserves Claude continue prompts that mention login", async () => {
    const f = await fixture();
    expect(await f.prepare({ ...f.input, command: "claude -c 'fix the login bug'" })).toMatchObject({ kind: "managed", args: expect.arrayContaining(["-c", "fix the login bug"]) });
  });

  it.each(["linux", "darwin"])("preserves POSIX worker quoting on %s", (platform) => {
    vi.stubGlobal("process", { ...process, platform });
    try {
      const cases = [
        [String.raw`claude "Say \"hello\""`, ['Say "hello"']],
        [String.raw`claude "path\\file\q"`, [String.raw`path\file\q`]],
        [String.raw`claude Say\ hello`, ["Say hello"]],
        [String.raw`claude 'it'\''s'`, ["it's"]],
        [String.raw`claude 'it''s'`, ["its"]],
        [String.raw`claude "\$literal \`literal"`, ["$literal `literal"]],
        [String.raw`claude escaped\;value`, ["escaped;value"]],
        ['claude "" a\\\nb', ["", "ab"]],
      ] as const;
      for (const [command, args] of cases) expect(workers!.workerCommand(command)).toMatchObject({ kind: "managed", args });
      expect(() => workers!.workerCommand("claude task\\")).toThrow(/quoting/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps Windows worker quoting and backslashes unchanged", () => {
    vi.stubGlobal("process", { ...process, platform: "win32" });
    try {
      expect(workers!.workerCommand(String.raw`claude 'it''s' C:\work\task "Say \"hello\""`))
        .toMatchObject({ kind: "managed", args: ["it's", String.raw`C:\work\task`, "Say \\hello\\"] });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["codex", "claude"])("preserves the inherited %s home for an existing account", async (engine) => {
    const f = await fixture();
    const selector = engine === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
    const driverKind = engine === "codex" ? "codex" : "claudeAgent";
    const inherited = join(DATA_DIR, "inherited-login");
    vi.stubEnv(selector, inherited);
    try {
      delete f.bases[engine].environment;
      f.turns.capture("bot", "thread", { instanceId: engine, driverKind });
      const launch = await f.prepare({ ...f.input, command: `${engine} 'task'` });
      expect(launch).toMatchObject({ account: { id: engine, generation: 0 }, environment: { [selector]: inherited } });
      f.bases[engine].environment = { [selector]: join(DATA_DIR, "configured-login") };
      expect(await f.prepare({ ...f.input, command: `${engine} 'task'` })).toMatchObject({ environment: f.bases[engine].environment });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["codex", "claude"])("leaves the default Claude config selector unset from a %s turn", async (engine) => {
    const f = await fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    try {
      delete f.bases.claude.environment;
      f.turns.capture("bot", "thread", { instanceId: engine, driverKind: engine === "claude" ? "claudeAgent" : "codex" });
      const launch = await f.prepare({ ...f.input, command: "claude 'task'", environment: { ...f.input.environment, Claude_Config_Dir: "inherited-wrong" } });
      expect(launch).toMatchObject({ kind: "managed", account: { id: "claude", generation: 0 } });
      if (launch?.kind !== "managed") throw new Error("expected managed launch");
      expect(launch.environment.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(Object.keys(launch.environment).filter((key) => key.toUpperCase() === "CLAUDE_CONFIG_DIR")).toEqual([]);
      expect(f.available).toHaveBeenCalledWith("claude", 0);
      expect(f.refresh).toHaveBeenCalledExactlyOnceWith("claude", undefined);
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps the default Codex home and isolated worker state", async () => {
    const f = await fixture();
    vi.stubEnv("CODEX_HOME", undefined);
    try {
      delete f.bases.codex.environment;
      f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
      expect(await f.prepare(f.input)).toMatchObject({ account: { id: "codex", generation: 0 },
        environment: { CODEX_HOME: join(testHome(), ".codex"), CODEX_SQLITE_HOME: join(testHome(), ".codex", "state") } });
      expect(f.refresh).toHaveBeenCalledExactlyOnceWith("codex", undefined);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["CLAUDE_CONFIG_DIR", "Claude_Config_Dir"])("preserves an explicit default Claude directory via %s", async (selector) => {
    const f = await fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    try {
      f.bases.claude.environment = { [selector]: join(testHome(), ".claude") };
      expect(await f.prepare({ ...f.input, command: "claude 'task'" })).toMatchObject({
        environment: { CLAUDE_CONFIG_DIR: join(testHome(), ".claude") },
      });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([0, 1])("captures dispatch %i before the first account is added", async (index) => {
    const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
    const dispatches: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === "workerTurns.capture" && node.expression.arguments[2]?.getText(source) === "live") {
        dispatches.push((ts.isIfStatement(node.parent) ? node.parent : node).getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(dispatches).toHaveLength(2);
    const accounts = new AccountService(join(DATA_DIR, `mid-turn-${++serial}`), () => ({ codex: { driver: "codex" } }));
    const turns = captures!.createWorkerTurns();
    const ownsSend = vi.fn(() => true);
    runInNewContext(ts.transpile(dispatches[index], { target: ts.ScriptTarget.ES2022 }), {
      accounts, workerTurns: turns, bot: { id: "bot" }, threadId: "thread", lane: false, live: { instanceId: "codex", driverKind: "codex" },
      authority: undefined, chainAsk: undefined, input: { approval: "auto", attended: true }, access: { approval: "auto" }, works: true,
      turnStartedByUser: () => true, foldedOwners: [], notOwnerChats: () => new Set(), opts: {}, store: { bot: () => ({ autoApprove: true }) }, isUnattended: () => false,
      ownsSend,
    });
    expect(turns.resolveWorkerTurn("bot")?.approval).toBe("auto");
    if (index === 1) {
      const capture = ts.transpile(dispatches[index], { target: ts.ScriptTarget.ES2022 });
      const ctx = { authority: undefined, chainAsk: undefined, workerTurns: turns, bot: { id: "bot" }, threadId: "room", live: { instanceId: "codex", driverKind: "codex" }, lane: false };
      for (const [works, readOnly] of [[true, true], [false, false]]) {
        runInNewContext(capture, { ...ctx, works, access: { approval: "auto", readOnly } });
        expect(turns.resolveWorkerTurn("bot", "room")).toMatchObject({ approval: "ask", readOnly: true });
      }
      turns.settled("room");
      runInNewContext(capture, { ...ctx, lane: true, works: true, access: { approval: "auto" } });
      expect(turns.resolveWorkerTurn("bot")).toBeUndefined();
      runInNewContext(capture, { ...ctx, works: true, access: { approval: "ask" } });
      expect(turns.resolveWorkerTurn("bot", "room")?.approval).toBe("ask");
      expect(turns.resolveWorkerTurn("bot", "thread")?.approval).toBe("auto");
    }
    const usage = vi.fn(async () => ({}));
    const prepare = workers!.createWorkerLaunch({ enabled: () => accounts.snapshot.length > 0, resolveWorkerTurn: turns.resolveWorkerTurn,
      bases: () => ({ codex: { driver: "codex" } }), available: () => true, usage });
    const input = { botId: "bot", threadId: index === 0 ? "thread" : "room", command: "codex 'task'", environment: {} };
    const worker = await prepare(input);
    expect(worker).toMatchObject({ kind: "unrouted", executable: "codex" });
    if (worker?.kind !== "unrouted") throw new Error("Expected an unrouted launch");
    expect(worker.args.includes("approval_policy='never'")).toBe(index === 0);
    expect(worker.args.includes("sandbox_mode='danger-full-access'")).toBe(index === 0);
    if (index === 0) {
      ownsSend.mockReturnValueOnce(false);
      await expect(prepare(input)).rejects.toThrow(/permissions changed/);
    }
    await accounts.add("codex");
    expect(await prepare(input)).toMatchObject({ kind: "managed", account: { id: "codex", generation: 0 } });
  });

  it("resolves account 3 from the active dispatch and reuses core policy", async () => {
    const f = await fixture();
    const launch = await f.prepare(f.input);
    expect(launch).toMatchObject({ kind: "managed", account: { id: f.third.id, generation: f.third.generation }, environment: { CODEX_HOME: f.third.home, CODEX_SQLITE_HOME: join(f.third.home, "state") } });
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    expect(launch.environment).not.toHaveProperty("OpenAI_Api_Key");
    expect(launch.environment).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(launch.args).toContain("--no-daemon");
    expect(launch.args).toContain("forced_login_method='chatgpt'");
    expect(f.refresh).toHaveBeenCalledExactlyOnceWith(f.third.id, undefined);
  });

  it.each(["codex --profile work 'task'", "codex -c sqlite_home='wrong' 'task'", "codex --config=forced_login_method='api' 'task'", "codex -- 'task'"])("refuses a model selector: %s", async (command) => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command })).rejects.toThrow(/Conflicting/);
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("other-engine workers use the explicitly named base and its home", async () => {
    const f = await fixture();
    const base = f.bases.claude.environment!.CLAUDE_CONFIG_DIR!;
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "CLAUDE.md"), "fixture base rules");
    const launch = await f.prepare({ ...f.input, command: "claude --model fixture 'task'" });
    expect(launch).toMatchObject({ account: { id: "claude", generation: 0 }, environment: { CLAUDE_CONFIG_DIR: f.bases.claude.environment!.CLAUDE_CONFIG_DIR } });
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    expect(launch.environment).not.toHaveProperty("CODEX_HOME");
    expect(launch.args.slice(-2)).toEqual(["--setting-sources", "project,local"]);
    expect(readFileSync(join(base, "CLAUDE.md"), "utf8")).toBe("fixture base rules");
    expect(readdirSync(base)).toEqual(["CLAUDE.md"]);
    expect(f.available).toHaveBeenCalledWith("claude", 0);
  });

  it("leaves Code Mode to the pane", async () => {
    const f = await fixture();
    const launch = await f.prepare({ ...f.input, command: "claude --model fixture 'task'" });
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    expect(launch.environment).not.toHaveProperty("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE");
  });

  it("routes an other-engine Codex worker to that engine's ready Main and reports its usage", async () => {
    const f = await fixture();
    const m = mainRouting(f);
    await f.accounts.setDefault("codex", f.third.id);
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    const observedAt = new Date().toISOString();
    f.rateLimits.set("codex", { observedAt, windows: [{ id: "seven_day", usedPercent: 94, resetsAt: null, windowMinutes: 10080 }] });
    f.rateLimits.set(f.third.id, { observedAt, windows: [{ id: "seven_day", usedPercent: 20, resetsAt: null, windowMinutes: 10080 }] });
    expect(await m.prepare(f.input)).toMatchObject({ kind: "managed", account: { id: f.third.id, generation: f.third.generation },
      environment: { CODEX_HOME: f.third.home, CODEX_SQLITE_HOME: join(f.third.home, "state") }, line: "Codex usage left: weekly 80%." });
    expect(f.available).toHaveBeenCalledWith(f.third.id, f.third.generation);
  });

  it("routes an other-engine Claude worker to that engine's ready Main", async () => {
    const f = await fixture();
    const m = mainRouting(f);
    delete f.bases.claude.environment;
    const main = await f.accounts.identify((await f.accounts.add("claude")).id, "claude-main");
    await f.accounts.setDefault("claude", main.id);
    expect(await m.prepare({ ...f.input, command: "claude 'task'" })).toMatchObject({ kind: "managed", account: { id: main.id, generation: main.generation },
      environment: { CLAUDE_CONFIG_DIR: main.home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
  });

  it("keeps the base when the other engine has no Main", async () => {
    const f = await fixture();
    const m = mainRouting(f);
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    expect(await m.prepare(f.input)).toMatchObject({ kind: "managed", account: { id: "codex", generation: 0 },
      environment: { CODEX_HOME: f.bases.codex.environment!.CODEX_HOME } });
  });

  it.each(["signed out", "blocked"])("falls back to the base and says so when the other engine's Main is %s", async (state) => {
    const f = await fixture();
    const m = mainRouting(f);
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    await f.accounts.setDefault("codex", f.third.id);
    if (state === "signed out") await f.accounts.stop(f.third.id);
    if (state === "blocked") m.blocked.add(f.third.id);
    const launch = await m.prepare(f.input);
    expect(launch).toMatchObject({ kind: "managed", account: { id: "codex", generation: 0 },
      environment: { CODEX_HOME: f.bases.codex.environment!.CODEX_HOME } });
    expect(launch && "line" in launch ? launch.line : "").toMatch(/^Codex Main is signed out, so this worker uses your default account\./);
  });

  it.each([
    { from: "claude", to: "codex" }, { from: "codex", to: "claude" },
  ] as const)("rejects a $to worker when Main changes during usage refresh from a $from turn", async ({ from, to }) => {
    const f = await fixture();
    delete f.bases.claude.environment;
    const ready = async (name: string) => f.accounts.identify((await f.accounts.add(to)).id, name);
    const first = to === "codex" ? f.third : await ready("first-identity");
    const second = await ready("second-identity");
    await f.accounts.setDefault(to, first.id);
    f.turns.capture("bot", "thread", from === "claude" ? { instanceId: "claude", driverKind: "claudeAgent" } : { instanceId: "codex", driverKind: "codex" });
    const m = mainRouting(f);
    f.refresh.mockImplementation(async () => { await f.accounts.setDefault(to, second.id); return {}; });
    await expect(m.prepare({ ...f.input, command: `${to} 'task'` })).rejects.toThrow("Worker account changed before launch");
  });

  it("keeps same-engine workers on the captured turn's account when Main is another account", async () => {
    const f = await fixture();
    const m = mainRouting(f);
    const other = await f.accounts.identify(f.accounts.snapshot.find((row) => row.id !== f.third.id)!.id, "other-identity");
    await f.accounts.setDefault("codex", other.id);
    expect(await m.prepare(f.input)).toMatchObject({ account: { id: f.third.id, generation: f.third.generation } });
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
    expect(await m.prepare(f.input)).toMatchObject({ account: { id: "codex", generation: 0 } });
  });

  it("resumes a worker on its own account when its engine's Main is another account", async () => {
    const f = await fixture();
    const base = Object.freeze({ id: "codex", of: "codex", generation: 0, home: f.bases.codex.environment!.CODEX_HOME });
    const m = mainRouting(f, () => base);
    await f.accounts.setDefault("codex", f.third.id);
    f.turns.capture("bot", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    expect(await m.prepare({ ...f.input, resume: { engine: "codex", nativeId: "00000000-0000-4000-8000-000000000001", accountId: "codex",
      accountGeneration: 0, template: { executable: "codex", args: ["task"] } } })).toMatchObject({ kind: "managed", account: { id: "codex", generation: 0 },
      environment: { CODEX_HOME: base.home } });
  });

  it("admits the documented Codex worker policy without grant expansion", async () => {
    const f = await fixture();
    const report = workerReportText("win32", true);
    const launch = await f.prepare({ ...f.input, command: `codex --model fixture -c model_reasoning_effort=high -c "projects={'C:/worktree'={trust_level='trusted'}}" --dangerously-bypass-approvals-and-sandbox ${report.env}${report.notify}'task'` });
    expect(launch).toMatchObject({ kind: "managed", account: { id: f.third.id } });
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    expect(launch.args).toContain("shell_environment_policy.inherit='all'");
    expect(launch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(launch.session?.template?.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(launch.args.join(" ")).not.toContain("\u0000");
    expect(launch.args.join(" ")).not.toMatch(/\$env:ORBIT_(?:MSG|WEB)_AUTH|shell_environment_policy\.set/);
    expect(launch.args).toContain("--no-daemon");
  });

  it.each(["shell_environment_policy.inherit='none'", "shell_environment_policy.include_only=['*']", "shell_environment_policy.set.ORBIT_MSG_AUTH='fixture'"])("rejects a custom worker shell policy %s", async (setting) => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command: `codex -c "${setting}" task` })).rejects.toThrow("Conflicting worker account selector");
  });

  it.each([true, false])("strips joined legacy pane settings when recovery routing is %s", async (routed) => {
    const f = await fixture();
    const account = f.third;
    const nativeId = "00000000-0000-4000-8000-000000000004";
    const prepare = workers!.createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: f.turns.resolveWorkerTurn,
      bases: () => f.bases, available: f.available, usage: async () => ({}), resumeAccount: () => account });
    const launch = await prepare({ ...f.input, resume: { engine: "codex", nativeId, accountId: account.id,
      accountGeneration: account.generation, unrouted: routed ? undefined : true, template: { executable: "codex", args: [
        "--config=shell_environment_policy.set.ORBIT_MSG_AUTH='\u0000ORBIT_MSG_AUTH\u0000'", "-c=shell_environment_policy.set.ORBIT_WEB_AUTH='fixture'", "old task",
      ] } } });
    expect(launch).toMatchObject({ kind: routed ? "managed" : "unrouted", session: { nativeId } });
    if (launch?.kind !== "managed" && launch?.kind !== "unrouted") throw new Error("Expected worker launch");
    expect(launch.args).toContain("shell_environment_policy.inherit='all'");
    expect(launch.args).toContain("--no-daemon");
    expect(launch.args.join("\n")).not.toContain("shell_environment_policy.set");
    expect(launch.args.join("\n")).not.toContain("\u0000");
    const resume = { engine: "codex" as const, nativeId, accountId: account.id, accountGeneration: account.generation,
      unrouted: routed ? undefined : true as const, template: { executable: "codex", args: ["-a", "never", "old task"] } };
    await expect(prepare({ ...f.input, resume })).rejects.toThrow(/permissions/);
  });

  it.each([true, false])("routes Claude account 3 with a configured base %s and replaces only the installed worker settings hook", async (configured) => {
    const f = await fixture();
    if (!configured) delete f.bases.claude.environment;
    await f.accounts.add("claude");
    const added = await f.accounts.add("claude");
    const third = await f.accounts.identify(added.id, "claude-fixture");
    f.turns.capture("bot", "thread", { instanceId: third.id, driverKind: "claudeAgent", account: third });
    const report = workerReportText("win32", true);
    const launch = await f.prepare({ ...f.input, command: `claude --model fixture --effort high --dangerously-skip-permissions ${report.claude}'task'` });
    expect(launch).toMatchObject({ workerSettings: true, account: { id: third.id }, environment: { CLAUDE_CONFIG_DIR: third.home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    expect(launch.args.join(" ")).not.toContain("claude-worker.json");
    expect(launch.args.slice(-2)).toEqual(["--setting-sources", "user,project,local"]);
  });

  let quotedProfile: string | undefined;
  it.each([
    { engine: "claude", routed: true }, { engine: "claude", routed: false }, { engine: "codex", routed: true }, { engine: "codex", routed: false },
  ] as const)("keeps the installed $engine report paths for a quoted Windows profile with routing $routed", async ({ engine, routed }) => {
    const f = await fixture();
    quotedProfile ??= createFixtureHome("O’Neil 'Q' $x 한글-");
    const bin = join(quotedProfile, ".orbit", "bin").replace(/\\/g, "/");
    vi.stubEnv("HOME", quotedProfile);
    vi.stubEnv("USERPROFILE", quotedProfile);
    try {
      const fresh = "./drivers/terminal-proxy.ts?quoted-profile";
      // SAFETY: the query only loads a fresh copy of the same module, which reads the stubbed profile for its install paths.
      const report = (await import(fresh) as typeof import("./drivers/terminal-proxy.ts")).workerReportText("win32", true);
      const command = engine === "claude"
        ? `claude --model fixture --effort high --dangerously-skip-permissions ${report.claude}'task'`
        : `codex --model fixture -c model_reasoning_effort=high --dangerously-bypass-approvals-and-sandbox ${report.env}${report.notify}'task'`;
      const installed = engine === "claude" ? ["--settings", `${bin}/claude-worker.json`]
        : ["-c", `notify=['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File','''${bin}/orbit-msg.ps1''','--notify','last-assistant-message']`];
      const parsed = workers!.workerCommand(command);
      if (parsed.kind !== "managed") throw new Error("Expected a managed command");
      expect(parsed.args.join("\n")).toContain(installed.join("\n"));
      const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
      const launch = routed ? await f.prepare({ ...f.input, command })
        : await workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused })({ ...f.input, command, unrouted: true });
      expect(launch).toMatchObject({ kind: routed ? "managed" : "unrouted", workerSettings: engine === "claude" });
      const args = launch?.kind === "unrouted" ? launch.session?.template?.args ?? [] : launch?.kind === "managed" ? launch.args : [];
      if (engine === "claude" && routed) expect(args.join(" ")).not.toContain("claude-worker.json");
      else expect(args.join("\n")).toContain(installed.join("\n"));
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["& codex 'task'", "codex 'task'; echo done", "pwsh -Command codex", "pnpm exec codex 'task'", "C:/bin/codex.cmd 'task'", "'codex' 'task'", "codex $(whoami)", "codex 'task\x1b[D'"])("refuses ambiguous workers: %s", async (command) => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, command })).rejects.toThrow(/Ambiguous/);
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("checks the captured account, model and permissions for a literal Windows path", async () => {
    const f = await fixture();
    const executable = String.raw`C:\O'Neil & Co\codex.cmd`;
    const command = String.raw`&'C:\O''Neil & Co\codex.cmd' --model gpt-6-astra 'check ; & |'`;
    const input = { ...f.input, command, windows: true };
    expect(await f.prepare(input)).toMatchObject({ kind: "managed", executable, account: { id: f.third.id },
      args: expect.arrayContaining(["gpt-6.2-astra", "check ; & |", "sandbox_mode='read-only'", "approval_policy='on-request'"]),
      session: { engine: "codex", template: { executable: "codex" } } });
    await expect(f.prepare({ ...input, command: command + " -a never" })).rejects.toThrow("Conflicting worker permissions");
    await expect(f.prepare({ ...input, mode: "send" })).rejects.toThrow("terminal_spawn");
    f.turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { readOnly: true });
    await expect(f.prepare(input)).rejects.toThrow("read-only turn");
  });

  it("refuses other preambles, expressions and chains around a quoted worker", async () => {
    const f = await fixture();
    const direct = String.raw`&"C:\Program Files\nodejs\codex.cmd" task`;
    for (const command of [`Set-Location ..; ${direct}`, `echo ready; ${direct}`, `${direct}; echo done`, `${direct}\necho done`,
      `${direct} $(Get-Date)`, String.raw`&"C:\$folder\codex.cmd" task`, `pwsh -Command '${direct}'`]) {
      await expect(f.prepare({ ...f.input, command, windows: true }), command).rejects.toThrow(/Ambiguous/);
    }
    expect(f.available).not.toHaveBeenCalled();
  });

  it("does not fall back when an active turn is missing or its account is blocked", async () => {
    const f = await fixture();
    f.available.mockReturnValue(false);
    await expect(f.prepare(f.input)).rejects.toThrow("account is unavailable");
    f.turns.settled("thread");
    await expect(f.prepare(f.input)).rejects.toThrow("No captured active turn");
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("ignores later binding changes until a new dispatch is captured", async () => {
    const f = await fixture();
    const original = f.turns.resolveWorkerTurn("bot");
    await f.accounts.identify(f.third.id, "different-identity");
    expect(f.turns.resolveWorkerTurn("bot")).toBe(original);
    expect(original?.account?.generation).toBe(f.third.generation);
    f.available.mockReturnValue(false);
    await expect(f.prepare(f.input)).rejects.toThrow("unavailable");
  });

  it("rejects a launch if its captured turn settles during usage refresh", async () => {
    const f = await fixture();
    f.refresh.mockImplementation(async () => { f.turns.settled("thread"); return {}; });
    await expect(f.prepare(f.input)).rejects.toThrow("changed before launch");
  });

  it("keeps ordinary shell commands and explicit unmanaged home commands separate", async () => {
    const f = await fixture();
    expect(await f.prepare({ ...f.input, command: "pnpm dev" })).toEqual({ kind: "shell" });
    expect(await f.prepare({ ...f.input, command: "rg 'codex' server" })).toEqual({ kind: "shell" });
    expect(await f.prepare({ ...f.input, command: "$env:CLAUDE_CONFIG_DIR='power-user-home'; claude 'task'", mode: "send" })).toEqual({ kind: "unmanaged" });
    await expect(f.prepare({ ...f.input, command: "$env:CODEX_HOME='power-user-home'; codex -a never task", mode: "send" })).rejects.toThrow("terminal_spawn");
    await expect(f.prepare({ ...f.input, mode: "send" })).rejects.toThrow("terminal_spawn");
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("rejects an ambiguous base rather than choosing another configured profile", async () => {
    const f = await fixture();
    f.bases.otherClaude = f.bases.claude;
    delete f.bases.claude;
    await expect(f.prepare({ ...f.input, command: "claude 'task'" })).rejects.toThrow("base account is unavailable");
  });

  it("rejects a conflicting home without looking up accounts", async () => {
    expect(workers, "trusted worker launch gate exists").not.toBeNull();
    const unused = vi.fn(() => { throw new Error("unexpected no-accounts work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    await expect(prepare({ botId: "bot", command: "$env:CODEX_HOME='legacy'; codex", environment: {} })).rejects.toThrow(/home override/);
    expect(unused).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)("captures a zero-account %s session with a safe template", async (engine) => {
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const report = workerReportText("win32", true);
    const command = engine === "claude"
      ? `claude --model fixture --effort high --dangerously-skip-permissions ${report.claude}'task'`
      : `codex --model fixture -c model_reasoning_effort=high --dangerously-bypass-approvals-and-sandbox ${report.env}${report.notify}'task'`;
    const launch = await prepare({ botId: "bot", label: "worker", command, environment: { OpenAI_Api_Key: "fixture-key" }, unrouted: true });
    const parsed = workers!.workerCommand(command);
    if (parsed.kind !== "managed" || launch?.kind !== "unrouted") throw new Error("Expected an unrouted launch");
    const args = parsed.args.filter(arg => arg !== "--dangerously-bypass-approvals-and-sandbox");
    expect(launch).toMatchObject({ account: { id: engine, generation: 0 }, workerSettings: engine === "claude",
      session: { engine, model: "fixture", effort: "high", template: { executable: engine, args } } });
    expect(launch.args).toEqual(engine === "claude" ? ["--session-id", launch.session?.nativeId]
      : [...args, "-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'"]);
    expect(unused).not.toHaveBeenCalled();
  });

  it("preserves a retired Codex model on an unrouted worker with a custom provider in config", async () => {
    const home = join(DATA_DIR, "worker-localdesk");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), 'model = "gpt-5.4"\nmodel_provider = "localdesk"\n[model_providers.localdesk]\nname = "Local desk"\n');
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const args = "-m gpt-5.4 explain";
    const command = `codex ${args}`;
    const launch = await prepare({ botId: "bot", command, environment: { CODEX_HOME: home }, unrouted: true });
    expect(launch).toMatchObject({ kind: "unrouted", command: undefined, session: { model: "gpt-5.4", template: { args: ["-m", "gpt-5.4", "explain"] } } });
    const official = await prepare({ botId: "bot", command: `codex -c model_provider=openai ${args}`, environment: { CODEX_HOME: home }, unrouted: true });
    expect(official).toMatchObject({ kind: "unrouted", session: { model: "gpt-6.2-sol" } });
  });

  it.each([
    `-c 'model_provider="openai" # Official account'`,
    `-c model_provider=localdesk --config "model_provider='openai' # Official account"`,
  ])("rewrites a retired Codex model with %s over a custom provider", async (override) => {
    const home = createFixtureHome("worker-provider-");
    writeFileSync(join(home, "config.toml"), 'model_provider = "localdesk"\n');
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const launch = await prepare({ botId: "bot", command: `codex ${override} -m gpt-5.4 explain`, environment: { CODEX_HOME: home }, unrouted: true });
    expect(launch).toMatchObject({ kind: "unrouted", command: `codex ${override} -m gpt-6.2-sol explain` });
  });

  it.each([
    ["an inline comment", 'model_provider = "openai" # Official account\n'],
    ["a nested provider", '[profiles.local] # Local profile\nmodel_provider = "localdesk"\n'],
  ])("rewrites a retired Codex model with %s in config", async (_label, config) => {
    const home = createFixtureHome("worker-provider-");
    writeFileSync(join(home, "config.toml"), config);
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const launch = await prepare({ botId: "bot", command: "codex -m gpt-5.4 explain", environment: { CODEX_HOME: home }, unrouted: true });
    expect(launch).toMatchObject({ kind: "unrouted", command: "codex -m gpt-6.2-sol explain" });
  });

  it.each(["--profile work", "-p work", "--profile=work", "-pwork"])("layers a Codex provider with %s before CLI overrides", async (profile) => {
    const home = createFixtureHome("worker-profile-");
    writeFileSync(join(home, "config.toml"), 'model_provider = "localdesk"\n');
    writeFileSync(join(home, "work.config.toml"), 'model_provider = "openai"\n');
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const input = { botId: "bot", environment: { CODEX_HOME: home }, unrouted: true as const };
    expect(await prepare({ ...input, command: `codex ${profile} -m gpt-5.4 explain` }))
      .toMatchObject({ kind: "unrouted", command: `codex ${profile} -m gpt-6.2-sol explain` });
    expect(await prepare({ ...input, command: `codex -c model_provider=localdesk ${profile} -m gpt-5.4 explain` }))
      .toMatchObject({ kind: "unrouted", command: undefined, session: { model: "gpt-5.4" } });
  });

  it("uses a listed Gemini model for an unrouted worker on a retired model", async () => {
    const models = parseAgyModelsOutput("gemini-4-carbon-high\tGemini 4 Carbon (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6");
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused,
      geminiModels: (id) => id === "antigravity" ? models ?? undefined : undefined });
    const launch = await prepare({ botId: "bot", command: "agy --model claude-sonnet-4-6 -i review", environment: {}, unrouted: true });
    expect(launch).toMatchObject({ kind: "unrouted", command: "agy --model gemini-4-carbon-high -i review" });

    const f = await fixture();
    const routed = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases,
      available: f.available, usage: vi.fn(async () => ({})), geminiModels: (id) => id === "antigravity" ? models ?? undefined : undefined });
    expect(await routed({ ...f.input, command: "agy --model=claude-sonnet-4-6 -i review" }))
      .toMatchObject({ kind: "managed", args: ["--model=gemini-4-carbon-high", "-i", "review"] });
  });

  it("preserves a retired slug on an unrouted worker using another Codex provider", async () => {
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const args = ["-m", "gpt-5.4", "-c", "model_reasoning_effort=high", "task"];
    for (const provider of [
      ["--oss", "--local-provider", "ollama"], ["--oss"], ["--local-provider=ollama"],
      ["-c", "model_provider=omlx"], ["--config", "model_provider=omlx"], ["--config=model_provider=omlx"],
      ["-cmodel_provider=omlx"], ["-c=model_provider=omlx"],
    ]) {
      const command = `codex  ${[...provider, ...args].join(" ")}`;
      const launch = await prepare({ botId: "bot", command, environment: {}, unrouted: true });
      expect(launch, command).toMatchObject({ kind: "unrouted", command: undefined,
        session: { model: "gpt-5.4", effort: "high", template: { args: [...provider, ...args] } } });
    }
    const official = await prepare({ botId: "bot", command: `codex -cmodel_provider=openai ${args.join(" ")}`, environment: {}, unrouted: true });
    expect(official).toMatchObject({ kind: "unrouted", session: { model: "gpt-6.2-sol", effort: "high" } });
  });

  it("preserves escaped quotes when rewriting Codex effort", async () => {
    vi.stubGlobal("process", { ...process, platform: "linux" });
    try {
      const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
      const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
      const command = String.raw`codex -m gpt-6.3-astra -c "model_reasoning_effort=\"persistent\"" task`;
      expect(await prepare({ botId: "bot", command, environment: {}, unrouted: true })).toMatchObject({
        kind: "unrouted", command: command.replace("persistent", "max"), session: { effort: "max" },
      });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    ['-c "model_reasoning_effort=\'ultra\'"', '-c "model_reasoning_effort=\'max\'"'],
    ["--config=model_reasoning_effort=persistent", "--config=model_reasoning_effort=max"],
  ])("rewrites saved Codex effort in an unrouted command: %s", async (flags, normalized) => {
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const command = `codex -m gpt-6.3-astra ${flags} 'task'`;
    expect(await prepare({ botId: "bot", command, environment: {}, unrouted: true })).toMatchObject({
      kind: "unrouted", command: `codex -m gpt-6.3-astra ${normalized} 'task'`, session: { effort: "max" },
    });
  });

  it.each(["codex -c hooks.SessionStart=[] 'task'", "$env:CODEX_HOME='x'; codex -a never", "codex -- task", "codex --% -a never",
    "codex -a never; echo done", "& codex -a never", "codex --dangerously-bypass-hook-trust"])("refuses an unsafe unrouted launch: %s", async command => {
    const unused = vi.fn();
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    await expect(prepare({ botId: "bot", command, environment: {}, unrouted: true })).rejects.toThrow(/Conflicting|Ambiguous/);
  });

  it.each(["claude -- 'task'", "claude --settings 'C:/custom.json' 'task'",
    "pwsh -Command \"claude task\"", "claude 'task'; rm x", "pnpm test", "grok 'task'", ""])("leaves a zero-account command it cannot capture alone: %s", async (command) => {
    const unused = vi.fn(() => { throw new Error("unexpected routed work"); });
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    expect(await prepare({ botId: "bot", command, environment: {}, unrouted: true })).toBeNull();
    expect(unused).not.toHaveBeenCalled();
  });

  it("refuses stale Codex routing once accounts exist", async () => {
    const f = await fixture();
    await expect(f.prepare({ ...f.input, unrouted: true })).rejects.toThrow("changed before launch");
    expect(await f.prepare({ ...f.input, command: "claude task", unrouted: true })).toBeNull();
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.available).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)("resumes a zero-account %s run unrouted after the base sign-in and usage checks", async (engine) => {
    const f = await fixture();
    const account = Object.freeze({ id: engine, of: engine, generation: 0, home: join(DATA_DIR, `base-${engine}`) });
    const base = f.bases[engine].environment![engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]!;
    mkdirSync(join(base, "skills/my-skill"), { recursive: true });
    writeFileSync(join(base, engine === "claude" ? "CLAUDE.md" : "AGENTS.md"), "fixture global rules");
    const resumeAccount = vi.fn(() => account);
    const usage = vi.fn(async (): Promise<{ line?: string }> => ({ line: "ready" }));
    const prepare = workers!.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases, available: f.available, usage, resumeAccount });
    const nativeId = "00000000-0000-4000-8000-000000000002";
    const flags = engine === "claude" ? ["--dangerously-skip-permissions", "--settings", join(DATA_DIR, "bin", "claude-worker.json"), "--session-id", nativeId]
      : ["--dangerously-bypass-approvals-and-sandbox", "-c", "model_provider=custom", "-c", "model_reasoning_effort=persistent"];
    const resume = { engine, nativeId, accountId: engine, accountGeneration: 0, unrouted: true as const, template: { executable: engine, args: ["--model", "original", ...flags, "old task"] } };
    const launch = await prepare({ ...f.input, command: engine, resume });
    expect(launch).toMatchObject({ kind: "unrouted", account: { id: engine, generation: 0 }, executable: engine, workerSettings: engine === "claude", line: "ready", session: { nativeId } });
    expect(launch).not.toHaveProperty("environment");
    expect(launch?.kind === "unrouted" && launch.args).not.toContain("--setting-sources");
    expect(existsSync(account.home)).toBe(false);
    expect(launch?.kind === "unrouted" && launch.args).toEqual(engine === "claude" ? ["--model", "original", "--dangerously-skip-permissions", "-r", nativeId, RESUME_NUDGE]
      : ["resume", nativeId, "--model", "original", "-c", "model_provider=custom", "-c", "model_reasoning_effort=max", RESUME_NUDGE,
        "-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'", "--no-daemon"]);
    if (launch?.kind === "unrouted") expect(launch.session?.template?.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(usage).toHaveBeenCalledExactlyOnceWith(engine);
    expect(resumeAccount).toHaveBeenCalledWith(engine, 0);
  });

  it("keeps the no-accounts terminal tool response unchanged using a recorded command", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/claude/worker-shell.json", import.meta.url), "utf8"));
    const command = recorded.reply.messages[0].message.content[0].input.command;
    const request = vi.fn<typeof fetch>(async () => Response.json({ sessionId: "pane", generation: 1 }));
    const result = await callTool("terminal_spawn", request, { host: "http://fixture", token: "grant", botId: "bot" }, { label: "shell", command });
    expect(result.content[0].text).toBe('Opened pane "shell": sessionId pane (generation 1). Use terminal_read and terminal_send with this sessionId.');
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ label: "shell", command });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("worker service boundary", () => {
  it("requires the private host token and ignores model account fields", async () => {
    const f = await fixture();
    expect(panes, "private worker launch route exists").not.toBeNull();
    const access = { url: "http://fixture", token: "private-host" };
    const input = { ...f.input, account: { id: "model" }, home: "wrong" };
    expect((await panes!.workerLaunchResponse(access, "bot-read-grant", input, f.prepare)).status).toBe(401);
    const result = await panes!.workerLaunchResponse(access, access.token, input, f.prepare);
    expect(result).toMatchObject({ status: 200, body: { launch: { account: { id: f.third.id } } } });
  });

  it("passes zero-account capture and resume flags through the private route", async () => {
    const access = { url: "http://fixture", token: "private-host" };
    const prepare = vi.fn(async (_input: unknown) => null);
    const resume = { engine: "claude", nativeId: "00000000-0000-4000-8000-000000000003", accountId: "claude", accountGeneration: 0, unrouted: true, template: { executable: "claude", args: [] } };
    await panes!.workerLaunchResponse(access, access.token, { botId: "bot", command: "claude 'task'", environment: {}, unrouted: true }, prepare);
    await panes!.workerLaunchResponse(access, access.token, { botId: "bot", command: "claude", environment: {}, resume }, prepare);
    expect(prepare.mock.calls.map(([input]) => input)).toMatchObject([{ unrouted: true }, { resume: { unrouted: true } }]);
  });

  it("exposes account pane counts and treats unreachable or unknown hosts conservatively", async () => {
    expect(panes, "live pane account interface exists").not.toBeNull();
    const access = { url: "http://fixture", token: "private-host" };
    const request = vi.fn<typeof fetch>(async () => Response.json({ count: 2, unknown: 1, generations: { "3": 2 } }));
    expect(await panes!.livePanesForAccount(access, "acct_third", "codex", request)).toEqual({ count: 2, unknown: 1, generations: { "3": 2 } });
    expect(String(request.mock.calls[0][0])).toContain("accountId=acct_third&engine=codex");
    request.mockRejectedValue(new Error("offline"));
    expect(await panes!.livePanesForAccount(access, "acct_third", "codex", request)).toBeNull();
    // No bridge, as in the browser-only launch: no bot pane can exist.
    expect(await panes!.livePanesForAccount(null, "acct_third", "codex", request)).toEqual({ count: 0, unknown: 0, generations: {} });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("enables host policy before accounts can be added and fails closed on an old host", async () => {
    expect(panes, "trusted worker account enable exists").not.toBeNull();
    const request = vi.fn<typeof fetch>(async () => Response.json({ enabled: true }));
    await panes!.enableWorkerAccounts({ url: "http://fixture", token: "host" }, request);
    expect(request.mock.calls[0][1]).toMatchObject({ method: "POST", headers: { authorization: "Bearer host" } });
    request.mockResolvedValue(Response.json({}));
    await expect(panes!.enableWorkerAccounts({ url: "http://fixture", token: "host" }, request)).rejects.toThrow("unavailable");
    request.mockClear();
    await panes!.enableWorkerAccounts(null, request);
    expect(request).not.toHaveBeenCalled();
  });

  it("terminal tools preserve trusted host holds and usage lines", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ hold: "Held: captured account" }));
    const config = { host: "http://fixture", token: "grant", botId: "bot" };
    expect(await callTool("terminal_spawn", request, config, { label: "worker", command: "codex 'task'" })).toEqual({ content: [{ type: "text", text: "Held: captured account" }] });
    request.mockResolvedValue(Response.json({ sessionId: "pane", generation: 1, line: "Captured usage left." }));
    expect((await callTool("terminal_spawn", request, config, { label: "worker", command: "codex 'task'" })).content[0].text).toContain("Captured usage left.");
  });
});

it("puts the launcher the server verified first on a managed pane's PATH", async () => {
  const f = await fixture();
  const exe = process.platform === "win32" ? "codex.cmd" : "codex";
  const [broken, working] = ["broken", "working"].map((name) => join(testHome(), `pane-launcher-${name}-${serial}`));
  for (const dir of [broken!, working!]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, exe), "", { mode: 0o755 });
  }
  vi.stubEnv("PATH", [broken, working].join(delimiter));
  resetPathCacheForTests();
  try {
    // What the server keeps when the first launcher fails --version and a later one answers.
    preferCli("codex", join(working!, exe));
    const launch = await f.prepare(f.input);
    if (launch?.kind !== "managed") throw new Error("expected managed launch");
    const pathKey = Object.keys(launch.environment).find((key) => key.toUpperCase() === "PATH")!;
    expect(launch.environment[pathKey]!.split(delimiter)[0]).toBe(working);
  } finally {
    resetPathCacheForTests();
    vi.unstubAllEnvs();
  }
});

describe("a helper launched while its Main has no usage left", () => {
  const GROK = "grok -m grok-4.7 --effort high --always-approve --trust 'task'";
  const DAY = 24 * 60 * 60_000;
  async function launch({ used = { seven_day: 100 }, age = 60_000, spare = true, named = false }: { used?: { five_hour?: number; seven_day?: number } | null; age?: number; spare?: boolean; named?: boolean } = {}) {
    const f = await fixture();
    const other = await f.accounts.identify((await f.accounts.add("grok")).id, "grok-other");
    const main = Object.freeze({ id: "grok", of: "grok", generation: 0, home: f.bases.grok.environment!.GROK_HOME! });
    const now = Date.now();
    if (used) f.rateLimits.set("grok", { observedAt: new Date(now - age).toISOString(),
      windows: Object.entries(used).map(([id, usedPercent]) => ({ id, usedPercent, resetsAt: now + DAY, windowMinutes: id === "five_hour" ? 300 : 10_080 })) });
    const next = vi.fn(async () => spare ? other : undefined);
    const names = new Map([["grok", "Grok 2"], [other.id, "Grok 1"]]);
    const prepare = workers!.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: f.turns.resolveWorkerTurn, bases: () => f.bases, available: f.available,
      usage: createSpawnUsage({ rateLimits: f.rateLimits, refresh: f.refresh, save() {}, environment: () => ({}) }), mainAccount: () => main,
      nameOf: (id) => names.get(id) ?? id, accounts: () => f.accounts.snapshot });
    const command = named ? `$env:GROK_HOME='${other.home}'; ${GROK}` : GROK;
    return { other, next, launched: await prepare({ ...f.input, command }, next) };
  }

  it.each([
    [{ seven_day: 100 }, "Grok 2 has no usage left this week, so this helper uses Grok 1."],
    [{ five_hour: 100, seven_day: 40 }, "Grok 2 has no usage left in its 5-hour window, so this helper uses Grok 1."],
  ])("starts on the next sign-in with room and says why: %o", async (used, line) => {
    const { other, next, launched } = await launch({ used });
    expect(launched).toMatchObject({ kind: "managed", account: { id: other.id, generation: other.generation, name: "Grok" }, line });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Main has room", { used: { five_hour: 30, seven_day: 40 } }],
    ["the reading is missing", { used: null }],
    ["the reading is old", { age: 10 * 60_000 }],
  ])("stays on Main when %s", async (_name, options) => {
    const { next, launched } = await launch(options);
    expect(launched).toMatchObject({ kind: "managed", account: { id: "grok", generation: 0 } });
    expect(next).not.toHaveBeenCalled();
  });

  it("stays on Main when no other sign-in has room", async () => {
    const { next, launched } = await launch({ spare: false });
    expect(launched).toMatchObject({ kind: "managed", account: { id: "grok", generation: 0 } });
    expect(launched && "line" in launched ? launched.line : "").not.toContain("so this helper uses");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("keeps the account the command names", async () => {
    const { other, next, launched } = await launch({ named: true });
    expect(launched).toMatchObject({ kind: "managed", account: { id: other.id } });
    expect(next).not.toHaveBeenCalled();
  });
});
