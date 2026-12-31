import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { antigravitySignIn } from "./drivers/antigravity-auth.ts";
import { lateSignIn, SIGN_IN_ANSWER_MS } from "./drivers/auth-status.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { createInstanceChecks } from "./instance-checks.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const temp = createTempDirs();
const registries: ProviderRegistry[] = [];
afterEach(async () => {
  vi.useRealTimers();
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
