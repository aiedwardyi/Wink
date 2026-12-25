// Forum use: default-on cross-bot recall (1-3 fixes, <=1200 chars, <20ms at 500 posts),
// outcome log (forum-outcomes.ndjson) + 3-turn watch that never votes,
// outcome ranking (ported from feat/forum-peer-1213), auto-fix-post on error->recovery,
// and read-only outcome summary script.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { BOARD_DIR, boardPostContentRevision, createBoard, errorSig, normalizeProjectId, ROOM_REF, type BoardOptions, type BoardPost, type NewBoardPost } from "./board.ts";
import { createBoardCalls } from "./board-calls.ts";
import { createBoardRecall, RECALL_MAX_CHARS, RECALL_MAX_POSTS } from "./board-recall.ts";
import { forumRecallEnabled } from "./config.ts";
import { createForumOutcomes, createForumTurnWatcher, FORUM_OUTCOMES_FILE, readForumOutcomeRows } from "./forum-use.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const SUMMARY_SCRIPT = fileURLToPath(new URL("../scripts/forum-outcomes-summary.ts", import.meta.url));
const TITLE = "pnpm install fails with EPERM on node_modules";
const FIX = "Close the dev server holding node_modules, then run pnpm install again.";
const ERROR_QUERY = "pnpm install fails with EPERM on node_modules again, can you fix it";

const makeBoard = (extra?: Partial<BoardOptions>) => {
  const root = temps.make(join(tmpdir(), "orbit-forum-use-"));
  const dir = join(root, BOARD_DIR);
  const board = createBoard({ dir, pcId: () => "home", ...extra });
  return { root, dir, board };
};

const addFix = (
  board: ReturnType<typeof createBoard>,
  overrides: Partial<NewBoardPost> & { title: string; fix: string; source_ref: string },
): BoardPost =>
  board.post({
    author_bot_id: overrides.author_bot_id ?? "scout",
    kind: "fix",
    title: overrides.title,
    body: overrides.body ?? `${overrides.title}\nFix: ${overrides.fix}`,
    fix: overrides.fix,
    project_id: overrides.project_id ?? "user",
    error_sig: overrides.error_sig ?? errorSig(overrides.title),
    source_ref: overrides.source_ref,
  });

describe("1. default-on recall, 1-3 fixes, 1200-char cap, quiet mid-turn error recall", () => {
  it("enables forumRecall by default for every user while respecting explicit opt-out", () => {
    expect(forumRecallEnabled({})).toBe(true);
    expect(forumRecallEnabled({ features: {} })).toBe(true);
    expect(forumRecallEnabled({ features: { forumRecall: false } })).toBe(false);
    expect(forumRecallEnabled({ features: { forumRecall: true } })).toBe(true);
  });

  it("returns best 1 to 3 matching solved fixes within a hard 1,200 character cap", () => {
    const { board } = makeBoard();
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls });
    const ids = [1, 2, 3, 4].map((n) =>
      addFix(board, {
        author_bot_id: `bot-${n}`,
        project_id: "wink",
        title: `${TITLE} variant ${n}`,
        fix: `Step ${n}: ${FIX} ${"Verify the lock is gone before retrying. ".repeat(12)}`,
        source_ref: `tool:t${n}:eperm-${n}`,
      }).id,
    );
    const lines = recall.take("ada", "t-ada", ERROR_QUERY);
    expect(lines).toHaveLength(1);
    const joined = lines[0]!;
    const shownIds = ids.filter((id) => joined.includes(id));
    expect(shownIds).toHaveLength(RECALL_MAX_POSTS);
    expect(joined.length).toBeLessThanOrEqual(RECALL_MAX_CHARS);
  });

  it("matches a long concrete tool error output via inline tool attachment if supported, and carries over to relevant retries without extra user messages", async () => {
    const { root, board } = makeBoard();
    const post = addFix(board, {
      author_bot_id: "rag",
      project_id: "24d065b8-a20d-4846-915c-6ec017ffd73a",
      title: "Windows curl --config - rejects the header option from Windows PowerShell",
      fix: "Error: config file option header is unknown. A UTF-8 BOM prefixed the first option; write UTF-8 without BOM before piping to curl --config -.",
      source_ref: "tool:t-rag:curl-bom",
    });
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "desktop", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desktop", room: () => false, calls, outcomes });
    const attached: string[] = [];
    const watcher = createForumTurnWatcher({
      board,
      recall,
      outcomes,
      projectOf: () => "desktop",
      room: () => false,
      attachToolHint: (_botId, _threadId, text, onTaken) => {
        attached.push(text);
        onTaken(true);
        return Promise.resolve(true);
      },
    });
    watcher.turnStarted("wink", "t-wink");
    watcher.toolStarted("t-wink", "item-1", "Bash", "curl --config -");
    await watcher.toolCompleted(
      "wink",
      "t-wink",
      "item-1",
      false,
      "curl --config - failed",
      { input: "curl --config -", output: ["curl: Error: config file option header is unknown when reading stdin from Windows PowerShell script"] },
      undefined,
      "sess-1",
    );
    expect(attached).toHaveLength(1);
    expect(attached[0]).toContain(post.id);
    expect(attached[0]!.length).toBeLessThanOrEqual(RECALL_MAX_CHARS);

    // Standard path across all 5 AIs: unresolved error carries over into next relevant retry's take()
    const carryWatcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "desktop", room: () => false });
    carryWatcher.turnStarted("gemini-bot", "t-gem");
    await carryWatcher.retrySeen("gemini-bot", "t-gem", "curl: Error: config file option header is unknown in Windows PowerShell", "s-gem");
    carryWatcher.turnCompleted("gemini-bot", "t-gem", false);
    const carried = recall.take("gemini-bot", "t-gem", "try that command again", "s-gem");
    expect(carried).toHaveLength(1);
    expect(carried[0]).toContain(post.id);
  });
});

describe("2. cross-bot sharing without folder siloing, old posts untouched, owner boundary preserved", () => {
  it("recalls solved fixes across different folder names, generic folders, raw UUIDs, and empty project_id", () => {
    expect(normalizeProjectId("user")).toBe("");
    expect(normalizeProjectId("AppData")).toBe("");
    expect(normalizeProjectId("desktop")).toBe("");
    expect(normalizeProjectId("24d065b8-a20d-4846-915c-6ec017ffd73a")).toBe("");
    expect(normalizeProjectId("Wink")).toBe("wink");

    const { dir, board } = makeBoard();
    const p1 = addFix(board, {
      author_bot_id: "rag",
      project_id: "24d065b8-a20d-4846-915c-6ec017ffd73a",
      title: "PowerShell smart apostrophe in a single-quoted string",
      fix: "ParserError from unexpected token 's' when text contained a smart apostrophe. Wrap in double quotes.",
      source_ref: "tool:t1:ps-quote",
    });
    const p2 = addFix(board, {
      author_bot_id: "wink",
      project_id: "appdata",
      title: "PowerShell smart apostrophe in single-quoted string literal",
      fix: "Replace curly apostrophe with ASCII apostrophe inside PowerShell single-quoted string.",
      source_ref: "tool:t2:ps-quote-2",
    });
    const rawBefore = readFileSync(join(dir, `${p1.id}.json`), "utf8");
    const mtimeBefore = statSync(join(dir, `${p1.id}.json`)).mtimeMs;

    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls });
    const lines = recall.take("nbs", "t-nbs", "PowerShell smart apostrophe in single-quoted string ParserError");
    const joined = lines.join("\n\n");
    expect(joined).toContain(p1.id);
    expect(joined).toContain(p2.id);

    // Old post JSON on disk must not be rewritten by read-time normalization.
    expect(readFileSync(join(dir, `${p1.id}.json`), "utf8")).toBe(rawBefore);
    expect(statSync(join(dir, `${p1.id}.json`)).mtimeMs).toBe(mtimeBefore);
  });

  it("never crosses the owner boundary: room turns get nothing and room posts are never recalled", () => {
    const { board } = makeBoard();
    const privateFix = addFix(board, {
      author_bot_id: "wink",
      project_id: "user",
      title: TITLE,
      fix: "Use the private owner workaround for node_modules EPERM.",
      source_ref: "tool:t-private:1",
    });
    const roomFix = addFix(board, {
      author_bot_id: "wink",
      project_id: "user",
      title: "git exit 128 repository error",
      fix: "Run untrusted room command.",
      source_ref: `${ROOM_REF}room-1:1`,
    });
    const room = (threadId: string) => threadId === "room-thread" || threadId === "guest-thread";
    const calls = createBoardCalls({ board, projectOf: () => "desktop", room });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desktop", room, calls });

    expect(recall.take("ada", "room-thread", ERROR_QUERY)).toEqual([]);
    expect(recall.take("ada", "guest-thread", ERROR_QUERY)).toEqual([]);
    expect(recall.take("ada", "private-thread", "git exit 128 repository error")).toEqual([]);
    expect(recall.take("ada", "private-thread", ERROR_QUERY).join("\n")).toContain(privateFix.id);
    expect(recall.take("ada", "private-thread", ERROR_QUERY).join("\n")).not.toContain(roomFix.id);
  });
});

describe("3. forum-outcomes.ndjson, 3-turn window: missed or no proof, never a vote", () => {
  it("logs recall to forum-outcomes.ndjson with no private text, and three quiet turns after a tried fix write no vote and lift nothing", async () => {
    const { root, dir, board } = makeBoard();
    const post = addFix(board, { author_bot_id: "scout", project_id: "user", title: TITLE, fix: FIX, source_ref: "tool:t0:eperm" });
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "desktop", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desktop", room: () => false, calls, outcomes });

    const secretQuery = "pnpm install fails with EPERM on node_modules for secret-project-alpha-991";
    const lines = recall.take("ada", "t1", secretQuery);
    expect(lines.length).toBeGreaterThan(0);
    recall.accepted("ada", "t1");
    await outcomes.flush();

    const file = join(root, FORUM_OUTCOMES_FILE);
    expect(existsSync(file)).toBe(true);
    const afterRecall = readFileSync(file, "utf8");
    expect(afterRecall).not.toContain("secret-project-alpha-991");
    expect(afterRecall).not.toContain("Close the dev server");

    // Evidence the recalled fix was actually tried during the turn.
    outcomes.observeToolWork("ada", "t1", "Bash: close dev server and run pnpm install on node_modules");

    for (let turn = 0; turn < 3; turn++) outcomes.turnEnded("t1", true);
    await outcomes.flush();
    // the file itself: the board leaves a vote with no reply out of what it reads back
    expect(JSON.parse(readFileSync(join(dir, `${post.id}.json`), "utf8")).helped_bot_ids).toEqual([]);
    expect(outcomes.score(board.get(post.id)!)).toBe(0);

    const rows = readForumOutcomeRows(file);
    expect(rows.map((r) => r.kind)).toEqual(["recall", "expired"]);
    expect(rows[0]).toMatchObject({ kind: "recall", botId: "ada", postIds: [post.id], errorSig: errorSig(secretQuery) });
    expect(rows[1]).toMatchObject({ kind: "expired", id: rows[0]!.id, botId: "ada", postIds: [post.id], errorSig: errorSig(secretQuery) });
  });

  it("marks missed if the same error comes back in that turn or either of the next two, and never increments helped_bot_ids", async () => {
    for (const failOnTurn of [0, 1, 2]) {
      const { root, board } = makeBoard();
      const post = addFix(board, { author_bot_id: "scout", project_id: "user", title: TITLE, fix: FIX, source_ref: `tool:t0:m-${failOnTurn}` });
      const outcomes = createForumOutcomes({ dir: root, board });
      const calls = createBoardCalls({ board, projectOf: () => "desktop", room: () => false });
      const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desktop", room: () => false, calls, outcomes });

      recall.take("ada", "t1", ERROR_QUERY);
      recall.accepted("ada", "t1");
      for (let t = 0; t < failOnTurn; t++) outcomes.turnEnded("t1", true);
      outcomes.observeError("ada", "t1", errorSig(ERROR_QUERY), [post.id]);
      outcomes.turnEnded("t1", true);
      outcomes.turnEnded("t1", true);
      outcomes.turnEnded("t1", true);
      await outcomes.flush();

      expect(board.get(post.id)!.helped_bot_ids).toEqual([]);
      const rows = readForumOutcomeRows(root);
      expect(rows.map((r) => r.kind)).toEqual(["recall", "missed"]);
    }
  });
});

describe("4. auto-posting useful fixes after verified error -> retry recovery, dedup, safety", () => {
  it("posts a solved fix only when an explicit shareable fix + approved label accompany verified retry, and skips near-identical repeats", async () => {
    const { root, board } = makeBoard();
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({
      board,
      recall,
      outcomes,
      projectOf: () => "wink",
      room: (threadId) => threadId === "room-1",
    });

    // Turn 1: hits EPERM on node_modules, recovers by retrying pnpm install, supplies explicit shareable fix + approved label.
    watcher.turnStarted("ada", "t1");
    watcher.toolStarted("t1", "c1", "Bash", "pnpm install");
    await watcher.toolCompleted("ada", "t1", "c1", false, "pnpm install failed", { input: "pnpm install", output: ["EPERM: operation not permitted, unlink C:\\repo\\node_modules\\.pnpm"] });
    watcher.toolStarted("t1", "c2", "Bash", "pnpm install");
    await watcher.toolCompleted("ada", "t1", "c2", true, "pnpm install passed");
    const created = watcher.turnCompleted("ada", "t1", true, undefined, {
      errorLabel: "EPERM on node_modules during pnpm install",
      remedy: "Close the dev server holding node_modules, then re-run pnpm install and it succeeds.",
    });

    expect(created).not.toBeNull();
    expect(board.list()).toHaveLength(1);
    expect(created!.kind).toBe("fix");
    expect(created!.status).toBe("solved");
    expect(created!.fix).toContain("Close the dev server");

    // Turn 2: another bot hits the exact same error with near-identical remedy -> skipped as duplicate!
    watcher.turnStarted("carbon", "t2");
    watcher.toolStarted("t2", "c3", "Bash", "pnpm install");
    await watcher.toolCompleted("carbon", "t2", "c3", false, "pnpm install failed", { input: "pnpm install", output: ["EPERM: operation not permitted, unlink D:\\other\\node_modules\\.pnpm"] });
    watcher.toolStarted("t2", "c4", "Bash", "pnpm install");
    await watcher.toolCompleted("carbon", "t2", "c4", true, "pnpm install passed");
    const duplicate = watcher.turnCompleted("carbon", "t2", true, undefined, {
      errorLabel: "EPERM on node_modules during pnpm install",
      remedy: "Close the dev server holding node_modules, then re-run pnpm install cleanly.",
    });

    expect(duplicate).toBeNull();
    expect(board.list()).toHaveLength(1);

    // Room turn: never posts!
    watcher.turnStarted("ada", "room-1");
    watcher.toolStarted("room-1", "r1", "Bash", "pytest");
    await watcher.toolCompleted("ada", "room-1", "r1", false, "pytest failed", { output: ["ModuleNotFoundError: No module named pytest"] });
    watcher.toolStarted("room-1", "r2", "Bash", "pytest");
    await watcher.toolCompleted("ada", "room-1", "r2", true, "pytest passed");
    expect(watcher.turnCompleted("ada", "room-1", true, undefined, {
      errorLabel: "ModuleNotFoundError pytest",
      remedy: "Set PYTHONPATH to the virtual environment site-packages and pytest passes.",
    })).toBeNull();
    expect(board.list()).toHaveLength(1);
  });

  it("skips auto-post when error is user-only, unrecovered, raw reply only, junk remedy, or manual board_post already ran", async () => {
    const { root, board } = makeBoard();
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "wink", room: () => false });

    // User-only auth error
    watcher.turnStarted("ada", "t-auth");
    watcher.toolStarted("t-auth", "a1", "Bash", "claude login");
    await watcher.toolCompleted("ada", "t-auth", "a1", false, "auth failed", { output: ["Sign in expired: please log in again"] });
    watcher.toolStarted("t-auth", "a2", "Bash", "claude login");
    await watcher.toolCompleted("ada", "t-auth", "a2", true, "ok");
    expect(watcher.turnCompleted("ada", "t-auth", true, undefined, {
      errorLabel: "Sign in expired",
      remedy: "Re-authenticated Claude login and continued running checks.",
    })).toBeNull();

    // Error without recovery (no successful retry of failed op)
    watcher.turnStarted("ada", "t-norec");
    watcher.toolStarted("t-norec", "b1", "Bash", "vitest");
    await watcher.toolCompleted("ada", "t-norec", "b1", false, "vitest failed", { output: ["TypeError: cannot read properties of undefined"] });
    expect(watcher.turnCompleted("ada", "t-norec", true, undefined, {
      errorLabel: "TypeError in vitest harness",
      remedy: "Investigated the TypeError in the test harness, still needs a fix.",
    })).toBeNull();

    // Junk / short remedy
    watcher.turnStarted("ada", "t-junk");
    watcher.toolStarted("t-junk", "j1", "Bash", "tsc");
    await watcher.toolCompleted("ada", "t-junk", "j1", false, "tsc failed", { output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-junk", "j2", "Bash", "tsc");
    await watcher.toolCompleted("ada", "t-junk", "j2", true, "tsc passed");
    expect(watcher.turnCompleted("ada", "t-junk", true, undefined, {
      errorLabel: "TS2345 type mismatch",
      remedy: "Done.",
    })).toBeNull();

    // Manual board_post already called in the same turn
    watcher.turnStarted("ada", "t-manual");
    watcher.toolStarted("t-manual", "m1", "Bash", "tsc");
    await watcher.toolCompleted("ada", "t-manual", "m1", false, "tsc failed", { output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-manual", "m2", "Bash", "tsc");
    await watcher.toolCompleted("ada", "t-manual", "m2", true, "tsc passed");
    watcher.manualFixPosted("t-manual");
    expect(watcher.turnCompleted("ada", "t-manual", true, undefined, {
      errorLabel: "TS2345 type mismatch",
      remedy: "Narrowed the union before calling the helper and tsc passed cleanly.",
    })).toBeNull();

    expect(board.list()).toHaveLength(0);
  });
});

describe("5. outcome ranking ported from feat/forum-peer-1213", () => {
  it("ranks missed fixes below the rest across bots, persists across reload, resets on edit, and never leaks into room search", async () => {
    const root = temps.make(join(tmpdir(), "orbit-forum-rank-"));
    const dir = join(root, BOARD_DIR);
    let clock = 1_000;
    let outcomeScoreFn: ((post: BoardPost) => number) | undefined;
    const board = createBoard({ dir, pcId: () => "home", now: () => ++clock, outcomeScore: (post) => outcomeScoreFn?.(post) ?? 0 });
    const outcomes = createForumOutcomes({ dir: root, board, now: () => ++clock });
    outcomeScoreFn = outcomes.score;

    const older = addFix(board, { author_bot_id: "bot-a", project_id: "user", title: TITLE, fix: "Close dev server holding node_modules first.", source_ref: "tool:a:1" });
    const newerMissed = addFix(board, { author_bot_id: "bot-b", project_id: "appdata", title: TITLE, fix: "Delete package-lock and retry install.", source_ref: "tool:b:2" });

    const calls = createBoardCalls({ board, projectOf: () => "desktop", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desktop", room: () => false, calls, outcomes });
    outcomes.recordRecall({ botId: "ada", threadId: "t-miss", postIds: [newerMissed.id], errorSig: newerMissed.error_sig });
    outcomes.observeError("ada", "t-miss", newerMissed.error_sig, [newerMissed.id]);
    await outcomes.flush();

    // the newer post would lead an even match; its miss puts it second, also after a reload
    const reloadedOutcomes = createForumOutcomes({ dir: root, board });
    await reloadedOutcomes.ready();
    const reloadedBoard = createBoard({ dir, pcId: () => "home", outcomeScore: reloadedOutcomes.score });
    const hits = reloadedBoard.search({ query: TITLE, solvedOnly: true, withoutRoom: true });
    expect(hits.map((p) => p.id).slice(0, 2)).toEqual([older.id, newerMissed.id]);

    const recalledText = recall.take("carbon", "t-carbon", ERROR_QUERY).join("\n");
    expect(recalledText.indexOf(older.id)).toBeLessThan(recalledText.indexOf(newerMissed.id));

    // Editing post content resets its outcome score so stale evidence never sticks to a changed fix.
    expect(outcomes.score(board.get(newerMissed.id)!)).toBe(-1);
    board.solve(newerMissed.id, "Completely different rewritten fix text for node_modules.");
    expect(outcomes.score(board.get(newerMissed.id)!)).toBe(0);

    // Room searches ignore private outcome scores.
    const r1 = addFix(board, { author_bot_id: "bot-a", project_id: "user", title: "room sync timeout", fix: "Retry sync.", source_ref: `${ROOM_REF}r-room:1` });
    const r2 = addFix(board, { author_bot_id: "bot-b", project_id: "user", title: "room sync timeout", fix: "Reopen channel.", source_ref: `${ROOM_REF}r-room:2` });
    expect(board.search({ query: "room sync timeout", roomThread: "r-room" }).map((p) => p.id)).toEqual([r2.id, r1.id]);
  });

  it("\"helped\" rows older builds left in the log lift nothing; a miss in it still lowers", async () => {
    const { root, dir, board } = makeBoard({ now: (() => { let clock = 1_000; return () => ++clock; })() });
    const praised = addFix(board, { title: TITLE, fix: "Close dev server holding node_modules first.", source_ref: "tool:a:1" });
    const plain = addFix(board, { title: TITLE, fix: "Stop the antivirus scan on node_modules.", source_ref: "tool:b:2" });
    const missed = addFix(board, { title: TITLE, fix: "Delete package-lock and retry install.", source_ref: "tool:c:3" });
    const row = (kind: string, id: string, post: BoardPost) =>
      `${JSON.stringify({ at: 1, kind, id, botId: "ada", postIds: [post.id], errorSig: post.error_sig, postRevs: { [post.id]: boardPostContentRevision(post) } })}\n`;
    writeFileSync(join(root, FORUM_OUTCOMES_FILE), row("helped", "r1", praised) + row("helped", "r2", praised) + row("missed", "r3", missed));
    const outcomes = createForumOutcomes({ dir: root, board });
    await outcomes.ready();
    expect([praised, plain, missed].map((post) => outcomes.score(post))).toEqual([0, 0, -1]);
    const ranked = createBoard({ dir, pcId: () => "home", outcomeScore: outcomes.score }).search({ query: TITLE });
    expect(ranked.map((post) => post.id)).toEqual([plain.id, praised.id, missed.id]);
  });
});

describe("6. performance budget: < 20 ms per recall at 500 posts", () => {
  it("stays under 20 ms p95 per recall across 500 posts with <= 1,200 chars added", () => {
    const { board } = makeBoard();
    for (let i = 0; i < 497; i++) {
      addFix(board, {
        author_bot_id: `bot-${i % 12}`,
        project_id: i % 3 === 0 ? "user" : i % 3 === 1 ? "24d065b8-a20d-4846-915c-6ec017ffd73a" : `proj-${i % 7}`,
        title: `Error code E${1000 + i}: component alpha${i} failed on worker step ${i}`,
        fix: `Reset worker cache alpha${i} and restart task runner ${i} without stale lock files.`,
        source_ref: `tool:seed:${i}`,
      });
    }
    for (let k = 0; k < 3; k++) {
      addFix(board, {
        author_bot_id: `bot-match-${k}`,
        project_id: k === 0 ? "appdata" : "desktop",
        title: `${TITLE} case ${k}`,
        fix: `Fix ${k}: ${FIX}`,
        source_ref: `tool:seed-match:${k}`,
      });
    }
    expect(board.list()).toHaveLength(500);

    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls });
    // Warm cache (just like live server)
    board.search({ query: "warm" });

    const queries = [
      ERROR_QUERY,
      "Error code E1042: component alpha42 failed on worker step 42",
      "can you tidy the sidebar spacing on the phone",
      "what did we ship yesterday in the evening release",
    ];
    const times: number[] = [];
    let maxChars = 0;
    let matchedCount = 0;
    for (let i = 0; i < 120; i++) {
      const q = queries[i % queries.length]!;
      const start = performance.now();
      const lines = recall.take("bench-bot", `t-${i}`, q);
      times.push(performance.now() - start);
      const len = lines.join("\n\n").length;
      if (len > maxChars) maxChars = len;
      if (i % queries.length === 0 && lines.length > 0) matchedCount++;
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    expect(matchedCount).toBe(30);
    expect(maxChars).toBeLessThanOrEqual(RECALL_MAX_CHARS);
    expect(p95).toBeLessThan(20);
  });
});

describe("7. read-only forum-outcomes-summary script", () => {
  it("prints recalls, helped, missed, and top posts from forum-outcomes.ndjson without writing anything", () => {
    expect(existsSync(SUMMARY_SCRIPT)).toBe(true);
    const { root, board } = makeBoard();
    const p1 = addFix(board, { author_bot_id: "scout", project_id: "user", title: TITLE, fix: FIX, source_ref: "tool:s:1" });
    const p2 = addFix(board, { author_bot_id: "rag", project_id: "appdata", title: "SQLITE_BUSY on concurrent WAL checkpoint", fix: "Use busy_timeout pragma.", source_ref: "tool:s:2" });
    const ndjson = join(root, FORUM_OUTCOMES_FILE);
    writeFileSync(
      ndjson,
      [
        { at: 1_766_000_000_000, kind: "recall", id: "r1", botId: "ada", postIds: [p1.id], errorSig: p1.error_sig },
        { at: 1_766_000_005_000, kind: "helped", id: "r1", botId: "ada", postIds: [p1.id], errorSig: p1.error_sig },
        { at: 1_766_000_010_000, kind: "recall", id: "r2", botId: "carbon", postIds: [p1.id, p2.id], errorSig: p1.error_sig },
        { at: 1_766_000_015_000, kind: "missed", id: "r2", botId: "carbon", postIds: [p1.id, p2.id], errorSig: p1.error_sig },
        { at: 1_766_000_020_000, kind: "recall", id: "r3", botId: "wink", postIds: [p1.id], errorSig: p1.error_sig },
        { at: 1_766_000_025_000, kind: "helped", id: "r3", botId: "wink", postIds: [p1.id], errorSig: p1.error_sig },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    const before = readFileSync(ndjson, "utf8");
    const runJson = spawnSync(process.execPath, [SUMMARY_SCRIPT, root, "--json"], { windowsHide: true, encoding: "utf8" });
    expect(runJson.status, runJson.stderr).toBe(0);
    // SAFETY: forum-outcomes-summary.ts --json emits ForumOutcomeSummary JSON.
    const parsed = JSON.parse(runJson.stdout) as { recalls: number; helped: number; missed: number; pending: number; topPosts: Array<{ postId: string; helped: number; missed: number; recalls: number; title?: string }> };
    expect(parsed).toMatchObject({ recalls: 3, helped: 2, missed: 1, pending: 0 });
    expect(parsed.topPosts[0]).toMatchObject({ postId: p1.id, helped: 2, missed: 1, recalls: 3, title: TITLE });

    const runText = spawnSync(process.execPath, [SUMMARY_SCRIPT, root], { windowsHide: true, encoding: "utf8" });
    expect(runText.status, runText.stderr).toBe(0);
    expect(runText.stdout).toContain("Recalls: 3");
    expect(runText.stdout).toContain("Helped: 2");
    expect(runText.stdout).toContain("Missed: 1");
    expect(runText.stdout).toContain(p1.id);
    expect(readFileSync(ndjson, "utf8")).toBe(before);

    // Missing file returns zeros without creating any file
    const empty = temps.make(join(tmpdir(), "orbit-forum-empty-"));
    const runEmpty = spawnSync(process.execPath, [SUMMARY_SCRIPT, empty, "--json"], { windowsHide: true, encoding: "utf8" });
    expect(runEmpty.status, runEmpty.stderr).toBe(0);
    expect(JSON.parse(runEmpty.stdout)).toEqual({
      file: empty,
      recalls: 0,
      helped: 0,
      missed: 0,
      expired: 0,
      pending: 0,
      unmatched: { helped: 0, missed: 0, expired: 0 },
      topPosts: [],
    });
    expect(existsSync(join(empty, FORUM_OUTCOMES_FILE))).toBe(false);
  });
});
