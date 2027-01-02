import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("../env-path.ts");
  vi.doUnmock("node:child_process");
  vi.resetModules();
});

it("identifies an execution-policy refusal without proposing installation", async () => {
  vi.doMock("../env-path.ts", async importOriginal => {
    const original = await importOriginal<typeof import("../env-path.ts")>();
    return {
      ...original, findCliCandidates: () => [], hasCliFile: () => true, cliWords: (cli: string) => cli.split(" "),
      resolveCliSpawn: (cli: string, args: string[]) => ({ command: cli.split(" ")[0], args: [...cli.split(" ").slice(1), ...args] }),
    };
  });
  const policy = "File sample.ps1 cannot be loaded because running scripts is disabled on this system. See about_Execution_Policies.";
  const refused = vi.fn((_cmd, _args, _opts, callback) => callback(Object.assign(Error(policy), { code: 1 }), "", policy));
  vi.doMock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), execFile: refused }));
  const { checkCliVersion } = await import("./cli-version.ts");
  const result = await checkCliVersion("powershell.exe -File C:/fixture/sample.ps1", { env: { PATH: "" } });
  expect(refused).toHaveBeenCalledOnce();
  expect(result.failure?.state).toBe("unavailable");
  expect(result.failure).not.toMatchObject({ cliMissing: true });
  expect(result.failure).toMatchObject({ reason: expect.stringMatching(/execution polic|scripts (?:are|is) disabled/i) });
});

it.each([
  ["policy", { code: 1 }, "File sample.ps1 cannot be loaded because running scripts is disabled on this system. See about_Execution_Policies.", /polic/i],
  ["time-out", { code: null, killed: true, signal: "SIGTERM" }, "", /timed out|too long|in time/i],
  ["no access", { code: "EACCES" }, "spawn sample EACCES", /access|permission|denied/i],
  ["silence", { code: 1 }, "", /did not answer/i],
] as const)("says why an installed AI does not answer: %s", async (_name, facts, words, reason) => {
  vi.doMock("../env-path.ts", async importOriginal => ({
    ...await importOriginal<typeof import("../env-path.ts")>(), findCliCandidates: () => [], hasCliFile: () => true, cliWords: (cli: string) => cli.split(" "),
    resolveCliSpawn: (cli: string, args: string[]) => ({ command: cli.split(" ")[0], args: [...cli.split(" ").slice(1), ...args] }),
  }));
  const run = vi.fn((_cmd, _args, _opts, done) => done(Object.assign(new Error(words || "Command failed"), facts), "", words));
  vi.doMock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), execFile: run }));
  const { checkCliVersion } = await import("./cli-version.ts");
  const { failure } = await checkCliVersion("powershell.exe -File C:/fixture/sample.ps1", { env: { PATH: "" } });
  expect(failure?.cliMissing ?? false).toBe(false);
  expect(failure?.reason).toMatch(reason);
});

it.each([["asleep", {}, "first"], ["asleep", {}, "all"], ["switched off", { ORBIT_NO_WSL: "1" }, "first"], ["switched off", { ORBIT_NO_WSL: "1" }, "all"]] as const)("names WSL instead of an answer nobody asked for: %s %j %s", async (_name, env, search) => {
  vi.doMock("../env-path.ts", async importOriginal => ({ ...await importOriginal<typeof import("../env-path.ts")>(), findCliCandidates: () => [] }));
  const run = vi.fn();
  vi.doMock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), execFile: run }));
  const { setWslGateForTests } = await import("../wsl-gate.ts");
  setWslGateForTests({ platform: "win32", env, listRunning: () => "" });
  const { checkCliVersion } = await import("./cli-version.ts");
  expect((await checkCliVersion("wsl sample", { env: { PATH: "" } }, false, search)).failure).toEqual({ state: "unavailable", reason: "WSL isn't running", cliMissing: false });
  expect(run).not.toHaveBeenCalled();
});
