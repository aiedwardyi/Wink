import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

import { removeTestData } from "./testing/test-home.ts";
import { createTries, triesPath, VERIFY_TRIES_DIR, type TryEnd } from "./tries.ts";
import { workspaceDir } from "./workspace.ts";

const end = (runId: string, extra: Partial<TryEnd> = {}): TryEnd => ({ bot: "bot-1", chat: "thread-1", runId, episode: "episode-1", status: "completed", problems: 0, files: ["site/index.html"], ...extra });
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", windowsHide: true });
const rows = () => existsSync(triesPath("bot-1")) ? readFileSync(triesPath("bot-1"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

beforeEach(() => {
  removeTestData(workspaceDir("bot-1"));
  removeTestData(VERIFY_TRIES_DIR);
});

it("saves one row for a run that finishes twice", async () => {
  const record = createTries();
  await record(end("run-1", { problems: 3 }));
  await record(end("run-1", { problems: 3 }));
  expect(rows()).toHaveLength(1);
});

it("numbers tries within an episode and marks a clean re-run after problems fixed once", async () => {
  const record = createTries();
  await record(end("run-1", { problems: 2 }));
  await record(end("run-2", { status: "blocked", errorCode: "busy" }));
  await record(end("run-3"));
  await record(end("run-4"));
  await record(end("run-5", { episode: "episode-2" }));
  expect(rows().map(row => [row.episode, row.try, row.got, row.fixed])).toEqual([
    ["episode-1", 1, 2, false], ["episode-1", 2, null, false], ["episode-1", 3, 0, true], ["episode-1", 4, 0, false], ["episode-2", 1, 0, false],
  ]);
});

it("continues an episode's tries and fixed state from the saved rows after a restart", async () => {
  await createTries()(end("run-1", { problems: 2 }));
  await createTries()(end("run-2", { episode: "episode-2", problems: 1 }));
  await createTries()(end("run-3"));
  expect(rows().map(row => [row.episode, row.try, row.got, row.fixed])).toEqual([["episode-1", 1, 2, false], ["episode-2", 1, 1, false], ["episode-1", 2, 0, true]]);
});

it("saves no reading for a check that did not finish, whatever it counted", async () => {
  const record = createTries();
  await record(end("run-1", { status: "blocked", errorCode: "timeout", problems: 4 }));
  await record(end("run-2", { status: "blocked", errorCode: "cancelled" }));
  await record(end("run-3", { status: "blocked", errorCode: "page-failed" }));
  expect(rows().map(row => [row.status, row.got])).toEqual([["timeout", null], ["cancelled", null], ["blocked", null]]);
});

it("returns before touching the disk, so the check never waits on it", async () => {
  const saved = createTries()(end("run-1"));
  expect(existsSync(workspaceDir("bot-1"))).toBe(false);
  await saved;
  expect(rows()).toEqual([{ ts: expect.any(String), bot: "bot-1", chat: "thread-1", runId: "run-1", episode: "episode-1", try: 1, expected: 0, got: 0, fixed: false, status: "completed", files: ["site/index.html"] }]);
});

it("saves outside the bot's folder, so a check ending after trash makes no folder there", async () => {
  await createTries()(end("run-1"));
  expect(rows()).toHaveLength(1);
  expect(existsSync(workspaceDir("bot-1"))).toBe(false);
});

it("logs a failed write and never throws", async () => {
  mkdirSync(triesPath("bot-1"), { recursive: true });
  const log = vi.fn();
  await expect(createTries(log)(end("run-1"))).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("could not save a try"));
});

it("records the worktree HEAD when the checked folder is in git", async () => {
  const repo = mkdtempSync(join(tmpdir(), "wink-tries-"));
  try {
    git("init", "-q", repo);
    git("-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "start");
    const head = git("-C", repo, "rev-parse", "HEAD").trim();
    const tree = join(repo, "tree");
    git("-C", repo, "worktree", "add", "-q", "-b", "side", tree);
    git("-C", repo, "pack-refs", "--all");
    mkdirSync(join(tree, "site"));
    await createTries()(end("run-1", { repo }));
    await createTries()(end("run-2", { repo: join(tree, "site") }));
    await createTries()(end("run-3", { repo: join(tmpdir(), "wink-tries-missing") }));
    expect(rows().map(row => row.sha)).toEqual([head, head, undefined]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("keeps a HEAD only when it reads as a commit id", async () => {
  const repo = mkdtempSync(join(tmpdir(), "wink-tries-"));
  try {
    const dot = join(repo, ".git");
    mkdirSync(join(dot, "refs", "heads"), { recursive: true });
    writeFileSync(join(repo, "secret.txt"), "private line\n");
    writeFileSync(join(dot, "refs", "heads", "main"), "ref: refs/heads/other\n");
    for (const [i, text] of ["not a sha\n", "ref: ../secret.txt\n", "ref: refs/heads/main\n", `${"a".repeat(40)}\n`].entries()) {
      writeFileSync(join(dot, "HEAD"), text);
      await createTries()(end(`run-${i}`, { repo }));
    }
    expect(rows().map(row => row.sha)).toEqual([undefined, undefined, undefined, "a".repeat(40)]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
