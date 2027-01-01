// Forum use: default-on cross-bot recall (1-3 fixes, <=1200 chars, <20ms at 500 posts),
// outcome log (forum-outcomes.ndjson) + 3-turn watch that never votes,
// outcome ranking (ported from feat/forum-peer-1213), auto-fix-post on error->recovery,
// and read-only outcome summary script.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BOARD_DIR, boardPostContentRevision, createBoard, errorSig, normalizeProjectId, ROOM_REF, type BoardOptions, type BoardPost, type NewBoardPost } from "./board.ts";
import { createBoardCalls } from "./board-calls.ts";
import { createBoardRecall, RECALL_MAX_CHARS, RECALL_MAX_POSTS } from "./board-recall.ts";
import { forumRecallEnabled } from "./config.ts";
import { createForumOutcomes, createForumTurnWatcher, FORUM_OUTCOMES_FILE, readForumOutcomeRows } from "./forum-use.ts";
import { createForumVotes } from "./forum-vote.ts";
import { dayOf } from "./note-use.ts";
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

describe("a fix used from a Forum search", () => {
  const setup = (history = "", trustedOrigin?: (id: string) => boolean, night = false) => {
    const { root, board } = makeBoard();
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "desk", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "desk", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "desk", room: () => false, forumHistory: () => history, trustedOrigin, night: night ? createForumVotes : undefined });
    const tip = addFix(board, { title: "Export loses columns", fix: "Use --keep-columns for the export.", source_ref: "tool:t2:1" });
    watcher.turnStarted("ada", "t1");
    const run = async (input: string, ok = true, output = ok ? "passed" : "Error: missing columns", tool = "Bash") => {
      watcher.toolStarted("t1", "item", tool, input);
      await watcher.toolCompleted("ada", "t1", "item", ok, input, { input, output: [output] });
    };
    const show = (...posts: BoardPost[]) => watcher.forumShown("ada", "t1", posts.length ? posts : [tip]);
    return { root, board, outcomes, watcher, tip, run, show };
  };

  it.each([
    ["export april.csv with columns", "Use --keep-columns for the export.", "node export april.csv --keep-columns", "--keep-columns"],
    ["cleanup scratch.txt", "Use apply_patch with *** Delete File: for one verified text file.", "*** Delete File: scratch.txt", "Delete File"],
    ["remove empty directory", "For an empty directory use [IO.Directory]::Delete($dir,$false).", "[IO.Directory]::Delete('tmp',$false)", "Delete"],
    ["cleanup scratch.txt", "Use Remove-Item -LiteralPath $file -ErrorAction Stop for each verified item.", "Remove-Item -LiteralPath scratch.txt -ErrorAction Stop", "Remove-Item"],
    ["render chart.png in grayscale", "Use rasterize(source, grayscale=True) for the chart.", "rasterize('chart.png', grayscale=True)", "rasterize"],
  ])("waits for the turn to confirm a first use for %s", async (query, fix, action, label) => {
    const { board, watcher, outcomes, tip, run } = setup();
    const post = board.post({ ...tip, body: fix, fix });
    watcher.forumShown("ada", "t1", [post], query);
    await run(action);
    expect(outcomes.proofs(post)).toEqual([]);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([expect.objectContaining({ first: true, step: expect.stringContaining(label) })]);
    expect(JSON.stringify(outcomes.proofs(post))).not.toContain("scratch.txt");
  });

  it.each(["known", "same shape", "another target", "two changes", "refusal returns", "failed", "no output success", "stopped", "same author", "only thanks"])("declines a first use for %s", async (reason) => {
    const { board, watcher, outcomes, tip, run } = setup(reason === "known" ? "I should use --keep-columns." : "");
    if (reason === "same shape") await run("node export march.csv --keep-columns");
    const post = reason === "same author" ? board.post({ ...tip, author_bot_id: "ada", source_ref: "tool:t1:9" }) : tip;
    await run("old export april.csv", false, "Access refused");
    watcher.forumShown("ada", "t1", [post], "export april.csv with columns");
    if (reason === "two changes") await run("npm install extra-plugin");
    if (reason !== "only thanks") await run(reason === "another target" ? "node export march.csv --keep-columns" : "node export april.csv --keep-columns", reason !== "failed", reason === "no output success" ? "Permission denied" : "ok");
    if (reason === "refusal returns") await run("old export april.csv", false, "Access refused");
    watcher.turnCompleted("ada", "t1", reason !== "stopped", "Thanks, it worked.");
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it.each([
    ["failed check", "15 records saved", "The check failed."],
    ["contradiction", "Validation did not pass.", "The export could not be completed."],
    ["empty result", "0 rows exported.", "The export did not work."],
    ["preview", "Preview only. No files written.", "This was only a preview."],
    ["identical tips", "15 records saved", "Export succeeded."],
  ])("declines an unverified first use after %s", async (why, out, reply) => {
    const { board, watcher, outcomes, tip, run } = setup("", undefined, true);
    const posts = [tip];
    if (why === "identical tips") posts.push(board.post({ ...tip, author_bot_id: "bee", source_ref: "tool:t3:2" }));
    watcher.forumShown("ada", "t1", posts, "export april.csv with columns");
    await run("node export april.csv --keep-columns", true, out);
    if (why === "failed check") await run("node --check april.csv", false);
    watcher.turnCompleted("ada", "t1", true, reply);
    await watcher.night("ada", dayOf(Date.now()))?.read('{"votes":[]}');
    await outcomes.flush();
    expect(posts.flatMap(post => outcomes.proofs(post))).toEqual([]);
  });

  it.each(["follow-up", "shared summary"])("keeps a checked first use with a %s", async (why) => {
    const { board, watcher, outcomes, tip, run } = setup("", undefined, true);
    const action = "node export april.csv --keep-columns";
    const match = board.post({ ...tip, body: "Run " + action + " for the report." });
    const posts = [match];
    if (why === "shared summary") posts.push(board.post({ ...tip, author_bot_id: "bee", source_ref: "tool:t3:2" }));
    watcher.forumShown("ada", "t1", posts, "export april.csv with columns");
    await run(action, true, "15 records saved");
    watcher.turnCompleted("ada", "t1", true, why === "follow-up" ? "Saved 15 records. If you want me to, I can send them." : "Export succeeded.");
    await outcomes.flush();
    expect(outcomes.proofs(match)).toHaveLength(1);
    expect(posts.flatMap(post => outcomes.proofs(post))).toHaveLength(1);
  });

  it("credits the opened tip for an alternative to a refused command", async () => {
    const { board, watcher, outcomes, tip, run } = setup();
    const other = board.post({ ...tip, author_bot_id: "bee", source_ref: "tool:t3:2" });
    await run("old export april.csv", false, "Access refused");
    watcher.forumShown("ada", "t1", [tip], "export april.csv with columns");
    watcher.forumShown("ada", "t1", [other], "#2");
    await run("node export april.csv --keep-columns");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(other)).toHaveLength(1);
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it.each(["git diff fields.csv", "npm install river"])("does not reclassify a rejected remedy on retry after %s", async (action) => {
    const { board, watcher, outcomes, tip, run } = setup();
    const fix = "Run " + action + " before the check.";
    const first = board.post({ ...tip, fix, body: fix });
    const other = board.post({ ...first, source_ref: "tool:t3:7", author_bot_id: "bee" });
    await run("npm test", false);
    watcher.forumShown("ada", "t1", action.startsWith("git") ? [first] : [first, other], "fix export tests");
    await run(action);
    await run("npm test");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(first)).toEqual([]);
    expect(outcomes.proofs(other)).toEqual([]);
  });

  it.each(["work", "unknown"])("uses the same recall trust for first use of a tip from %s", async (pc_id) => {
    const { watcher, outcomes, tip, run } = setup("", (id) => id === "work");
    watcher.forumShown("ada", "t1", [{ ...tip, pc_id }], "export april.csv with columns");
    await run("node export april.csv --keep-columns");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toHaveLength(pc_id === "work" ? 1 : 0);
  });

  it("can still use the original body after the fix field receives a reply", async () => {
    const { board, watcher, outcomes, tip, run } = setup();
    const first = board.post({ ...tip, body: "Use apply_patch with *** Delete File: for the verified text file.", fix: "Use a different command." });
    watcher.forumShown("ada", "t1", [first], "cleanup scratch.txt");
    await run("*** Delete File: scratch.txt");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(first)).toHaveLength(1);
  });

  it("prefers the tip with the matching follow-up option over a partial duplicate", async () => {
    const { board, watcher, outcomes, tip, run } = setup();
    const first = "Use *** Delete File: for a verified record.";
    const full = first + " Remove the empty folder with Remove-Item -LiteralPath.";
    const post = board.post({ ...tip, fix: first, body: first });
    const other = board.post({ ...tip, author_bot_id: "bee", source_ref: "tool:t3:8", fix: full, body: full });
    watcher.forumShown("ada", "t1", [post, other], "Remove-Item -LiteralPath cleanup");
    await run("*** Delete File: cache/archive.txt");
    await run("Remove-Item -LiteralPath cache");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([]);
    expect(outcomes.proofs(other)).toHaveLength(1);
  });

  it("does not infer a file deletion from a partial diff alone", async () => {
    const { board, watcher, outcomes, tip } = setup();
    const fix = "In apply_patch use *** Delete File: for a verified file.";
    const post = board.post({ ...tip, fix, body: fix });
    watcher.forumShown("ada", "t1", [post], "cleanup archive.txt");
    watcher.toolStarted("t1", "one", "edit");
    await watcher.toolCompleted("ada", "t1", "one", true, "", { input: "archive.txt", diff: ["-line 1", "-line 2"], more: 7 });
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it.each([
    ["delete src/note.txt", "Use *** Delete File: for each verified file.", "*** Delete File: docs/note.txt"],
    ["remove empty directory staging", "Use [IO.Directory]::Delete($dir,$false).", "[IO.Directory]::Delete('archive',$false)"],
    ["delete note.txt", "Use Remove-Item -LiteralPath $file -ErrorAction Stop.", "Write-Output 'Remove-Item -LiteralPath note.txt -ErrorAction Stop'"],
    ["delete note.txt", "Use Remove-Item -LiteralPath $file -ErrorAction Stop.", "npm install tool; Remove-Item -LiteralPath note.txt -ErrorAction Stop"],
    ["delete note.txt", "Never use Remove-Item -LiteralPath $file -ErrorAction Stop.", "Remove-Item -LiteralPath note.txt -ErrorAction Stop"],
    ["delete note.txt", "Use Remove-Item -LiteralPath $file -ErrorAction Stop.", "Remove-Item -LiteralPath note.txt -ErrorAction Stop", "rm note.txt"],
    ["render chart.png", "Do not use rasterize(source, grayscale=True).", "rasterize('chart.png', grayscale=True)"],
    ["render chart.png", "Use rasterize(source, grayscale=True).", "rasterize('chart.png', grayscale=True)", "", "Try rasterize('raw.png', grayscale = True)"],
    ["export april.csv", "Run node export april.csv --keep-columns --verbose.", "node export april.csv --keep-columns --verbose", "", "node export march.csv --keep-columns --verbose"],
    ["export april.csv", "Run node export --keep-columns april.csv.", "node export --keep-columns april.csv", "", "node export --keep-columns march.csv"],
    ["remove empty directory 'staging'", "Use [IO.Directory]::Delete($dir,$false).", "[IO.Directory]::Delete('archive',$false)"],
    ["remove empty staging folder", "Use [IO.Directory]::Delete($dir,$false).", "[IO.Directory]::Delete('archive',$false)"],
    ["remove empty directory cache", "Use [IO.Directory]::Delete($dir,$false).", "Get-Date # [IO.Directory]::Delete('cache',$false)"],
  ])("rejects incomplete evidence on %s with %s and %s", async (query, fix, action, extra = "", history = "") => {
    const { board, watcher, outcomes, tip, run } = setup(history);
    const post = board.post({ ...tip, fix, body: fix });
    watcher.forumShown("ada", "t1", [post], query);
    await run(action!);
    if (extra) await run(extra);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it.each([
    ["delete C:/cache/note.txt", "D:/cache/note.txt", "", ""],
    ["delete cache/LICENSE", "docs/LICENSE", "", ""],
    ["delete cache/note.txt", "oldcache/note.txt", "", ""],
    ["delete note.txt", "docs/note.txt", "rm cache/note.txt", ""],
    ["delete cache/note.txt", "cache/note.txt", "", " -WhatIf"],
    ["delete cache/note.txt", "docs/note.txt", "", " # cache/note.txt"],
  ])("binds %s to an executed command for %s", async (query, path, refused, suffix) => {
    const { board, watcher, outcomes, tip, run } = setup();
    const fix = "Use Remove-Item -LiteralPath $file -ErrorAction Stop.";
    if (refused) await run(refused, false, "Access refused");
    const post = board.post({ ...tip, fix, body: fix });
    watcher.forumShown("ada", "t1", [post], query);
    await run("Remove-Item -LiteralPath " + path + " -ErrorAction Stop" + suffix);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it.each(["wrong path", "before", "still there", "hidden reversal", "verified"])("checks a silent removal against the later result for that path (%s)", async (why) => {
    const { board, watcher, outcomes, tip, run } = setup();
    const fix = "Use Remove-Item -LiteralPath $file -ErrorAction Stop.";
    const post = board.post({ ...tip, fix, body: fix });
    watcher.forumShown("ada", "t1", [post], "delete cache/note.txt");
    if (why === "before") await run("Test-Path cache/note.txt", true, "False");
    await run("Remove-Item -LiteralPath cache/note.txt -ErrorAction Stop", true, why === "still there" ? "ok" : "");
    if (why !== "before") await run(why === "wrong path" ? "Test-Path docs/note.txt" : "Test-Path cache/note.txt", true, why === "still there" ? "True" : "False");
    if (why === "hidden reversal") {
      watcher.toolStarted("t1", "hidden", "Bash");
      await watcher.toolCompleted("ada", "t1", "hidden", true, "", { input: "git restore cache/note.txt", outputHidden: true });
    }
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toHaveLength(why === "verified" ? 1 : 0);
  });

  it.each([
    ["Process exited with code 1", 0],
    ["0 of 1 files exported.", 0],
    ["Permission granted. 12 rows exported.", 1],
  ] as const)("checks successful exits against %s", async (output, votes) => {
    const { watcher, outcomes, tip, run } = setup();
    watcher.forumShown("ada", "t1", [tip], "export april.csv with columns");
    await run("node export april.csv --keep-columns", true, output);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toHaveLength(votes);
  });

  it.each([
    ["export profile sales in csv format", "node export profile finance --keep-columns"],
    ["export with columns", "node export finance --keep-columns"],
    ["export april.csv", "node delete april.csv --keep-columns"],
    ["export april.csv", "node export april.csv.bak --keep-columns"],
    ["export report.json to april.csv", "node export report.json to march.csv --keep-columns"],
  ])("requires the same operation and targets for %s in %s", async (query, action) => {
    const { watcher, outcomes, tip, run } = setup();
    if (query === "export with columns") await run("old export sales", false, "Access refused");
    watcher.forumShown("ada", "t1", [tip], query);
    await run(action);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it.each(["True", "False", "recreated"])("checks the directory after removal (%s)", async (result) => {
    const { board, watcher, outcomes, tip, run } = setup();
    const fix = "Use [IO.Directory]::Delete($dir,$false).";
    const post = board.post({ ...tip, fix, body: fix });
    watcher.forumShown("ada", "t1", [post], "remove empty directory cache");
    await run("[IO.Directory]::Delete('cache',$false)", true, result === "False" ? "" : "ok");
    if (result === "recreated") await run("New-Item -ItemType Directory -Path cache");
    else await run("Test-Path -LiteralPath cache", true, result);
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(post)).toHaveLength(result === "False" ? 1 : 0);
  });

  it.each([true, false])("keeps the first proof through an unrelated search (used second tip %s)", async (used) => {
    const { board, watcher, outcomes, tip, run } = setup();
    watcher.forumShown("ada", "t1", [tip], "export april.csv with columns");
    await run("node export april.csv --keep-columns");
    await run("Get-Content README.md");
    const other = board.post({ ...tip, source_ref: "tool:t3:8", fix: "Use convert --mono." });
    watcher.forumShown("ada", "t1", [other], "render photo.png");
    if (used) await run("convert photo.png --mono");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toHaveLength(1);
    expect(outcomes.proofs(other)).toHaveLength(used ? 1 : 0);
  });

  it("does not treat a second command after git status as read only", async () => {
    const { watcher, outcomes, tip, run } = setup();
    watcher.forumShown("ada", "t1", [tip], "export april.csv with columns");
    await run("git status; npm install extra-plugin");
    await run("node export april.csv --keep-columns");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it("remembers a step named in the question before a numbered open", async () => {
    const { watcher, outcomes, tip, run } = setup();
    watcher.forumShown("ada", "t1", [], "export april.csv with --keep-columns");
    watcher.forumShown("ada", "t1", [tip], "#1");
    await run("node export april.csv --keep-columns");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it("keeps one proof per reader and failed check across reloads without sharing chat text", async () => {
    const { root, board, outcomes, tip, run, show } = setup();
    const check = "node export private-ledger.csv";
    for (let i = 0; i < 2; i++) {
      await run(check, false, "Error: missing columns in private-ledger.csv");
      show();
      await run(check + " --keep-columns");
      expect(outcomes.proofs(tip)).toHaveLength(1);
    }
    await outcomes.flush();
    const log = readFileSync(join(root, FORUM_OUTCOMES_FILE), "utf8");
    expect(log).not.toContain("private-ledger");
    const reloaded = createForumOutcomes({ dir: root, board });
    await reloaded.ready();
    expect(reloaded.proofs(tip)).toEqual([{ botId: "ada", at: expect.any(Number), failed: "node export", step: "--keep-columns", passed: "node export" }]);
    expect(reloaded.proofs({ ...tip, fix: "Different fix." })).toEqual([]);
  });

  it("counts a reader only once on the same post across different problems and reloads", async () => {
    const { root, board, outcomes, tip } = setup();
    const proof = { failed: "check", step: "--keep-columns", passed: "check" };
    await outcomes.recordUse("ada", tip, "april", proof, true);
    await outcomes.recordUse("ada", tip, "may", proof, true);
    await outcomes.flush();
    const reloaded = createForumOutcomes({ dir: root, board });
    await reloaded.ready();
    expect(reloaded.proofs(tip).map(({ botId }) => botId)).toEqual(["ada"]);
  });

  it("counts one isolated command before the same check passes", async () => {
    const { board, outcomes, run, show } = setup();
    const tip = addFix(board, { title: "Schema drift", fix: "Run pnpm generate-schema before checking.", source_ref: "tool:t2:2" });
    await run("pnpm typecheck", false);
    show(tip);
    await run("pnpm generate-schema");
    await run("pnpm typecheck");
    expect(outcomes.proofs(tip)[0]?.step).toBe("pnpm generate-schema");
  });

  const restartCase = () => {
    const { root, dir, board } = makeBoard();
    const tip = addFix(board, { title: "List", fix: "Remove the byte order mark.", source_ref: "tool:t2:3" });
    const pending = join(root, "forum-votes-pending.json");
    const date = dayOf(Date.now());
    const answer = JSON.stringify({ votes: [[1, 7, 1, 2]] });
    let present = true;
    const boot = async () => {
      const board = createBoard({ dir, pcId: () => "home" });
      const outcomes = createForumOutcomes({ dir: root, board });
      await outcomes.ready();
      const projectOf = () => "desk";
      const room = () => false;
      const calls = createBoardCalls({ board, projectOf, room });
      const recall = createBoardRecall({ on: () => true, board, projectOf, room, calls, outcomes });
      const watcher = createForumTurnWatcher({
        board, outcomes, recall, projectOf, room, forumHistory: () => "private history",
        night: (deps, enabled) => createForumVotes(deps, enabled, { dir: root, hasChat: () => present }),
      });
      const run = async (input: string, ok = true) => {
        watcher.toolStarted("t1", "one", "Bash", input);
        await watcher.toolCompleted("ada", "t1", "one", ok, input, { input, output: [ok ? "done" : "bad prefix"] });
      };
      const work = async (complete = true, other?: BoardPost) => {
        watcher.turnStarted("ada", "t1");
        await run("read list", false);
        watcher.forumShown("ada", "t1", other ? [tip, other] : [tip], "missing first name", other ? [7, 9] : [7]);
        await run("save as plain utf8");
        await run("read list");
        if (complete) watcher.turnCompleted("ada", "t1", true, "It worked. sk-test-abcdefghijklmnopqrstuvwxyz");
        await outcomes.flush();
      };
      return { board, outcomes, watcher, work, night: () => watcher.night("ada", date) };
    };
    return { boot, root, pending, tip, answer, deleteChat: () => { present = false; } };
  };

  it.each(["after turn", "before night reply", "after night reply"])("restores exactly one checked use on restart %s", async (when) => {
    const { boot, root, tip, answer, pending } = restartCase();
    const first = await boot();
    await first.work();
    const saved = readFileSync(pending, "utf8");
    expect(saved).toContain("save as plain utf8");
    expect(saved).not.toMatch(/private history|sk-test|abcdefghijklmnopqrstuvwxyz/);
    if (when === "before night reply") expect(first.night()?.prompt).toContain("missing first name");
    if (when === "after night reply") await first.night()?.read(answer);
    const second = await boot();
    const night = second.night();
    if (when === "after night reply") expect(night).toBeUndefined();
    else expect(night?.prompt).toContain('"no":7');
    await night?.read(answer);
    await night?.read(answer);
    await second.outcomes.flush();
    const last = await boot();
    expect(last.outcomes.proofs(tip)).toHaveLength(1);
    expect(last.night()).toBeUndefined();
    expect(existsSync(pending)).toBe(false);
    expect(readFileSync(join(root, FORUM_OUTCOMES_FILE), "utf8").match(/"kind":"helped"/g)).toHaveLength(1);
  });

  it.each(["unchanged chat", "review"])("keeps a pending case through a failed outcome write and a restart with %s", async (next) => {
    const { boot, root, tip, answer, pending } = restartCase();
    const first = await boot();
    await first.work();
    const log = join(root, FORUM_OUTCOMES_FILE);
    mkdirSync(log);
    await first.night()?.read(answer);
    first.watcher.reviewed("ada", dayOf(Date.now()));
    expect(existsSync(pending)).toBe(true);
    expect(first.outcomes.proofs(tip)).toEqual([]);
    rmdirSync(log);
    const second = await boot();
    if (next === "review") await second.night()?.read(answer);
    await second.watcher.reviewed("ada", dayOf(Date.now()));
    expect((await boot()).outcomes.proofs(tip)).toHaveLength(1);
    expect(existsSync(pending)).toBe(false);
  });

  it("does not reopen a case if a restart lands between writing the vote and clearing the case", async () => {
    const { boot, root, tip, answer, pending } = restartCase();
    const first = await boot();
    const other = addFix(first.board, { title: "List", fix: "Use a different separator.", source_ref: "tool:t3:1" });
    await first.work(true, other);
    const snapshot = readFileSync(pending);
    await first.night()?.read(answer);
    expect(first.outcomes.proofs(tip)).toHaveLength(1);
    writeFileSync(pending, snapshot);
    const second = await boot();
    const review = second.night();
    await review?.read(JSON.stringify({ votes: [[1, 9, 1, 2]] }));
    expect(second.outcomes.proofs(other)).toEqual([]);
    expect(readFileSync(join(root, FORUM_OUTCOMES_FILE), "utf8").match(/"kind":"helped"/g)).toHaveLength(1);
    expect(review).toBeUndefined();
    expect(existsSync(pending)).toBe(false);
  });

  it("a restart in the middle of the turn cannot turn a partial result into a vote", async () => {
    const { boot, pending } = restartCase();
    await (await boot()).work(false);
    const next = await boot();
    next.watcher.turnCompleted("ada", "t1", true);
    expect(next.night()).toBeUndefined();
    expect(existsSync(pending)).toBe(false);
  });

  it("keeps a completed vote when the last newline was lost before restart", async () => {
    const { boot, root, answer, tip } = restartCase();
    const first = await boot();
    await first.work();
    await first.night()?.read(answer);
    const log = join(root, FORUM_OUTCOMES_FILE);
    writeFileSync(log, readFileSync(log, "utf8").trimEnd());
    const second = await boot();
    await second.outcomes.recordUse("bob", tip, "check", { failed: "check", step: "", passed: "check" }, true);
    await second.outcomes.flush();
    const last = await boot();
    expect(last.outcomes.proofs(tip).map((p) => p.botId).sort()).toEqual(["ada", "bob"]);
    expect(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toHaveLength(4);
  });

  it.each(["deleted chat", "deleted post", "edited post", "switched off", "chat removed during review", "off during review", "no vote"])("drops a pending vote across restarts: %s", async (why) => {
    const { boot, deleteChat, pending, tip, answer } = restartCase();
    const first = await boot();
    await first.work();
    expect(existsSync(pending)).toBe(true);
    if (why === "deleted chat") deleteChat();
    if (why === "deleted post") first.board.remove(tip.id);
    if (why === "edited post") first.board.solve(tip.id, "Another solution.");
    if (why === "switched off") first.watcher.clearPending();
    const second = await boot();
    const night = second.night();
    if (why === "chat removed during review") deleteChat();
    if (why === "off during review") second.watcher.clearPending();
    if (why.endsWith("during review") || why === "no vote") expect(night).toBeDefined();
    else expect(night).toBeUndefined();
    await night?.read(why === "no vote" ? '{"votes":[]}' : answer);
    await second.outcomes.flush();
    const last = await boot();
    expect(last.night()).toBeUndefined();
    expect(last.outcomes.proofs(tip)).toEqual([]);
    expect(existsSync(pending)).toBe(false);
  });

  it("keeps the standard search excerpt and numbers later results separately", async () => {
    const { board, watcher, run, tip } = setup("", undefined, true);
    const long = "First line. " + "More text. ".repeat(35) + "Unseen tail.";
    const other = addFix(board, { title: "Long", fix: long, source_ref: "tool:t2:4" });
    await run("inspect", false);
    watcher.forumShown("ada", "t1", [other], "settings");
    watcher.forumShown("ada", "t1", [tip], "columns");
    await run("preserve extra fields");
    await run("inspect");
    watcher.turnCompleted("ada", "t1", true);
    const night = watcher.night("ada", dayOf(Date.now()));
    expect(night?.prompt).toContain('"no":2');
    expect(night?.prompt).toContain("First line.");
    expect(night?.prompt).not.toContain("Unseen tail.");
  });

  it("leaves a command outside the standard search excerpt uncredited", async () => {
    const { board, watcher, run, outcomes } = setup("", undefined, true);
    const tip = addFix(board, { title: "Export", fix: "More text. ".repeat(35) + "Use --keep-columns for the export.", source_ref: "tool:t2:4" });
    watcher.forumShown("ada", "t1", [tip], "export april.csv");
    await run("node export april.csv --keep-columns");
    watcher.turnCompleted("ada", "t1", true);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it("lets the night reader credit a change described in the reply after a real check", async () => {
    const { board, outcomes, watcher, run, show, root } = setup("", undefined, true);
    const post = addFix(board, { title: "List", fix: "Remove the byte order mark.", source_ref: "tool:t2:3" });
    await run("명단 검사", false, "Unexpected prefix");
    show(post);
    await run("명단 검사", true, "38 names");
    watcher.turnCompleted("ada", "t1", true, "private.csv에서 BOM만 빼니 이름을 다 읽었어요.");
    expect(outcomes.proofs(post)).toEqual([]);
    const night = watcher.night("ada", dayOf(Date.now()));
    expect(night?.prompt).toContain("BOM");
    night?.read(JSON.stringify({ votes: [[1, 1, 0, 1]] }));
    await outcomes.flush();
    expect(outcomes.proofs(post)).toMatchObject([{ botId: "ada", step: "" }]);
    expect(readFileSync(join(root, FORUM_OUTCOMES_FILE), "utf8")).not.toContain("private.csv");
  });

  it.each(["earlier pass", "failed again", "only thanks", "stopped", "own", "untrusted", "pending", "off"])("leaves out an uncertain sequence at night: %s", async (why) => {
    const { watcher, tip, run, show } = setup("", () => false, why !== "off");
    if (why === "earlier pass") await run("prepare");
    await run("inspect", why === "earlier pass");
    show(why === "own" ? { ...tip, author_bot_id: "ada" } : why === "untrusted" ? { ...tip, pc_id: "unknown" } : tip);
    if (why !== "only thanks") await run("inspect", why !== "failed again");
    if (why === "pending") watcher.toolStarted("t1", "another", "Bash", "change again");
    watcher.turnCompleted("ada", "t1", why !== "stopped", why === "earlier pass" ? "" : "Thanks, it worked.");
    expect(watcher.night("ada", dayOf(Date.now()))).toBeUndefined();
  });

  it.each(["inspection", "teaser", "recheck", "reply"])("retains the evidence around a %s", async (why) => {
    const { watcher, run, show } = setup("", undefined, true);
    if (why !== "reply") await run("inspect", false);
    if (why === "inspection" || why === "reply") await run("read settings");
    if (why === "teaser") watcher.forumShown("ada", "t1", [], "columns");
    show();
    if (why === "recheck") await run("inspect", false);
    await run("preserve extra fields");
    await run("inspect");
    watcher.turnCompleted("ada", "t1", true, why === "reply" ? "이제 잘 됩니다." : "");
    expect(watcher.night("ada", dayOf(Date.now()))?.prompt).toContain("preserve extra fields");
  });

  it.each(["hidden", "other bot", "known", "cleared", "check alone"])("rejects unsupported evidence at night: %s", async (why) => {
    const { watcher, outcomes, tip, run, show } = setup(why === "known" ? "Already tried it. Use --keep-columns for the export." : "", undefined, true);
    if (why !== "check alone") {
      watcher.toolStarted("t1", "one", "Bash", "test");
      await watcher.toolCompleted(why === "other bot" ? "bee" : "ada", "t1", "one", false, "test", { input: "test", output: ["private failure"], outputHidden: why === "hidden" });
    }
    show();
    await run("inspect");
    watcher.turnCompleted("ada", "t1", true, "The check passed.");
    const night = watcher.night("ada", dayOf(Date.now()));
    if (why === "hidden" || why === "other bot") expect(night?.prompt ?? "").not.toContain("private failure");
    if (why === "cleared") watcher.clearPending();
    night?.read(JSON.stringify({ votes: [[1, 1, 1, 1]] }));
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it.each(["bad JSON", "{}", "[1,4,1,2]", "[2,3,1,2]", "[1,3,0,2]", "[1,3,2,1]", "[1,3,1,3]", "[1,3,1,2],[1,3,2,2]"])("requires one grounded vote for the numbered post: %s", async (answer) => {
    const { watcher, tip, outcomes, run } = setup("", undefined, true);
    await run("inspect", false);
    watcher.forumShown("ada", "t1", [tip], "lost columns", [3]);
    await run("keep every field");
    await run("inspect");
    watcher.turnCompleted("ada", "t1", true);
    const today = dayOf(Date.now());
    expect(watcher.night("bob", today)).toBeUndefined();
    const night = watcher.night("ada", today);
    expect(night?.prompt).toContain('"no":3');
    expect(watcher.night("ada", today)).toBeUndefined();
    night?.read(`{"votes":[${answer}]}`);
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it("keeps the first display and prior evidence when reopening after the change", async () => {
    const { watcher, tip, outcomes, run } = setup("", undefined, true);
    await run("read guide", true, "One header is required.");
    await run("read guide", true, "One header is required.");
    await run("export", false);
    watcher.forumShown("ada", "t1", [tip], "missing fields", [8]);
    await run("preserve all fields");
    watcher.forumShown("ada", "t1", [tip], "#8", [8]);
    await run("export");
    watcher.turnCompleted("ada", "t1", true);
    const night = watcher.night("ada", dayOf(Date.now()));
    expect(night?.prompt.match(/One header is required/g)).toHaveLength(1);
    night?.read(JSON.stringify({ votes: [[1, 8, 1, 2]] }));
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toHaveLength(1);
  });

  it.each([1, 2])("only accepts the tip whose recheck passed (selected %i)", async (no) => {
    const { board, watcher, run, tip, outcomes } = setup("", undefined, true);
    const other = board.post({ ...tip, fix: "Set the delimiter.", author_bot_id: "bob", source_ref: "tool:t3:1" });
    await run("export", false);
    watcher.forumShown("ada", "t1", [tip], "missing fields", [1]);
    await run("keep columns");
    await run("export", false);
    watcher.forumShown("ada", "t1", [other], "separator", [2]);
    await run("set delimiter");
    await run("export");
    watcher.turnCompleted("ada", "t1", true);
    watcher.night("ada", dayOf(Date.now()))?.read(JSON.stringify({ votes: [[1, no, no === 1 ? 1 : 3, 4]] }));
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
    expect(outcomes.proofs(other)).toHaveLength(no === 2 ? 1 : 0);
  });

  it("never restarts an incomplete review on the next search", async () => {
    const { watcher, run, show } = setup("", undefined, true);
    await run("export", false);
    show();
    await run("change delimiter");
    watcher.toolStarted("t1", "one", "Bash", "read export");
    watcher.toolStarted("t1", "two", "Bash", "read schema");
    await watcher.toolCompleted("ada", "t1", "one", true, "read export");
    await watcher.toolCompleted("ada", "t1", "two", true, "read schema");
    show();
    await run("keep columns");
    await run("export");
    watcher.turnCompleted("ada", "t1", true, "The check passed.");
    expect(watcher.night("ada", dayOf(Date.now()))).toBeUndefined();
  });

  it.each(["same advice", "same number", "later query", "late tip", "distinct", "later failure"])("keeps both searches around an inspection: %s", async (why) => {
    const { board, watcher, run, tip, outcomes } = setup("", undefined, true);
    const fix = why === "same advice" ? tip.fix : "Set the field count to automatic.";
    const other = board.post({ ...tip, fix, body: "Another export. " + fix, author_bot_id: "bob", source_ref: "tool:t3:1" });
    if (why !== "later failure") await run("export", false);
    watcher.forumShown("ada", "t1", [tip], "missing fields", [why === "same number" ? 2 : 1]);
    await run("inspect settings", why !== "later failure");
    watcher.forumShown("ada", "t1", [other], why === "later query" ? fix : "export options", [2]);
    await run("switch to automatic");
    await run("export");
    watcher.turnCompleted("ada", "t1", true);
    watcher.night("ada", dayOf(Date.now()))?.read(JSON.stringify({ votes: [[1, 2, why === "late tip" ? 1 : 2, 3]] }));
    await outcomes.flush();
    expect(outcomes.proofs(tip)).toEqual([]);
    if (why === "later failure") expect(outcomes.proofs(other)).toMatchObject([{ failed: "check", passed: "check" }]);
    else expect(outcomes.proofs(other)).toHaveLength(why === "distinct" ? 1 : 0);
  });

  it.each([
    ["Get-Item -LiteralPath .git", "", "Get-Item -LiteralPath .git -Force", "Use -Force to show hidden folders.", "-Force"],
    ["Get-Item -LiteralPath .git", "", "Get-Item -LiteralPath .git -Force", "Get-Item -LiteralPath $p -Force showed the hidden directory.", "-Force"],
    ["node export", "", "node export --include-headers", "Use --include-headers.", "--include-headers"],
    ["npm run test", "set TEST_MODE=offline", "npm run test", "Set TEST_MODE=offline before testing.", "TEST_MODE=offline"],
    ["pnpm build", "edit tsconfig.json", "pnpm build", "Edit tsconfig.json to enable strict mode.", "tsconfig.json"],
  ])("identifies the public step behind %s", async (before, change, after, fix, step) => {
    const { board, outcomes, tip, run, show } = setup();
    const post = board.post({ ...tip, fix, body: fix });
    await run(before, false);
    show(post);
    if (change) await run(change);
    await run(after);
    expect(outcomes.proofs(post)).toEqual([expect.objectContaining({ step, failed: before.split(" ")[0] === "Get-Item" ? "Get-Item" : expect.any(String) })]);
  });

  it.each([
    ["node export --bad", "--keep-columns", "Use --keep-columns."],
    ["node export --mode local", "--mode remote --keep-columns", "Use --mode remote --keep-columns."],
    ["node export --mode local", "--mode remote --skip-checks", "Use --mode remote --skip-checks."],
    ["node export", "--keep-columns", "Use --keep-columns=false."],
    ["node export", "--keep-columns", "The option --keep-columns must never be used."],
    ["node export", "--keep-columns", "옵션 --keep-columns 사용 금지."],
    ["node export", "--keep-columns", "--keep-columns을 쓰면 안 됩니다."],
    ["node export", "--keep-columns", "I tried --keep-columns but it did not work."],
    ["node export", "--keep-columns", "Use --keep-columns.", "Build failed."],
    ["node export", "--keep-columns", "Use --keep-columns.", "passed", "preview"],
    ["node export", "--help", "Use --help."],
    ["node export", "--version", "Use --version."],
    ["node export", "--dry-run", "Use --dry-run."],
    ["node export", "--mode", "Use --mode fixed to lock the dimensions."],
    ["node export", "--format", "Set --format fixed-width for the export."],
    ["node export", "--skip=april", "Use --skip=april."],
    ["node export", "--include=april", "Use --include=april."],
    ["node export", "--include-tests=april", "Use --include-tests=april."],
    ["node export", "--keep-columns", "Use --keep-columns.", "Tests: 2 failures, 7 passed."],
    ["node export", "--keep-columns", "Use --keep-columns.", "테스트가 통과하지 못했습니다."],
    ["node export", "--palette frozen", "Use --palette frozen.", "passed", "Bash", "Already tried --palette=frozen."],
  ])("requires a single new working change to %s with %s in %s", async (...args) => {
    const [before, step, fix, out, tool, history] = args;
    const { board, outcomes, tip, run, show } = setup(history);
    const post = board.post({ ...tip, fix, body: fix });
    await run(before, false);
    show(post);
    await run("node export " + step, true, out, tool);
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it.each(["If the check fails, use --keep-columns instead.", "색상 검사에 실패하면 --keep-columns 옵션을 사용하세요."])("separates the symptom from the remedy in %s", async (fix) => {
    const { board, outcomes, tip, run, show } = setup();
    const post = board.post({ ...tip, fix, body: fix });
    await run("node export", false);
    show(post);
    await run("node export --keep-columns");
    expect(outcomes.proofs(post)).toHaveLength(1);
  });

  it.each(["git config --get core.autocrlf", "npm cache ls", "node --check export.js"])("ignores a retry after inspecting with %s", async (step) => {
    const { board, outcomes, tip, run, show } = setup();
    const post = board.post({ ...tip, fix: "Run " + step + " before the build." });
    await run("pnpm build", false);
    show(post);
    await run(step);
    await run("pnpm build");
    expect(outcomes.proofs(post)).toEqual([]);
  });

  it("lowers an unsuccessful tip in search without changing recall", async () => {
    const { board, outcomes, tip, run, show } = setup();
    const post = board.post({ ...tip, kind: "tip", body: tip.fix, fix: "" });
    await run("node export", false);
    show(post);
    await run("node export --keep-columns", false);
    expect(outcomes.score(post, true)).toBe(-1);
    expect(outcomes.score(post)).toBe(0);
  });

  it("lowers the score of an attempted fix only when the check fails", async () => {
    const { tip, outcomes, run, show } = setup();
    await run("node export", false);
    show();
    await run("node export --keep-columns", false);
    expect(outcomes.score(tip)).toBe(-1);
    expect(outcomes.proofs(tip)).toEqual([]);
    await run("node export --keep-columns");
    expect(outcomes.proofs(tip)).toEqual([]);
  });

  it.each(["known", "own", "two sources", "different target", "two changes", "combined", "retry", "transient", "edited", "in flight", "no search", "negated", "read only"])("declines credit for %s", async (reason) => {
    const { board, outcomes, watcher, tip, run, show } = setup(reason === "known" ? "I know --keep-columns already." : "");
    const check = "node export april.csv";
    const other = addFix(board, { title: "Another export", author_bot_id: "ada", fix: tip.fix, source_ref: "tool:tc:3" });
    const source = reason === "negated" ? board.post({ ...tip, fix: "Do not use --keep-columns." }) : tip;
    await run(check, false, reason === "transient" ? "HTTP 503 service unavailable" : undefined);
    if (reason === "in flight") watcher.toolStarted("t1", "other", "Bash", check + " --keep-columns");
    if (reason !== "no search") show(...(reason === "own" ? [other] : reason === "two sources" ? [source, other] : [source]));
    if (reason === "edited") board.post({ ...tip, fix: "Use a different option." });
    if (reason === "two changes") await run("pnpm reset");
    if (reason === "read only") await run("echo --keep-columns");
    if (reason === "in flight") await watcher.toolCompleted("ada", "t1", "other", true, check + " --keep-columns");
    else if (reason === "different target") await run("node export may.csv --keep-columns");
    else if (reason === "retry" || reason === "read only") await run(check);
    else await run(check + " --keep-columns" + (reason === "combined" ? " --force" : ""));
    for (const post of [tip, other, source]) expect(outcomes.proofs(post)).toEqual([]);
  });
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
  let board: ReturnType<typeof createBoard>;
  beforeAll(() => { board = makeBoard().board; });
  for (const first of [0, 250]) beforeAll(() => {
    for (let i = first; i < Math.min(first + 250, 497); i++) {
      addFix(board, {
        author_bot_id: `bot-${i % 12}`,
        project_id: i % 3 === 0 ? "user" : i % 3 === 1 ? "24d065b8-a20d-4846-915c-6ec017ffd73a" : `proj-${i % 7}`,
        title: `Error code E${1000 + i}: component alpha${i} failed on worker step ${i}`,
        fix: `Reset worker cache alpha${i} and restart task runner ${i} without stale lock files.`,
        source_ref: `tool:seed:${i}`,
      });
    }
  });

  it("takes under 20 ms of computing per recall across 500 posts with <= 1,200 chars added", () => {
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
    let maxChars = 0;
    let matchedCount = 0;
    // computing time of this thread: a clock also counts the turns other programs take
    const start = process.threadCpuUsage();
    for (let i = 0; i < 120; i++) {
      const q = queries[i % queries.length]!;
      const lines = recall.take("bench-bot", `t-${i}`, q);
      const len = lines.join("\n\n").length;
      if (len > maxChars) maxChars = len;
      if (i % queries.length === 0 && lines.length > 0) matchedCount++;
    }
    const { user, system } = process.threadCpuUsage(start);
    expect(matchedCount).toBe(30);
    expect(maxChars).toBeLessThanOrEqual(RECALL_MAX_CHARS);
    expect((user + system) / 1000 / 120).toBeLessThan(20);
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
