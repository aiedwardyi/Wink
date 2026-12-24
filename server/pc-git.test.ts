import { expect, it, vi } from "vitest";
import type { FirstInstall } from "../shared/provider-update.ts";
import { createPcGit } from "./pc-git.ts";
import { GIT_BESIDE, GIT_INSTALL, PROBE_TIMEOUT, ProviderUpdates } from "./provider-updates.ts";

type Answer = string | null | typeof PROBE_TIMEOUT;

function pc({ there = true, answer = null, platform = "win32" }: { there?: boolean; answer?: Answer; platform?: NodeJS.Platform } = {}) {
  const state: { there: boolean; answer: Answer } = { there, answer };
  const installs: Record<string, FirstInstall> = {};
  let running: Promise<void> | undefined;
  const install = vi.fn((kind: string, _cli: string, _command: string) => {
    installs[kind] = { status: "installing", lines: [] };
    running = Promise.resolve();
  });
  const end = (status: "installed" | "failed") => { running = undefined; installs.git = { status, lines: [] }; };
  const updates = { pending: () => running, install, wanted: (kind: string) => kind in installs, firstInstalls: () => ({ ...installs }) };
  const probe = vi.fn(async () => state.answer);
  return { state, installs, install, end, probe, git: createPcGit(updates, probe, () => !state.there, platform) };
}

it.each<[string, Answer, boolean]>([
  ["that fails", null, true],
  ["that answers", "git version 2.56.1.windows.2", false],
  ["from Microsoft", "git version 2.47.1.vfs.0.1", false],
  ["that is a release candidate", "git version 2.50.0.rc0.windows.1", false],
  ["built from source", "git version 2.47.1.432.gabcdef", false],
  ["that prints something else", "The system cannot execute the specified program.", true],
  ["that is only slow", PROBE_TIMEOUT, false],
])("counts a Git %s as what it is, for the install and for a bot's hint", async (_name, answer, broken) => {
  const { git, installs, install } = pc({ answer });
  installs.claudeAgent = { status: "installing", lines: [] };
  await git.check();
  expect(git.hint()).toBe(broken);
  await git.beside("claudeAgent");
  expect(install.mock.calls).toEqual(broken ? [["git", "git", GIT_BESIDE]] : []);
});

it("installs a missing Git with the press, and gives no hint while it installs", async () => {
  const { git, install, end } = pc({ there: false });
  expect(git.hint()).toBe(true);
  void git.beside("codex");
  expect(install.mock.calls).toEqual([["git", "git", GIT_INSTALL]]);
  expect(git.hint()).toBe(false);
  end("failed");
  expect(git.hint()).toBe(true);
});

it.each<[NodeJS.Platform, boolean]>([["darwin", true], ["darwin", false], ["linux", true], ["linux", false]])("never asks for, installs or speaks of Git on %s (Git there: %s)", async (platform, there) => {
  const { git, installs, install, probe } = pc({ there, platform });
  installs.codex = { status: "installing", lines: [] };
  await git.check();
  await git.beside("codex");
  await git.again();
  expect(probe).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect(git.hint()).toBe(false);
  expect(git.shown()).toEqual({ codex: { status: "installing", lines: [] } });
});

it("installs no Git for an AI whose install was cancelled meanwhile", async () => {
  const { git, install } = pc();
  await git.beside("claudeAgent");
  expect(install).not.toHaveBeenCalled();
});

it("installs no Git after Cancel while the Git that is there is still being checked", async () => {
  let checked!: (answer: null) => void;
  let ended!: () => void;
  const checking = new Promise<null>((resolve) => { checked = resolve; });
  const installing = new Promise<void>((resolve) => { ended = resolve; });
  const install = vi.fn(async (_kind: string) => { await installing; });
  const updates = new ProviderUpdates({ nativeMuse: () => true, hold: () => () => {}, latest: async () => null, probe: async () => null, install });
  const git = createPcGit(updates, () => checking, () => false, "win32");
  updates.install("claudeAgent", "made-up", "fake-install");
  const beside = git.beside("claudeAgent");
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  // Its installer takes a moment to end.
  const cancelled = updates.cancel("claudeAgent");
  checked(null);
  await beside;
  ended();
  await cancelled;
  expect(updates.firstInstalls()).toEqual({});
  expect(install.mock.calls.map(([kind]) => kind)).toEqual(["claudeAgent"]);
});

it("forgets a failed Git once one that answers is there, from Try Again or by itself", async () => {
  const { git, state, install, end } = pc({ there: false });
  await git.again();
  end("failed");
  expect(git.shown().git!.status).toBe("failed");
  Object.assign(state, { there: true, answer: null });
  await git.again();
  expect(install.mock.calls.map(([, , command]) => command)).toEqual([GIT_INSTALL, GIT_BESIDE]);
  end("failed");
  expect(git.shown().git!.status).toBe("failed");
  state.answer = "git version 2.56.1";
  await git.again();
  expect(install).toHaveBeenCalledTimes(2);
  expect(git.shown().git!.status).toBe("installed");
});
