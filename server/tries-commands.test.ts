import { existsSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { codexShell } from "./drivers/shell-exit.ts";
import { removeTestData } from "./testing/test-home.ts";
import { createCommandTries } from "./tries-commands.ts";
import { triesPath, VERIFY_TRIES_DIR } from "./tries.ts";

let n = 0;
const base = (threadId: string) => ({ eventId: `e${++n}`, provider: "codex" as const, threadId, createdAt: new Date(0).toISOString(), turnId: "turn-1", itemId: `item-${n}` });
// Through the driver's own reading of a finished command, as the engine reports it.
const run = (command: string, exitCode: number, threadId = "thread-1") => ({ ...base(threadId), type: "item.completed", itemType: "tool", ok: exitCode === 0, ...codexShell({ type: "commandExecution", command, exitCode, status: "completed" }) }) as RuntimeEvent;
const edit = (path: string, threadId = "thread-1") => ({ ...base(threadId), type: "item.completed", itemType: "tool", ok: true, writes: [path] }) as RuntimeEvent;
const plain = (ok: boolean) => ({ ...base("thread-1"), type: "item.completed", itemType: "tool", ok }) as RuntimeEvent;
const rows = () => existsSync(triesPath("bot-1")) ? readFileSync(triesPath("bot-1"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const short = () => rows().map(row => [row.check, row.try, row.result, row.got, row.files]);

function rig() {
  const tries = createCommandTries({ context: threadId => threadId.startsWith("thread") ? { bot: "bot-1", chat: threadId, project: "c:\\work\\app", model: "gpt-test" } : undefined });
  return { feed: async (...events: RuntimeEvent[]) => { for (const event of events) tries.event(event); await tries.settled(); } };
}

beforeEach(() => removeTestData(VERIFY_TRIES_DIR));

it("saves a failing command re-run after an edit as one try, a HIT when it passes", async () => {
  await rig().feed(run("pnpm test", 1), edit("src/a.ts"), run("pnpm test", 0));
  expect(rows()).toEqual([{
    ts: expect.any(String), bot: "bot-1", chat: "thread-1", runId: expect.any(String), episode: expect.any(String), try: 1, expected: "pass", got: "pass", fixed: true, status: "completed",
    files: ["src/a.ts"], project: "c:\\work\\app", kind: "test", check: "pnpm test", result: "HIT", model: "gpt-test", evidence: "pnpm test -> exit 0",
  }]);
});

it("numbers each re-run after edits within one problem, and opens a new problem after it passes", async () => {
  const { feed } = rig();
  await feed(run("pnpm test", 1), edit("src/a.ts"), run("pnpm test", 2), edit("src/b.ts"), edit("src/b.ts"), run("pnpm test", 0));
  await feed(edit("src/z.ts"), run("pnpm test", 1), edit("src/c.ts"), run("pnpm test", 0));
  expect(short()).toEqual([["pnpm test", 1, "MISS", "fail", ["src/a.ts"]], ["pnpm test", 2, "HIT", "pass", ["src/b.ts"]], ["pnpm test", 1, "HIT", "pass", ["src/c.ts"]]]);
  const [first, second, third] = rows();
  expect(first.evidence).toBe("pnpm test -> exit 2");
  expect(second.episode).toBe(first.episode);
  expect(third.episode).not.toBe(first.episode);
});

it("saves a pass/fail flip with no file change between as NO-READING, never HIT or MISS", async () => {
  const { feed } = rig();
  await feed(run("pnpm test", 1), run("pnpm test", 0), run("pnpm build", 0), run("pnpm build", 1), run("pnpm build", 1));
  expect(short()).toEqual([["pnpm test", 1, "NO-READING", "pass", []], ["pnpm build", 1, "NO-READING", "fail", []]]);
});

it("counts only this chat's edits, and another command between is not a re-run", async () => {
  const { feed } = rig();
  await feed(run("pnpm test", 1), edit("src/a.ts", "thread-2"), run("pnpm lint", 0), run("pnpm test", 0));
  expect(short()).toEqual([["pnpm test", 1, "NO-READING", "pass", []]]);
});

it("saves nothing for a tool result with no exit code or a chat with no bot", async () => {
  const { feed } = rig();
  await feed(plain(false), edit("src/a.ts"), plain(true), run("pnpm test", 1, "room-1"), edit("src/a.ts", "room-1"), run("pnpm test", 0, "room-1"));
  expect(rows()).toEqual([]);
});

it("returns before touching the disk, so the turn never waits on it", async () => {
  const tries = createCommandTries({ context: () => ({ bot: "bot-1", chat: "thread-1", project: "", model: "m" }) });
  tries.event(run("pnpm test", 1));
  tries.event(edit("src/a.ts"));
  tries.event(run("pnpm test", 0));
  expect(existsSync(triesPath("bot-1"))).toBe(false);
  await tries.settled();
  expect(rows()).toHaveLength(1);
});

it("saves nothing for a search or compare whose wanted answer is no match", async () => {
  const { feed } = rig();
  for (const command of ['rg -n "console.log" src', "git diff --quiet", "test -f dist/old.js", 'findstr /s "TODO" *.ts']) {
    await feed(run(command, 0), edit("src/a.ts"), run(command, 1), edit("src/b.ts"), run(command, 1));
  }
  expect(rows()).toEqual([]);
});

it("tells apart long commands that differ only past their first 200 characters", async () => {
  const deep = `pnpm vitest run ${"src/deep/".repeat(30)}`;
  await rig().feed(run(`${deep}one.test.ts`, 1), edit("src/a.ts"), run(`${deep}two.test.ts`, 0));
  expect(rows()).toEqual([]);
});

it("keeps only a run's program and first plain words, scrubbed, and never message text, file text or secrets", async () => {
  const { feed } = rig();
  for (const command of [
    'orbit-msg --to Mina --plain "Edward said his salary review is on Friday and to keep it quiet"',
    'git commit -m "Fix ACME invoice export: customer Jane Roe saw wrong totals"',
    "cat > notes.txt <<EOF Jane Roe owes 400 EOF",
    'PGPASSWORD=Sup3rS3cretPw pnpm test -- -t "Jane Roe totals"',
    "npx vitest run --token Sup3rS3cretPw",
    "curl -u admin:Sup3rS3cretPw https://deploy:Sup3rS3cretPw@host/build",
    "mysql -pSup3rS3cretPw -e build",
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "cd C:\\work\\app; pnpm --filter web test"',
  ]) await feed(run(command, 1), edit("src/a.ts"), run(command, 0));
  expect(rows().map(row => [row.check, row.result, row.evidence])).toEqual([
    ["pnpm test -- -t", "HIT", "pnpm test -- -t -> exit 0"],
    ["npx vitest run", "HIT", "npx vitest run -> exit 0"],
    ["pnpm --filter web test", "HIT", "pnpm --filter web test -> exit 0"],
  ]);
  const saved = readFileSync(triesPath("bot-1"), "utf8");
  for (const secret of ["Sup3rS3cretPw", "Jane", "salary", "Edward", "ACME"]) expect(saved).not.toContain(secret);
});

it("reads no word past a quote, backtick, substitution or heredoc, and drops NAME=value words anywhere", async () => {
  const { feed } = rig();
  for (const command of [
    'orbit-msg --to Mina --plain "Edward said his salary review is on Friday; check with HR before the build"',
    'git commit -m "Fix ACME invoice export; run tests for customer Jane Roe before Friday"',
    "cat > tries.md <<'EOF'\n| Check | Result |\n| --- | --- |\n| build for Jane Roe | pass |\nEOF",
    "python - <<'PY'\nimport json; check = json.load(open('salary.json'))\nprint(check)\nPY",
    "echo `date` | tee out.log; make test `whoami`",
    "echo $(cat salary.txt); pnpm lint",
    'pnpm lint:web; orbit-msg --plain "lint done; test the salary page next"',
    "env DB_PW=hunter2 npm test",
    "cross-env NODE_ENV=test DB_PW=hunter2 vitest run DB_USER=jane",
  ]) await feed(run(command, 1), edit("src/a.ts"), run(command, 0));
  expect(rows().map(row => [row.check, row.result, row.evidence])).toEqual([
    ["pnpm lint:web", "HIT", "pnpm lint:web -> exit 0"],
    ["npm test", "HIT", "npm test -> exit 0"],
    ["vitest run", "HIT", "vitest run -> exit 0"],
  ]);
  const saved = readFileSync(triesPath("bot-1"), "utf8");
  for (const secret of ["hunter2", "jane", "Jane", "salary", "Edward", "ACME", "HR", "Check", "check =", "env"]) expect(saved).not.toContain(secret);
});
