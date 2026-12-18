import { existsSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";

import { createAskPrs } from "./ask-prs.ts";
import type { TaskAsk } from "./task-asks.ts";
import { removeTestData } from "./testing/test-home.ts";
import { createPrTries } from "./tries-prs.ts";
import { createTries, saveTry, triesPath, VERIFY_TRIES_DIR } from "./tries.ts";
import { UNLANDED_REFRESH_MS } from "./unlanded.ts";

type Check = { name: string; conclusion: string | null; url: string; workflow?: string };
type View = { head: string; checks: Check[] };
const asks: TaskAsk[] = [{ id: "A1", ask: "fix the build", status: "building", ref: "PR #12", at: 1, changedAt: 1 }];
const failed = (name: string, url = `https://github.com/o/r/actions/runs/${name}-fail`): Check => ({ name, conclusion: "FAILURE", url });
const passed = (name: string, url = `https://github.com/o/r/actions/runs/${name}-pass`): Check => ({ name, conclusion: "SUCCESS", url });
const running = (name: string): Check => ({ name, conclusion: null, url: "" });
const rows = () => existsSync(triesPath("bot-1")) ? readFileSync(triesPath("bot-1"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const short = () => rows().map(row => [row.check, row.try, row.result, row.got, row.sha]);

function rig(views: View[]) {
  let clock = 1_000, at = 0;
  const tries = createPrTries({ context: () => ({ project: "c:\\work\\app", model: "claude-test" }) });
  const prs = createAskPrs({
    repoDir: () => "C:/repo",
    now: () => clock,
    checks: tries.seen,
    gh: async () => {
      const view = views[Math.min(at++, views.length - 1)]!;
      return JSON.stringify({
        state: "OPEN", headRefOid: view.head,
        statusCheckRollup: view.checks.map(check => ({ __typename: "CheckRun", name: check.name, ...check.workflow ? { workflowName: check.workflow } : {}, status: check.conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: check.conclusion, detailsUrl: check.url })),
      });
    },
  });
  return async (times: number) => {
    for (let i = 0; i < times; i++) {
      prs.take("bot-1", "thread-1", asks);
      await prs.settled();
      await tries.settled();
      clock += UNLANDED_REFRESH_MS;
    }
  };
}

const H1 = "1".repeat(40), H2 = "2".repeat(40);

beforeEach(() => removeTestData(VERIFY_TRIES_DIR));

it("saves a failed check on an ask's PR as a MISS and the same check green after a new commit as a HIT", async () => {
  await rig([
    { head: H1, checks: [failed("test"), passed("lint")] },
    { head: H1, checks: [failed("test"), passed("lint")] },
    { head: H2, checks: [running("test"), passed("lint")] },
    { head: H2, checks: [passed("test"), passed("lint")] },
  ])(4);
  expect(short()).toEqual([["test", 1, "MISS", "fail", H1], ["test", 2, "HIT", "pass", H2]]);
  const [miss, hit] = rows();
  expect(miss).toMatchObject({ bot: "bot-1", chat: "thread-1", kind: "pr", expected: "pass", project: "c:\\work\\app", model: "claude-test", evidence: "https://github.com/o/r/actions/runs/test-fail", fixed: false, status: "completed", files: [] });
  expect(hit).toMatchObject({ episode: miss.episode, evidence: "https://github.com/o/r/actions/runs/test-pass", fixed: true });
});

it("saves a check that turns green again on the same commit as NO-READING", async () => {
  await rig([{ head: H1, checks: [failed("test")] }, { head: H1, checks: [passed("test")] }])(2);
  expect(short()).toEqual([["test", 1, "MISS", "fail", H1], ["test", 2, "NO-READING", "pass", H1]]);
});

it("counts a check failing again on a new commit as the next MISS", async () => {
  await rig([{ head: H1, checks: [failed("test")] }, { head: H2, checks: [failed("test")] }])(2);
  expect(short()).toEqual([["test", 1, "MISS", "fail", H1], ["test", 2, "MISS", "fail", H2]]);
});

it("does not save the same failure again after a restart, and keeps counting from the saved rows", async () => {
  await rig([{ head: H1, checks: [failed("test")] }])(1);
  await rig([{ head: H1, checks: [failed("test")] }, { head: H2, checks: [passed("test")] }])(2);
  expect(short()).toEqual([["test", 1, "MISS", "fail", H1], ["test", 2, "HIT", "pass", H2]]);
});

const H3 = "3".repeat(40);
const ask = (ref: string): TaskAsk[] => [{ id: "A1", ask: "fix the build", status: "building", ref, at: 1, changedAt: 1 }];
const rowsOf = (bot: string) => existsSync(triesPath(bot)) ? readFileSync(triesPath(bot), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.kind === "pr") : [];
const rollup = (head: string, checks: Check[], url = "https://github.com/o/r/pull/12") => JSON.stringify({
  state: "OPEN", url, headRefOid: head,
  statusCheckRollup: checks.map(check => ({ __typename: "CheckRun", name: check.name, ...check.workflow ? { workflowName: check.workflow } : {}, status: "COMPLETED", conclusion: check.conclusion, detailsUrl: check.url })),
});

it("closes an ask whose PR merged when the gh sign-in may not read checks, and saves no tries for that look", async () => {
  const calls: string[][] = [];
  const tries = createPrTries({ context: () => ({ project: "", model: "m" }) });
  const prs = createAskPrs({
    repoDir: () => "C:/repo", checks: tries.seen,
    gh: async (_cwd, args) => {
      calls.push(args);
      if (args.at(-1)!.includes("statusCheckRollup")) throw new Error("GraphQL: Resource not accessible by personal access token (repository.pullRequest.commits.nodes.0.commit.statusCheckRollup)");
      return JSON.stringify({ state: "MERGED", mergedAt: "2026-12-18T00:00:00Z" });
    },
  });
  prs.take("bot-1", "thread-1", asks);
  await prs.settled();
  await tries.settled();
  expect(prs.take("bot-1", "thread-1", asks)).toEqual(["A1"]);
  expect(prs.failedNote("bot-1", "thread-1", asks)).toBe("");
  expect(calls.map(args => args.at(-1))).toEqual(["state,mergedAt,url,headRefOid,statusCheckRollup", "state,mergedAt"]);
  expect(rows()).toEqual([]);
});

it("saves nothing for same-named checks on one unchanged commit, one cancelled and one green", async () => {
  await rig(Array.from({ length: 4 }, () => ({ head: H1, checks: [{ name: "build", conclusion: "CANCELLED", url: "https://github.com/o/r/actions/runs/1" }, passed("build")] })))(4);
  expect(rows()).toEqual([]);
});

it("reads a cancelled, stale or waiting check as no reading", async () => {
  await rig([{ head: H1, checks: ["CANCELLED", "STALE", "ACTION_REQUIRED"].map(conclusion => ({ name: conclusion.toLowerCase(), conclusion, url: "" })) }])(1);
  expect(rows()).toEqual([]);
});

it("tells same-named checks of two workflows apart, and reads one workflow's same-named runs as one reading", async () => {
  await rig(Array.from({ length: 4 }, () => ({ head: H1, checks: [
    { ...failed("build"), workflow: "CI" }, { ...passed("build"), workflow: "Nightly" },
    { ...failed("lint"), workflow: "CI" }, { ...passed("lint"), workflow: "CI" },
  ] })))(4);
  expect(short()).toEqual([["CI / build", 1, "MISS", "fail", H1], ["CI / lint", 1, "MISS", "fail", H1]]);
});

it("saves a check's link without its query, fragment or sign-in", async () => {
  await rig([{ head: H1, checks: [failed("test", "https://bot:Sup3rS3cretPw@ci.example.com/run/7?sig=abc&token=xyz#log")] }])(1);
  expect(rows().map(row => [row.evidence, row.runId])).toEqual([["https://ci.example.com/run/7", "https://ci.example.com/run/7"]]);
  expect(readFileSync(triesPath("bot-1"), "utf8")).not.toContain("Sup3rS3cretPw");
});

it("gives each look at a PR to every bot and chat whose ask holds it", async () => {
  let clock = 1_000, at = 0;
  const views = [rollup(H1, [failed("test")]), rollup(H2, [passed("test")])];
  const tries = createPrTries({ context: () => ({ project: "", model: "m" }) });
  const prs = createAskPrs({ repoDir: () => "C:/repo", now: () => clock, checks: tries.seen, gh: async () => views[Math.min(at++, views.length - 1)]! });
  for (let i = 0; i < 2; i++) {
    prs.take("bot-1", "thread-1", asks);
    prs.take("bot-2", "thread-2", asks);
    await prs.settled();
    await tries.settled();
    clock += UNLANDED_REFRESH_MS;
  }
  for (const [bot, chat] of [["bot-1", "thread-1"], ["bot-2", "thread-2"]]) {
    expect(rowsOf(bot).map(row => [row.chat, row.check, row.result, row.sha, JSON.parse(row.episode)[0]])).toEqual([[chat, "test", "MISS", H1, "o/r#12"], [chat, "test", "HIT", H2, "o/r#12"]]);
  }
});

it("saves checks only of the one known repo that holds a bare PR number, and none when two repos hold it", async () => {
  const look = async (held: Record<string, string>) => {
    removeTestData(VERIFY_TRIES_DIR);
    const tries = createPrTries({ context: () => ({ project: "", model: "m" }) });
    const prs = createAskPrs({
      repoDir: () => "C:/folder", repos: () => ["acme/docs", "acme/app"], checks: tries.seen,
      gh: async (_cwd, args) => {
        const repo = args.includes("--repo") ? args[args.indexOf("--repo") + 1]! : undefined;
        if (!repo) throw new Error("fatal: not a git repository (or any of the parent directories): .git");
        const state = held[repo];
        if (!state) throw new Error("GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)");
        const checks = [state === "CLOSED" ? failed("build", "https://github.com/acme/docs/actions/runs/1") : passed("build")];
        return JSON.stringify({ ...JSON.parse(rollup(H3, checks, `https://github.com/${repo}/pull/12`)), state });
      },
    });
    for (let i = 0; i < 2; i++) {
      prs.take("bot-1", "thread-1", ask("PR 12"));
      await prs.settled();
    }
    await tries.settled();
    return rowsOf("bot-1").map(row => [row.check, row.result, JSON.parse(row.episode)[0]]);
  };
  // the bot's open PR is acme/app#12; acme/docs#12 was closed unmerged with a red check
  expect(await look({ "acme/docs": "CLOSED", "acme/app": "OPEN" })).toEqual([]);
  expect(await look({ "acme/docs": "CLOSED" })).toEqual([["build", "MISS", "acme/docs#12"]]);
});

it("reads a solved check back as solved after its rows are cut, and saves no second HIT", async () => {
  await rig([{ head: H1, checks: [failed("test")] }, { head: H2, checks: [passed("test")] }])(2);
  for (let i = 0; i < 300; i++) {
    await saveTry({ ts: new Date(Date.now() + 60_000 + i).toISOString(), bot: "bot-1", chat: "thread-1", runId: `c${i}`, episode: `c${i}`, try: 1, expected: "pass", got: "pass", fixed: true, status: "completed", files: [], project: "", kind: "test", check: "pnpm test", result: "HIT", model: "m", evidence: "pnpm test -> exit 0" });
  }
  const before = rows().filter(row => row.kind === "pr").length;
  await rig([{ head: H2, checks: [passed("test")] }])(1);
  expect(rows().filter(row => row.kind === "pr").length).toBe(before);
});

it("reads a solved Live Verify problem back as solved after its rows are cut", async () => {
  const end = (runId: string, problems: number) => ({ bot: "bot-1", chat: "thread-1", runId, episode: "lv", status: "completed" as const, problems, files: ["site/index.html"] });
  const record = createTries();
  await record(end("v1", 2));
  await record(end("v2", 0));
  for (let i = 0; i < 300; i++) {
    await saveTry({ ts: new Date(Date.now() + 60_000 + i).toISOString(), bot: "bot-1", chat: "thread-1", runId: `c${i}`, episode: `c${i}`, try: 1, expected: "pass", got: "pass", fixed: true, status: "completed", files: [], project: "", kind: "test", check: "pnpm test", result: "HIT", model: "m", evidence: "pnpm test -> exit 0" });
  }
  await createTries()(end("v3", 0));
  expect(rows().filter(row => row.runId === "v3").map(row => [row.try, row.fixed])).toEqual([[3, false]]);
});
