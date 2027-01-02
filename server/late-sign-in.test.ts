import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { GrokAgentDriver } from "./drivers/acp/grok.ts";
import { antigravitySignIn } from "./drivers/antigravity-auth.ts";
import { lateSignIn, SIGN_IN_ANSWER_MS } from "./drivers/auth-status.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import * as version from "./drivers/cli-version.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { createInstanceChecks } from "./instance-checks.ts";
import { accountKey } from "./limit-handoff.ts";
import * as procs from "./procs.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { recordEvents } from "./testing/events.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const temp = createTempDirs();
const registries: ProviderRegistry[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(registries.splice(0).map((registry) => registry.disposeAll()));
  await temp.remove();
});

const ENGINES = {
  claude: { driver: "claudeAgent", version: "2.1.200 (Claude Code)", home: "CLAUDE_CONFIG_DIR", yes: '{"loggedIn":true,"email":"ed@example.com"}', no: '{"loggedIn":false}' },
  codex: { driver: "codex", version: "codex-cli 0.150.0", home: "CODEX_HOME", yes: "Logged in using ChatGPT", no: "Not logged in" },
} as const;

async function slowCheck(id: keyof typeof ENGINES, added = false) {
  const engine = ENGINES[id];
  const dir = temp.make(join(tmpdir(), "late-sign-in-"));
  const script = join(dir, "cli.cjs");
  const said = join(dir, "said");
  const runs = join(dir, "runs");
  mkdirSync(join(dir, "home"));
  writeFileSync(script, `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes("--version")) console.log(${JSON.stringify(engine.version)});
    else if (!args.includes("status")) process.exit(1);
    else {
      const said = ${JSON.stringify(said)};
      fs.appendFileSync(${JSON.stringify(runs)}, ".");
      const own = said + fs.readFileSync(${JSON.stringify(runs)}, "utf8").length;
      setInterval(() => { for (const file of [own, said]) if (fs.existsSync(file)) { process.stdout.write(fs.readFileSync(file, "utf8")); process.exit(0); } }, 20);
    }
  `);
  const registry = new ProviderRegistry([ClaudeDriver, CodexDriver]);
  registries.push(registry);
  const account = { id, of: id, home: join(dir, "home"), generation: 1 };
  await registry.load({ [id]: { driver: engine.driver, ...(added && { account }), environment: { [engine.home]: join(dir, "home") }, config: { cli: `"${process.execPath}" "${script}"` } } });
  const publish = vi.fn();
  const checks = createInstanceChecks(registry, publish);
  return {
    registry,
    first: async () => { await checks.describe(); return (await registry.describeCached())[0]!.snapshot; },
    pushed: () => publish.mock.lastCall?.[0][0].snapshot,
    everPushed: () => publish.mock.calls.map(([rows]) => rows[0].snapshot),
    again: async () => (await registry.describe({ refresh: true }))[0]!.snapshot,
    runs: () => existsSync(runs) ? readFileSync(runs, "utf8").length : 0,
    /** Writes to one check only, or to every check until it is taken back. */
    print: (text: string, run: number | "" = "") => writeFileSync(said + run, text),
    unsay: () => rmSync(said),
    say: (answer: "yes" | "no") => writeFileSync(said, added ? JSON.stringify({ ...JSON.parse(engine[answer]), authMethod: "claude.ai", configDirectory: account.home }) : engine[answer]),
  };
}

describe.each(["claude", "codex"] as const)("a slow sign-in check of %s", (id) => {
  it("reads checking until the answer, then signed in by itself", { timeout: 30_000 }, async () => {
    const check = await slowCheck(id);
    expect(await check.first()).toMatchObject({ state: "checking" });
    check.say("yes");
    await vi.waitFor(() => expect(check.pushed()).toMatchObject({ state: "available", authenticated: true }), { timeout: 3000 });
    expect((await check.registry.describeKnown())[0]!.snapshot).toMatchObject({ state: "available", authenticated: true });
  });

  it("offers Sign In once the late answer is signed out", { timeout: 30_000 }, async () => {
    const check = await slowCheck(id);
    expect(await check.first()).toMatchObject({ state: "checking" });
    check.say("no");
    await vi.waitFor(() => expect(check.pushed()).toMatchObject({ state: "available", authenticated: false }), { timeout: 3000 });
  });

  it("offers Sign In at once when the answer is quick", { timeout: 30_000 }, async () => {
    const check = await slowCheck(id);
    check.say("no");
    expect(await check.first()).toMatchObject({ state: "available", authenticated: false });
  });
});

it.each(["yes", "no"] as const)("waits for the new base login after a signed-out answer until %s", { timeout: 30_000 }, async (answer) => {
  const check = await slowCheck("claude");
  check.say("no");
  expect((await check.first()).authenticated).toBe(false);
  check.unsay();
  const pending = await check.again();
  const send = vi.fn(() => check.registry.accountSnapshot("claude")?.authenticated);
  const line = Promise.resolve(check.registry.waitForLogin?.("claude")).then(send);
  check.say(answer);
  expect(pending).toMatchObject({ state: "checking" });
  expect(send).not.toHaveBeenCalled();
  expect(await line).toBe(answer === "yes");
  expect(send).toHaveBeenCalledOnce();
});

it.each(["claude", "codex"] as const)("waits for a slow answer of %s after a quick unclear one", { timeout: 30_000 }, async (id) => {
  const check = await slowCheck(id);
  check.print("hiccup");
  expect((await check.first()).authenticated).toBeUndefined();
  check.unsay();
  expect(await check.again()).toMatchObject({ state: "checking" });
  check.say("yes");
  await vi.waitFor(() => expect(check.pushed()).toMatchObject({ state: "available", authenticated: true }), { timeout: 3000 });
});

it.each(["hiccup", "Not logged in"])("lets the newer check decide when an older one ends with %j", { timeout: 30_000 }, async (ended) => {
  const check = await slowCheck("codex");
  expect(await check.first()).toMatchObject({ state: "checking" });
  const again = check.again();
  await vi.waitFor(() => expect(check.runs()).toBe(2), { timeout: 3000 });
  check.print(ended, 1);
  expect(await again).toMatchObject({ state: "checking" });
  check.print("Logged in using ChatGPT", 2);
  await vi.waitFor(() => expect(check.pushed()).toMatchObject({ state: "available", authenticated: true }), { timeout: 3000 });
  expect(check.everPushed().filter((row) => row.state === "available" && !row.authenticated)).toEqual([]);
});

it("checks the selected Grok login during a busy rescan", async () => {
  const driver = "grokAgent";
  const home = temp.make(join(tmpdir(), "late-rescan-"));
  const account = { id: "added", of: driver, home, generation: 1, identity: accountKey("ed@example.com") };
  const login = (email: string) => writeFileSync(join(home, "auth.json"), JSON.stringify({ fixture: { refresh_token: "fixture", email } }));
  login("ed@example.com");
  vi.spyOn(version, "checkCliVersion").mockResolvedValue({ failure: { state: "unavailable" } });
  const registry = new ProviderRegistry([GrokAgentDriver]);
  registries.push(registry);
  await registry.load({ added: { driver, account, config: { cli: "fixture" } } });
  const live = registry.get("added")!;
  login("stranger@example.com");
  expect(live.matchesLogin?.()).toBe(false);
  login("ed@example.com");
  await live.snapshot({ rescan: true });
  expect(live.matchesLogin?.()).toBe(true);
  login("stranger@example.com");
  expect(live.matchesLogin?.()).toBe(false);
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("unexpected launch"); });
  await expect(live.generateText!("private")).rejects.toThrow("Grok CLI is not signed in");
  expect(spawn).not.toHaveBeenCalled();
});

it("answers on the selected Grok login after reload before the next check finishes", async () => {
  const home = temp.make(join(tmpdir(), "first-grok-"));
  const account = { id: "added", of: "grok", home, generation: 2, identity: accountKey("ed@example.com") };
  writeFileSync(join(home, "auth.json"), JSON.stringify({ fixture: { refresh_token: "fixture", email: "ed@example.com" } }));
  const cli = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));
  const registry = new ProviderRegistry([GrokAgentDriver]);
  registries.push(registry);
  await registry.load({ added: { driver: "grokAgent", account, config: { cli, workspace: home } } });
  const live = registry.get("added")!;
  const events = recordEvents(live.adapter);
  await live.adapter.sendTurn({ threadId: "chat", text: "hello", model: "grok-4.7" });
  expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  live.invalidateAccount!();
  await expect(live.adapter.sendTurn({ threadId: "chat", text: "private" })).rejects.toThrow("Sign in");
});

it.each(["base", "added"])("waits for a running check before naming the %s Claude login", async (kind) => {
  const home = temp.make(join(tmpdir(), "late-base-"));
  const account = kind === "added" ? { id: "base", of: "claude", home, generation: 1, identity: accountKey("ed@example.com") } : undefined;
  const yes = JSON.stringify({ loggedIn: true, email: "ed@example.com", authMethod: "claude.ai", configDirectory: home });
  let finish!: Parameters<typeof procs.execCli>[3];
  vi.spyOn(version, "checkCliVersion").mockResolvedValue({ version: ENGINES.claude.version });
  const run = vi.spyOn(procs, "execCli").mockImplementationOnce((_, _args, _opts, done) => done(null, yes))
    .mockImplementation((_, _args, _opts, done) => { finish = done; });
  const registry = new ProviderRegistry([ClaudeDriver]);
  registries.push(registry);
  await registry.load({ base: { driver: "claudeAgent", account, config: { cli: "fixture" }, environment: { CLAUDE_CONFIG_DIR: home } } });
  const live = registry.get("base")!;
  vi.useFakeTimers();
  const known = (await live.snapshot()).accountIdentity;
  expect(known).toBe(accountKey("ed@example.com"));
  const check = live.snapshot({ refresh: true });
  await vi.advanceTimersByTimeAsync(0);
  const asked = Promise.all(Array.from({ length: 3 }, () => live.subscriptionIdentity!()));
  await vi.advanceTimersByTimeAsync(500);
  finish(null, yes);
  await check;
  expect(await asked).toEqual([known, known, known]);
  expect(run).toHaveBeenCalledTimes(2);
  if (account) {
    writeFileSync(join(home, ".claude.json"), '{"cachedUsageUtilization":{}}');
    const next = live.subscriptionIdentity!();
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("unexpected launch"); });
    await vi.advanceTimersByTimeAsync(0);
    expect(live.matchesLogin!()).toBe(true);
    const refused = vi.fn();
    const line = live.adapter.sendTurn({ threadId: "chat", text: "private", expectedIdentity: known }).catch(refused);
    await vi.advanceTimersByTimeAsync(500);
    expect(refused).not.toHaveBeenCalled();
    finish(null, yes.replace("ed@", "another@"));
    await Promise.all([line, next]);
    expect(refused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("Sign in") }));
    expect(spawn).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(3);
  }
});

it("names the confirmed base Claude login at a limit while its check is late only if it still matches", async () => {
  const home = temp.make(join(tmpdir(), "late-base-"));
  const yes = JSON.stringify({ loggedIn: true, email: "ed@example.com", authMethod: "claude.ai" });
  writeFileSync(join(home, ".credentials.json"), '{"login":"ed"}');
  const login = (emailAddress: string) => writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress } }));
  login("ed@example.com");
  let finish!: Parameters<typeof procs.execCli>[3];
  vi.spyOn(version, "checkCliVersion").mockResolvedValue({ version: ENGINES.claude.version });
  vi.spyOn(procs, "execCli").mockImplementationOnce((_, _args, _opts, done) => done(null, yes))
    .mockImplementation((_, _args, _opts, done) => { finish = done; });
  const registry = new ProviderRegistry([ClaudeDriver]);
  registries.push(registry);
  await registry.load({ base: { driver: "claudeAgent", config: { cli: "fixture" }, environment: { CLAUDE_CONFIG_DIR: home } } });
  const live = registry.get("base")!;
  vi.useFakeTimers();
  const known = (await live.snapshot()).accountIdentity;
  const check = live.snapshot({ refresh: true });
  await vi.advanceTimersByTimeAsync(4000);
  expect(await check).toMatchObject({ signInPending: true });
  const asked = live.subscriptionIdentity!();
  await vi.advanceTimersByTimeAsync(4000);
  const identity = await asked;
  login("other@example.com");
  const changed = live.subscriptionIdentity!();
  await vi.advanceTimersByTimeAsync(4000);
  finish(null, yes);
  expect(await changed).toBeUndefined();
  expect(identity).toBe(accountKey("ed@example.com"));
  expect(identity).toBe(known);
});

it.each(["quick", "late", "settings", "stale yes", "group", "council", "stop", "stop question"])("waits for the Keychain login during an added Claude check: %s", async (outcome) => {
  const home = temp.make(join(tmpdir(), "late-keychain-"));
  const account = { id: "added", of: "claude", home, generation: 1, identity: accountKey("ed@example.com") };
  const yes = JSON.stringify({ loggedIn: true, email: "ed@example.com", authMethod: "claude.ai", configDirectory: home });
  const login = (emailAddress: string) => writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress } }));
  login("ed@example.com");
  let finish!: Parameters<typeof procs.execCli>[3];
  vi.spyOn(version, "checkCliVersion").mockResolvedValue({ version: ENGINES.claude.version });
  vi.spyOn(procs, "execCli").mockImplementationOnce((_, _args, _opts, done) => done(null, yes))
    .mockImplementation((_, _args, _opts, done) => { finish = done; });
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("unexpected launch"); });
  const registry = new ProviderRegistry([ClaudeDriver]);
  registries.push(registry);
  await registry.load({ added: { driver: "claudeAgent", account, config: { cli: "fixture" } } });
  const live = registry.get("added")!;
  vi.useFakeTimers();
  expect((await live.snapshot()).authenticated).toBe(true);
  if (outcome !== "stale yes") {
    const check = registry.recheck("added");
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === "stop" || outcome === "stop question") {
      await vi.advanceTimersByTimeAsync(3500);
      const events = recordEvents(live.adapter);
      const controller = new AbortController();
      const line = (outcome === "stop" ? live.adapter.sendTurn({ threadId: "group", text: "private" })
        : live.generateText!("private", { quick: { model: "claude-opus-5-6" }, signal: controller.signal })).catch(String);
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "stop") await live.adapter.interruptTurn("group");
      else controller.abort();
      finish(null, yes);
      await Promise.all([check, line]);
      expect(spawn).not.toHaveBeenCalled();
      if (outcome === "stop") expect(events.events).toMatchObject([
        { type: "turn.started" }, { type: "turn.completed", ok: false, stopReason: "interrupted" },
      ]);
      return;
    }
    if (outcome === "group" || outcome === "council") {
      await vi.advanceTimersByTimeAsync(3500);
      const refused = vi.fn();
      const line = (outcome === "group" ? live.adapter.sendTurn({ threadId: "group", text: "private" })
        : live.generateText!("private", { quick: { model: "claude-opus-5-6" } })).catch(refused);
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).not.toHaveBeenCalled();
      finish(null, yes.replace("ed@", "other@"));
      await Promise.all([check, line]);
      expect(refused).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
      return;
    }
    const send = vi.fn(() => live.matchesLogin!());
    const line = Promise.resolve(registry.waitForLogin("added")).then(send);
    await vi.advanceTimersByTimeAsync(outcome === "late" ? 4000 : 500);
    const early = send.mock.calls.length;
    if (outcome === "settings") writeFileSync(join(home, ".claude.json"), '{"oauthAccount":{"emailAddress":"ed@example.com"},"numStartups":7}');
    finish(null, yes);
    await check;
    await vi.advanceTimersByTimeAsync(0);
    expect(live.matchesLogin!()).toBe(true);
    expect(early).toBe(0);
    expect(await line).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    return;
  }
  vi.mocked(version.checkCliVersion).mockResolvedValueOnce({ failure: { state: "unavailable", cliMissing: false } });
  await live.snapshot({ rescan: true });
  expect(live.matchesLogin?.()).not.toBe(true);
  const check = live.snapshot({ refresh: true });
  await vi.advanceTimersByTimeAsync(4000);
  expect(await check).toMatchObject({ signInPending: true });
  login("other@example.com");
  await expect(live.adapter.sendTurn({ threadId: "chat", text: "private" })).rejects.toThrow("Sign in");
  expect(spawn).not.toHaveBeenCalled();
  finish(null, yes);
  await vi.advanceTimersByTimeAsync(0);
  await expect(live.adapter.sendTurn({ threadId: "chat", text: "still private" })).rejects.toThrow("Sign in");
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["logout", "replacement", "stale yes"])("keeps a renewed Claude login through a slow check until %s", async (outcome) => {
  const home = temp.make(join(tmpdir(), "late-helper-"));
  const account = { id: "added", of: "claude", home, generation: 1, identity: accountKey("ed@example.com") };
  writeFileSync(join(home, ".credentials.json"), '{"login":"ed"}');
  writeFileSync(join(home, ".claude.json"), '{"oauthAccount":{"emailAddress":"ed@example.com"}}');
  const yes = JSON.stringify({ loggedIn: true, email: "ed@example.com", authMethod: "claude.ai", configDirectory: home });
  let finish!: Parameters<typeof procs.execCli>[3];
  vi.spyOn(version, "checkCliVersion").mockResolvedValue({ version: ENGINES.claude.version });
  vi.spyOn(procs, "execCli").mockImplementationOnce((_, _args, _opts, done) => done(null, yes))
    .mockImplementation((_, _args, _opts, done) => { finish = done; });
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("helper launched"); });
  const registry = new ProviderRegistry([ClaudeDriver]);
  registries.push(registry);
  await registry.load({ added: { driver: "claudeAgent", account, config: { cli: "fixture" } } });
  const live = registry.get("added")!;
  vi.useFakeTimers();
  const confirmed = await live.snapshot();
  const verified = vi.fn();
  void live.subscriptionIdentity!().then(verified);
  await vi.advanceTimersByTimeAsync(4000);
  expect(verified).toHaveBeenCalledExactlyOnceWith(confirmed.accountIdentity);
  finish(null, yes);
  await vi.advanceTimersByTimeAsync(0);
  const changed = vi.fn();
  live.onSignInChanged!(changed);
  writeFileSync(join(home, ".credentials.json"), '{"login":"ed","accessToken":"renewed"}');
  const check = live.snapshot({ refresh: true });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await check).toMatchObject({ signInPending: true });
  verified.mockClear();
  void live.subscriptionIdentity!().then(verified);
  await vi.advanceTimersByTimeAsync(0);
  expect(verified).toHaveBeenCalledExactlyOnceWith(account.identity);
  await expect(live.generateText!("hello")).rejects.toThrow("helper launched");
  if (outcome !== "logout") {
    writeFileSync(join(home, ".credentials.json"), '{"login":"ed","accessToken":"renewed again"}');
    expect(await live.subscriptionIdentity!()).toBe(account.identity);
    writeFileSync(join(home, ".claude.json"), '{"oauthAccount":');
    expect(await live.subscriptionIdentity!()).toBeUndefined();
    rmSync(join(home, ".claude.json"));
    expect(await live.subscriptionIdentity!()).toBeUndefined();
    writeFileSync(join(home, ".claude.json"), '{"oauthAccount":{"emailAddress":"other@example.com"}}');
    writeFileSync(join(home, ".credentials.json"), '{"login":"other"}');
    await expect(live.generateText!("another")).rejects.toThrow("Sign in");
    expect(await live.subscriptionIdentity!()).toBeUndefined();
  }
  await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS);
  expect(changed).not.toHaveBeenCalled();
  finish(null, outcome === "logout" ? ENGINES.claude.no : outcome === "replacement" ? yes.replace("ed@", "other@") : yes);
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authenticated: outcome === "stale yes" ? undefined : outcome === "replacement" }));
  await expect(live.generateText!("hello")).rejects.toThrow("Sign in");
  expect(spawn).toHaveBeenCalledOnce();
});

it("lets an added Claude account in once its slow answer is there", { timeout: 30_000 }, async () => {
  const check = await slowCheck("claude", true);
  const identity = vi.fn(async () => {});
  check.registry.onAccountIdentity(identity);
  expect(await check.first()).toMatchObject({ state: "checking" });
  check.say("yes");
  await vi.waitFor(() => expect(check.pushed()).toMatchObject({ state: "available", authenticated: true }), { timeout: 3000 });
  expect(identity).toHaveBeenLastCalledWith("claude", expect.objectContaining({ authenticated: true, accountIdentity: expect.any(String) }));
});

describe("a sign-in check that never answers", () => {
  it("reads checking for a while, then offers Sign In in every window, and still takes a later answer", async () => {
    const fake = makeFakeDriver();
    let changed!: Parameters<NonNullable<ProviderInstance["onSignInChanged"]>>[0];
    const create = fake.driver.create;
    fake.driver.create = async (input) => Object.assign(await create(input), {
      onSignInChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
      snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", signInPending: true }),
    });
    const registry = new ProviderRegistry([fake.driver]);
    registries.push(registry);
    await registry.load({ a: { driver: "fake" } });
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);
    // A refresh answers only the window that asked.
    expect((await registry.describe({ refresh: true }))[0]!.snapshot).toEqual({ state: "checking" });
    changed({ authenticated: undefined, account: undefined });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(publish.mock.lastCall![0][0].snapshot).toMatchObject({ state: "available", authChecked: true });
    expect(publish.mock.lastCall![0][0].snapshot.authenticated).toBeUndefined();
    await checks.describe();
    changed({ authenticated: true, account: "ed@example.com" });
    await vi.waitFor(() => expect(publish.mock.lastCall![0][0].snapshot).toMatchObject({ state: "available", authenticated: true, account: "ed@example.com" }));
  });

  it("ends the waiting once, however often the check is asked again", async () => {
    vi.useFakeTimers();
    const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
    const told = vi.fn();
    late.onLate(told);
    const never = new Promise<boolean>(() => {});
    for (let asked = 0; asked < 9; asked++) {
      const answer = late.wait(never);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await answer).toBeUndefined();
      expect(late.pending()).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS - 27_000);
    expect(late.pending()).toBe(false);
    expect(told).toHaveBeenCalledExactlyOnceWith(undefined);
    const again = late.wait(never);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await again).toBeUndefined();
    expect(late.pending()).toBe(false);
  });
});

it("hears a check that fails for everyone who waits on it", async () => {
  const unheard = vi.fn();
  process.on("unhandledRejection", unheard);
  try {
    const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
    const check = Promise.reject(new Error("spawn failed"));
    const asked = () => late.wait(check.then(() => true), 3000, check);
    expect(await Promise.all([asked(), asked()])).toEqual([undefined, undefined]);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(unheard).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unheard);
  }
});

it("gives every new check its own full wait", async () => {
  vi.useFakeTimers();
  const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
  const told = vi.fn();
  late.onLate(told);
  const ask = () => { void late.wait(new Promise<boolean>(() => {})); };
  ask();
  await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS - 1000);
  ask();
  await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS - 1000);
  expect(late.pending()).toBe(true);
  expect(told).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(late.pending()).toBe(false);
  expect(told).toHaveBeenCalledExactlyOnceWith(undefined);
  ask();
  await vi.advanceTimersByTimeAsync(3000);
  expect(late.pending()).toBe(true);
});

it("keeps waiting for the older check when the newer one is unclear", async () => {
  vi.useFakeTimers();
  const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
  const told = vi.fn();
  late.onLate(told);
  let old!: (signedIn: boolean) => void;
  void late.wait(new Promise<boolean>((resolve) => { old = resolve; }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(await late.wait(Promise.resolve(undefined))).toBeUndefined();
  expect(late.pending()).toBe(true);
  expect(told).not.toHaveBeenCalled();
  old(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(told).toHaveBeenCalledExactlyOnceWith(true);
});

it("answers an older check's caller with what the newer one found", async () => {
  vi.useFakeTimers();
  const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
  const ask = () => {
    let answer!: (signedIn: boolean) => void;
    const said = late.wait(new Promise<boolean>((resolve) => { answer = resolve; }));
    return { said, answer };
  };
  const [first, second, third] = [ask(), ask(), ask()];
  first.answer(false);
  expect(await first.said).toBeUndefined();
  expect(late.pending()).toBe(true);
  third.answer(true);
  expect(await third.said).toBe(true);
  expect(late.pending()).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await second.said).toBe(true);
});

it("drops a slow answer once a newer check has answered", async () => {
  vi.useFakeTimers();
  const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
  const told = vi.fn();
  late.onLate(told);
  let old!: (signedIn: boolean) => void;
  void late.wait(new Promise<boolean>((resolve) => { old = resolve; }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(await late.wait(Promise.resolve(false))).toBe(false);
  expect(late.pending()).toBe(false);
  old(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(told).not.toHaveBeenCalled();
});

it("takes in Gemini's slow keyring answer", async () => {
  vi.useFakeTimers();
  let answer!: (signedIn: boolean) => void;
  const signIn = antigravitySignIn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  const told = vi.fn();
  signIn.onChange(told);
  const first = signIn.check();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await first).toBeUndefined();
  expect(signIn.pending()).toBe(true);
  answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(told).toHaveBeenCalledExactlyOnceWith(true);
  expect(signIn.pending()).toBe(false);
});
