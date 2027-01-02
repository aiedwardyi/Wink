import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CARD_NEXT } from "../electron/worker-selector.mjs";
import { AccountService } from "./accounts.ts";
import type { AccountContext } from "./account-policy.ts";
import { DATA_DIR } from "./config.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { workerLaunchResponse } from "./worker-panes.ts";
import { createResumeAccount, RESUME_NUDGE, resumeArgs, type WorkerResume } from "./worker-resume.ts";

const ID = "00000000-0000-4000-8000-000000000001";
type ResumeInstance = { enabled: boolean; driverKind: string; account?: AccountContext };
let serial = 0;

async function fixture() {
  const bases: InstanceConfigMap = { codex: { driver: "codex", environment: { CODEX_HOME: join(DATA_DIR, "base") } } };
  const accounts = new AccountService(join(DATA_DIR, `resume-${++serial}`), () => bases);
  const pending = await accounts.add("codex");
  const account = await accounts.identify(pending.id, "identity");
  const snapshot = { state: "available", authenticated: true };
  const live: ResumeInstance = { enabled: true, driverKind: "codex", account };
  const registry = { describeCached: vi.fn(async () => [{ instanceId: account.id, snapshot }]), get: vi.fn(() => live), accountAvailable: vi.fn(() => true) };
  const resolve = createResumeAccount(registry, accounts, () => bases);
  return { accounts, account, registry, snapshot, live, resolve };
}

describe("resume account admission", () => {
  it("resolves only the ready captured generation", async () => {
    const f = await fixture();
    expect(await f.resolve(f.account.id, f.account.generation)).toBe(f.accounts.get(f.account.id));
    expect(await f.resolve(f.account.id, f.account.generation + 1)).toBeUndefined();
  });

  it("rejects a signed-out account without selecting another account", async () => {
    const f = await fixture();
    f.snapshot.authenticated = false;
    expect(await f.resolve(f.account.id, f.account.generation)).toBeUndefined();
  });

  it("rebuilds a ready base account from current configuration and rejects it when signed out", async () => {
    const f = await fixture();
    f.live.account = undefined;
    f.registry.describeCached.mockResolvedValue([{ instanceId: "codex", snapshot: f.snapshot }]);
    expect(await f.resolve("codex", 0)).toMatchObject({ id: "codex", generation: 0, home: join(DATA_DIR, "base") });
    f.snapshot.authenticated = false;
    expect(await f.resolve("codex", 0)).toBeUndefined();
  });

  it("rejects a draining account even while its last probe is authenticated", async () => {
    const f = await fixture();
    await f.accounts.drain(f.account.id, "codex");
    expect(await f.resolve(f.account.id, f.account.generation)).toBeUndefined();
  });

  it("rejects stopped and blocked accounts", async () => {
    const f = await fixture();
    f.registry.accountAvailable.mockReturnValue(false);
    expect(await f.resolve(f.account.id, f.account.generation)).toBeUndefined();
    f.registry.accountAvailable.mockReturnValue(true);
    await f.accounts.stop(f.account.id);
    expect(await f.resolve(f.account.id, f.account.generation)).toBeUndefined();
  });
});

describe("resume argv", () => {
  it.each(["claude", "codex"] as const)("keeps %s flags and replaces the prompt with the exact nudge", (engine) => {
    const resume: WorkerResume = { engine, nativeId: ID, accountId: engine, accountGeneration: 0,
      template: { executable: engine, args: ["--model=fixture", ...(engine === "claude" ? ["--session-id=old", "--effort", "high", "--continue", "--fork-session"] : ["-c", "model_reasoning_effort=high", "--last"]), "old prompt"] } };
    const args = resumeArgs(resume);
    expect(args).toEqual(engine === "claude" ? ["--model=fixture", "--effort", "high", "-r", ID, RESUME_NUDGE]
      : ["resume", ID, "--model=fixture", "-c", "model_reasoning_effort=high", RESUME_NUDGE]);
  });

  it("replaces a previous exact selector and moves legacy pane grants off argv", () => {
    const args = resumeArgs({ engine: "codex", nativeId: ID, accountId: "codex", accountGeneration: 0,
      template: { executable: "codex", args: ["resume", "old-id", "-c", "shell_environment_policy.set.ORBIT_MSG_AUTH='\u0000ORBIT_MSG_AUTH\u0000'", "old nudge"] } });
    expect(args.slice(0, 4)).toEqual(["resume", ID, "-c", "shell_environment_policy.inherit='all'"]);
    expect(args[4]).toBe("--no-daemon");
    expect(args).toContain("--no-daemon");
    expect(args.at(-1)).toBe(RESUME_NUDGE);
    expect(args.join(" ")).not.toContain("\u0000");
    expect(args.join(" ")).not.toContain("shell_environment_policy.set");
  });

  it("moves a spaced legacy pane grant off argv too", () => {
    const args = resumeArgs({ engine: "codex", nativeId: ID, accountId: "codex", accountGeneration: 0,
      template: { executable: "codex", args: ["resume", "old-id", "-c", " shell_environment_policy.set.ORBIT_MSG_AUTH = 'fixture'", "old nudge"] } });
    expect(args.join(" ")).not.toContain("fixture");
    expect(args).toContain("--no-daemon");
  });

  it("tells a worker resumed while BLOCKED to wait instead of continuing the card", async () => {
    const resume: WorkerResume = { engine: "claude", nativeId: ID, accountId: "claude", accountGeneration: 0, template: { executable: "claude", args: ["task"] } };
    const line = RESUME_NUDGE.replace("Then continue the card.", "You were BLOCKED on: FIX-B which key? Wait for an answer; do not continue the card.");
    expect(resumeArgs({ ...resume, blocked: "FIX-B which key?" }).at(-1)).toBe(line);
    expect(resumeArgs({ ...resume, blocked: "FIX-B\n  no key" }).at(-1)).toContain("You were BLOCKED on: FIX-B no key. Wait for an answer;");
    let seen: unknown;
    const access = { url: "http://127.0.0.1:9", token: "t" };
    await workerLaunchResponse(access, "t", { botId: "bot", command: "", environment: {}, resume: { ...resume, blocked: "FIX-B which key?" } },
      (async (input: unknown) => { seen = input; return null; }) as unknown as Parameters<typeof workerLaunchResponse>[3]);
    expect(seen).toMatchObject({ resume: { blocked: "FIX-B which key?" } });
  });

  it("tells a worker that waits for its card that it has none, never to go on with it", () => {
    const first = `Fix the header. Only read for now. ${CARD_NEXT}`;
    const none = `You have no card yet: only read, change nothing. ${CARD_NEXT}`;
    const resume: WorkerResume = { engine: "claude", nativeId: ID, accountId: "claude", accountGeneration: 0, template: { executable: "claude", args: [first] } };
    expect(resumeArgs(resume).at(-1)).toBe(RESUME_NUDGE.replace("Then continue the card.", none));
    expect(resumeArgs({ ...resume, moved: "Claude 2" }).at(-1)).toMatch(/^Continuing with the Claude 2 account\. /);
    const fresh = resumeArgs({ ...resume, moved: "Claude 2", fresh: true }).at(-1)!;
    expect(fresh.startsWith(`${first} Continuing with the Claude 2 account. The earlier conversation did not carry over. `)).toBe(true);
    for (const text of [resumeArgs({ ...resume, moved: "Claude 2" }).at(-1)!, fresh]) {
      expect(text.endsWith(none)).toBe(true);
      expect(text).not.toContain("the card");
    }
  });

  it("hands a reopened worker the new message instead of its old card", async () => {
    const resume: WorkerResume = { engine: "claude", nativeId: ID, accountId: "claude", accountGeneration: 0, template: { executable: "claude", args: ["task"] }, asked: "And the docs?" };
    expect(resumeArgs(resume)).toEqual(["-r", ID, "Wink closed this terminal after your report and opened this conversation again. New message: And the docs?"]);
    expect(resumeArgs({ ...resume, engine: "codex", template: { executable: "codex", args: ["task"] } })).toEqual(["resume", ID, expect.stringContaining("New message: And the docs?")]);
    const launch = vi.fn<Parameters<typeof workerLaunchResponse>[3]>(async () => null);
    await workerLaunchResponse({ url: "http://127.0.0.1:9", token: "t" }, "t", { botId: "bot", command: "", environment: {}, resume }, launch);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ resume: expect.objectContaining({ asked: "And the docs?" }) }));
  });

  it("rejects invalid identities and unknown flags instead of guessing their arity", () => {
    const resume: WorkerResume = { engine: "claude", nativeId: ID, accountId: "claude", accountGeneration: 0, template: { executable: "claude", args: ["--unknown", "value", "task"] } };
    expect(() => resumeArgs(resume)).toThrow("Unsupported");
    expect(() => resumeArgs({ ...resume, nativeId: "latest" })).toThrow("identity");
    expect(() => resumeArgs({ ...resume, template: { executable: "codex", args: [] } })).toThrow("identity");
    expect(() => resumeArgs({ ...resume, template: { executable: "claude", args: ["first positional", "second positional"] } })).toThrow("Ambiguous");
  });
});
