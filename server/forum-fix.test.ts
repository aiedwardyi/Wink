// Regression suite for AUDIT-FORUM-USE.result.md findings.
// Uses synthetic data and throwaway directories under $ORBIT_SCRATCH (or tmpdir).
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  BOARD_DIR,
  boardPostContentRevision,
  createBoard,
  errorSig,
  fromRoom,
  ROOM_REF,
  type BoardOptions,
  type BoardPost,
  type NewBoardPost,
} from "./board.ts";
import { createBoardCalls, type ForumHold } from "./board-calls.ts";
import { createBoardRecall, RECALL_MAX_CHARS, RECALL_MAX_POSTS, UNRESOLVED_ERROR_TTL_MS } from "./board-recall.ts";
import { createBoardRoutes } from "./board-routes.ts";
import { _resetCommsRoots, rootForStart } from "./comms-root.ts";
import { DATA_DIR } from "./config.ts";
import { _loadPending, _resetPending, drainDelegations, queueDelegation } from "./delegations.ts";
import {
  createForumOutcomes,
  createForumTurnWatcher,
  FORUM_OUTCOMES_FILE,
  isApprovedErrorLabel,
  isRealErrorText,
  readForumOutcomeRows,
  safeToolErrorCode,
  summarizeForumOutcomes,
  supportsPrivateForumRecall,
} from "./forum-use.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { cursorKey } from "./memory-lookup.ts";
import * as roomGuards from "./rooms/guards.ts";
import { resolveForumTurnAccess } from "./rooms/guards.ts";
import { Store } from "./store.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { TurnRegistry, turnRegistry } from "./turn-registry.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const TITLE = "pnpm install fails with EPERM on node_modules";
const FIX = "Close the dev server holding node_modules, then run pnpm install again.";
const ERROR_QUERY = "pnpm install fails with EPERM on node_modules again, can you fix it";
const SCRATCH_BASE = process.env.ORBIT_SCRATCH || tmpdir();
const SERVER_INDEX_PATH = fileURLToPath(new URL("./index.ts", import.meta.url));
const SUMMARY_SCRIPT_PATH = fileURLToPath(new URL("../scripts/forum-outcomes-summary.ts", import.meta.url));

const callRoute = async (route: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>, body: unknown) => {
  let status = 0;
  let reply = "";
  const res = { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end(text: string) { reply = text; } } as unknown as ServerResponse;
  const req = new EventEmitter() as IncomingMessage;
  req.headers = { authorization: "Bearer tok" };
  const pending = route(req, res);
  req.emit("data", JSON.stringify(body));
  req.emit("end");
  await pending;
  return { status, body: JSON.parse(reply || "{}") as Record<string, unknown> };
};

const makeTempRoot = (prefix: string) => {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  return temps.make(join(SCRATCH_BASE, prefix));
};

const makeBoard = (pc = "home", extra?: Partial<BoardOptions>) => {
  const root = makeTempRoot(`forum-fix-${pc}-`);
  const dir = join(root, BOARD_DIR);
  const board = createBoard({ dir, pcId: () => pc, ...extra });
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

describe("Must-fix 1: private replies and commands never become Forum posts", () => {
  it("never publishes private chat replies, file paths, or tool text as automatic Forum posts", async () => {
    const { root, board } = makeBoard();
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "clients", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "clients", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "clients", room: () => false });

    watcher.turnStarted("ada", "t-private");
    watcher.toolStarted("t-private", "c1", "Bash", 'rg "door code" C:\\Users\\alice\\clients\\acme-notes.txt');
    await watcher.toolCompleted(
      "ada",
      "t-private",
      "c1",
      false,
      'rg "door code" C:\\Users\\alice\\clients\\acme-notes.txt failed',
      { input: 'rg "door code" C:\\Users\\alice\\clients\\acme-notes.txt', output: ["acme-notes.txt: error reading client notes"] },
    );
    watcher.toolStarted("t-private", "c2", "Bash", "git status");
    await watcher.toolCompleted("ada", "t-private", "c2", true, "git status ok");

    const privateReply = "Checked acme-notes.txt — the sample door PIN is 847291 and the search worked on the second try.";
    const created = watcher.turnCompleted("ada", "t-private", true, privateReply);

    expect(created).toBeNull();
    expect(board.list()).toHaveLength(0);
    const leaked = recall.take("other-bot", "t-other", 'rg "door code" acme-notes.txt error reading client notes');
    expect(leaked.join("\n")).not.toContain("847291");
    expect(leaked.join("\n")).not.toContain("acme-notes.txt");

    // Rejects unapproved labels carrying paths, quotes, or numeric PINs.
    expect(isApprovedErrorLabel("EPERM C:\\Users\\alice\\secret.txt")).toBe(false);
    expect(isApprovedErrorLabel("EPERM door PIN 847291")).toBe(false);
    expect(isApprovedErrorLabel('EPERM "private command"')).toBe(false);
    expect(isApprovedErrorLabel("EPERM on node_modules during pnpm install")).toBe(true);
  });
});

describe("Must-fix 2: folder sync keeps automatic posts local and requires trusted origin for imported recall", () => {
  it("excludes automatic posts from both directions of sync, keeps pc_id on helped, and blocks untrusted imported posts from auto-recall", () => {
    const syncFolder = makeTempRoot("forum-fix-sync-");
    const pcA = makeBoard("pc-a");
    const pcB = makeBoard("pc-b");
    const ids = { out: (id: string) => id, in: (id: string) => id };

    // 1. Automatic post on PC-A must stay local and never cross sync in either direction.
    const autoPost = addFix(pcA.board, {
      author_bot_id: "ada",
      title: TITLE,
      fix: FIX,
      source_ref: "auto:t1:local-only-1",
    });
    pcA.board.sync(syncFolder, ids);
    const syncedByA = existsSync(join(syncFolder, BOARD_DIR, "pc-a"))
      ? readdirSync(join(syncFolder, BOARD_DIR, "pc-a"))
      : [];
    expect(syncedByA).not.toContain(`${autoPost.id}.json`);
    expect(existsSync(join(pcA.dir, `${autoPost.id}.json`))).toBe(false);

    // Even if a remote folder manually contains an auto: post, PC-B refuses to pull it.
    mkdirSync(join(syncFolder, BOARD_DIR, "pc-rogue"), { recursive: true });
    writeFileSync(join(syncFolder, BOARD_DIR, "pc-rogue", `${autoPost.id}.json`), JSON.stringify(autoPost, null, 2));
    pcB.board.sync(syncFolder, ids);
    expect(pcB.board.get(autoPost.id)).toBeUndefined();

    // 2. Manual synced post from another PC keeps its original pc_id when marked helped,
    //    and is not automatically recalled on PC-B without a trusted origin.
    const manualRemote = addFix(pcA.board, {
      author_bot_id: "scout",
      title: "SQLITE_BUSY on WAL checkpoint during build",
      fix: "Set busy_timeout pragma before running the checkpoint.",
      source_ref: "tool:ta:sqlite-busy",
    });
    pcA.board.sync(syncFolder, ids);
    pcB.board.sync(syncFolder, ids);
    expect(pcB.board.get(manualRemote.id)?.pc_id).toBe("pc-a");

    pcB.board.helped([manualRemote.id], "bot-b");
    expect(pcB.board.get(manualRemote.id)?.pc_id).toBe("pc-a");

    // Existing local post on PC-B still recalls normally.
    const localPost = addFix(pcB.board, {
      author_bot_id: "bot-b",
      title: "ENOENT missing dist manifest during bundle",
      fix: "Run the manifest builder before bundling.",
      source_ref: "tool:tb:enoent-manifest",
    });
    const callsB = createBoardCalls({ board: pcB.board, projectOf: () => "", room: () => false });
    const untrustedRecall = createBoardRecall({ on: () => true, board: pcB.board, projectOf: () => "", room: () => false, calls: callsB });

    expect(untrustedRecall.take("bot-b", "tb1", "SQLITE_BUSY on WAL checkpoint during build")).toEqual([]);
    expect(untrustedRecall.take("bot-b", "tb2", "ENOENT missing dist manifest during bundle").join("\n")).toContain(localPost.id);

    // Restarting PC-B preserves imported provenance, and an explicit trusted origin allows recall.
    const reloadedB = createBoard({ dir: pcB.dir, pcId: () => "pc-b" });
    const untrustedAfterReload = createBoardRecall({ on: () => true, board: reloadedB, projectOf: () => "", room: () => false, calls: callsB });
    expect(untrustedAfterReload.take("bot-b", "tb3", "SQLITE_BUSY on WAL checkpoint during build")).toEqual([]);
    const trustedAfterReload = createBoardRecall({
      on: () => true,
      board: reloadedB,
      projectOf: () => "",
      room: () => false,
      calls: callsB,
      trustedOrigin: (pcId) => pcId === "pc-a",
    });
    expect(trustedAfterReload.take("bot-b", "tb4", "SQLITE_BUSY on WAL checkpoint during build").join("\n")).toContain(manualRemote.id);
  });
});

describe("Must-fix 3: rooms and guests cannot get private Forum help through another bot", () => {
  it("carries room/guest restriction through immediate ask_bot and queued delegate_bot requests and skips unknown-source peer turns", async () => {
    _resetPending();
    _resetCommsRoots();
    const store = new Store(() => ({ instanceId: "claudeAgent", model: "sonnet" }));
    const roomBot = store.patchBot(
      store.createBot({ name: "RoomBot", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false }).id,
      { approvePeerComms: false },
    )!;
    const helperBot = store.createBot({ name: "HelperBot", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false });
    const group = store.createGroup("Hosted Room", [roomBot.id]);
    const hosted = store.patchGroup(group.id, { hosted: { roomId: "rm-1" } })!;

    turnRegistry.start("room-turn-1", { botId: roomBot.id, threadId: hosted.threadId, owner: "room", depth: 0, rootId: rootForStart(hosted.threadId, { kind: "human", messageKey: "m-room-1" }) });
    const askedPeers: Array<Record<string, unknown>> = [];
    const bus = { store, broadcast: () => {} };
    const routes = createInternalRoutes({
      readOnlyTurn: () => false,
      forumScope: (_botId: string, threadId: string) => (store.groupByThread(threadId)?.hosted ? "guest" : store.groupByThread(threadId) ? "room" : "private"),
      store,
      commsBus: bus,
      approvalBus: bus,
      MAX_COMMS_DEPTH: 1,
      checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
      checkedGroupResponder: () => ({ kind: "everyone" }),
      createdBotSelection: (chief: Record<string, unknown>) => ({ ok: true, selection: { ...chief } }),
      connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId),
      delegationWatch: new Map(),
      askBotAndWait: async (_to: string, _msg: string, _depth: number, _from: unknown, peer?: Record<string, unknown>) => {
        askedPeers.push(peer ?? {});
        return { text: "ok", replied: true };
      },
      resolveCommsCaller: () => ({ botId: roomBot.id, threadId: hosted.threadId }),
    } as unknown as Parameters<typeof createInternalRoutes>[0]);

    // Immediate ask_bot from hosted room carries guest/room scope onto peer turn.
    const askRes = await callRoute(routes.askBot, { toBotId: helperBot.id, message: "Check build error" });
    expect(askRes.status).toBe(200);
    expect(askedPeers).toHaveLength(1);
    expect(askedPeers[0]).toMatchObject({ forumScope: "guest", sourceThreadId: hosted.threadId });

    // Queued delegate_bot from hosted room persists and forwards forumScope on drain.
    await callRoute(routes.delegateBot, { toBotId: helperBot.id, message: "Follow up later" });
    const drainedArgs: unknown[][] = [];
    drainDelegations(bus, bus, hosted.threadId, (...args) => {
      drainedArgs.push(args);
    }, roomBot.id);
    expect(drainedArgs).toHaveLength(1);
    expect(drainedArgs[0]).toContain("guest");

    // Access guard blocks automatic Forum use and scopes Forum tools for room/guest peer turns, and skips unknown peer sources.
    expect(resolveForumTurnAccess({
      threadId: helperBot.threadId,
      shared: false,
      guest: false,
      readOnly: false,
      peerTurn: true,
      peer: { scope: "guest", sourceThreadId: hosted.threadId },
    })).toEqual({ blocked: true, toolTurn: { kind: "room", roomThread: hosted.threadId } });

    expect(resolveForumTurnAccess({
      threadId: helperBot.threadId,
      shared: false,
      guest: false,
      readOnly: false,
      peerTurn: true,
      peer: undefined,
    })).toEqual({ blocked: true, toolTurn: "skip" });

    // Unknown-source peer turn skips board_search and refuses board_post.
    const { board } = makeBoard();
    addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:priv:1" });
    const skippedRoutes = createBoardRoutes({
      board,
      caller: () => ({ botId: helperBot.id, threadId: helperBot.threadId }),
      known: () => true,
      projectOf: () => "",
      roomTurn: () => "skip",
    });
    expect((await callRoute(skippedRoutes.search, { query: TITLE })).body.count).toBe(0);
    expect((await callRoute(skippedRoutes.post, { kind: "tip", title: "Tip", body: "Body" })).status).toBe(403);

    turnRegistry.settle("room-turn-1");
    _resetPending();
  });
});

describe("Must-fix 4: group searches and cross-boundary replies/helped stay fenced", () => {
  it("treats all groups as shared, filters private board_search to private posts, and rejects cross-boundary replies and helped marks", async () => {
    const { board } = makeBoard();
    const privatePost = board.post({
      author_bot_id: "ada",
      kind: "stuck",
      title: "Private deployment vault token issue",
      body: "Private deployment vault token issue",
      source_ref: "tool:t-priv:1",
    });
    const hostedOpen = board.post({
      author_bot_id: "ada",
      kind: "stuck",
      title: "Hosted room build failure on staging",
      body: "Hosted room build failure on staging",
      source_ref: `${ROOM_REF}hosted-thread:1`,
    });
    const otherRoomOpen = board.post({
      author_bot_id: "ada",
      kind: "stuck",
      title: "Other room issue",
      body: "Other room issue",
      source_ref: `${ROOM_REF}other-room:1`,
    });

    const privateRoutes = createBoardRoutes({
      board,
      caller: () => ({ botId: "ada", threadId: "t-priv" }),
      known: () => true,
      projectOf: () => "",
      roomTurn: () => null,
    });
    const roomRoutes = createBoardRoutes({
      board,
      caller: () => ({ botId: "ada", threadId: "hosted-thread" }),
      known: () => true,
      projectOf: () => "",
      roomTurn: () => "room",
    });

    // 1. Private search must NOT return hosted room posts.
    const privSearch = await callRoute(privateRoutes.search, { query: "Hosted room build failure on staging" });
    expect(privSearch.body.count).toBe(0);
    expect(String(privSearch.body.text)).not.toContain(hostedOpen.id);

    // 2. Private chat replying to a hosted room post must be rejected (and never leak into room search).
    const privReply = await callRoute(privateRoutes.post, {
      kind: "fix",
      title: hostedOpen.title,
      body: "Private answer with secret internal URL",
      parent_id: hostedOpen.id,
    });
    expect(privReply.status).toBe(404);
    expect(board.get(hostedOpen.id)?.status).toBe("open");
    const roomSearch = await callRoute(roomRoutes.search, { query: "Hosted room build failure on staging" });
    expect(String(roomSearch.body.text)).not.toContain("secret internal URL");

    // 3. Writable room with a known private post ID or another room's post ID cannot reply to it or mark it helped.
    const roomHelped = await callRoute(roomRoutes.post, {
      kind: "tip",
      title: privatePost.title,
      body: "Marking helped from room",
      parent_id: privatePost.id,
      helped: true,
    });
    expect(roomHelped.status).toBe(404);
    expect(board.get(privatePost.id)?.helped_bot_ids).toEqual([]);
    expect((await callRoute(roomRoutes.post, {
      kind: "tip",
      title: otherRoomOpen.title,
      body: "Cross-room reply",
      parent_id: otherRoomOpen.id,
      helped: true,
    })).status).toBe(404);

    // 4. Ordinary (non-hosted) group is shared -> Forum tools return "room", never private search results.
    expect(resolveForumTurnAccess({
      threadId: "ordinary-group",
      shared: true,
      guest: false,
      readOnly: false,
      peerTurn: false,
    })).toEqual({ blocked: true, toolTurn: "room" });
    const indexSrc = readFileSync(SERVER_INDEX_PATH, "utf8");
    expect(indexSrc).not.toContain("store.groupByThread(threadId)?.hosted || joinedRoomThreads.has(threadId)");
  });
});

describe("Must-fix 7: failed fixes, questions, progress updates, and routine empty searches are never marked solved", () => {
  it("rejects unrelated tool recovery, failed-fix replies, questions, progress updates, and empty searches, while allowing distinct remedies and rate-limiting repeats", async () => {
    const { root, board } = makeBoard();
    let clock = 10_000;
    const outcomes = createForumOutcomes({ dir: root, board, now: () => clock });
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({
      board,
      recall,
      outcomes,
      projectOf: () => "wink",
      room: () => false,
      now: () => clock,
      autoPostCooldownMs: 60_000,
    });

    // 1. Failed build followed by successful git status + unresolved reply must NOT publish.
    watcher.turnStarted("ada", "t-build");
    watcher.toolStarted("t-build", "b1", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-build", "b1", false, "pnpm build failed", { input: "pnpm build", output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-build", "b2", "Bash", "git status");
    await watcher.toolCompleted("ada", "t-build", "b2", true, "git status ok");
    expect(watcher.turnCompleted("ada", "t-build", true, "The build is still broken and I have no solution.")).toBeNull();
    // Even with an explicit fix supplied, unrelated git status does NOT count as recovery for pnpm build.
    watcher.turnStarted("ada", "t-build-2");
    watcher.toolStarted("t-build-2", "b3", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-build-2", "b3", false, "pnpm build failed", { input: "pnpm build", output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-build-2", "b4", "Bash", "git status");
    await watcher.toolCompleted("ada", "t-build-2", "b4", true, "git status ok");
    expect(watcher.turnCompleted("ada", "t-build-2", true, undefined, {
      errorLabel: "TS2345 type mismatch during pnpm build",
      remedy: "Narrow the union type before passing the argument to the helper.",
    })).toBeNull();

    // 2. Question followed by progress update must NOT publish.
    watcher.turnStarted("ada", "t-prog");
    watcher.toolStarted("t-prog", "p1", "Bash", "pnpm test");
    await watcher.toolCompleted("ada", "t-prog", "p1", false, "pnpm test failed", { input: "pnpm test", output: ["Error: test runner failed"] });
    watcher.toolStarted("t-prog", "p2", "Bash", "pnpm test");
    await watcher.toolCompleted("ada", "t-prog", "p2", true, "pnpm test ok");
    expect(watcher.turnCompleted("ada", "t-prog", true, "Should I patch the fixture?\n\nI can do that right now if you want me to proceed.", {
      errorLabel: "Error test runner failed",
      remedy: "I can do that right now if you want me to proceed with patching.",
    })).toBeNull();

    // 3. Routine empty searches must NOT produce posts.
    for (let i = 0; i < 4; i++) {
      watcher.turnStarted("ada", `t-rg-${i}`);
      watcher.toolStarted(`t-rg-${i}`, `s1-${i}`, "Bash", `rg pattern_${i}`);
      await watcher.toolCompleted("ada", `t-rg-${i}`, `s1-${i}`, false, `rg pattern_${i} exited 1`, { input: `rg pattern_${i}`, output: ["exit code 1: no matches found"] });
      watcher.toolStarted(`t-rg-${i}`, `s2-${i}`, "Bash", `rg pattern_${i}`);
      await watcher.toolCompleted("ada", `t-rg-${i}`, `s2-${i}`, true, "ok");
      expect(watcher.turnCompleted("ada", `t-rg-${i}`, true, undefined, {
        errorLabel: "exit code 1 ripgrep search",
        remedy: "Checked the repository with ripgrep and confirmed no matches existed.",
      })).toBeNull();
    }
    expect(board.list()).toHaveLength(0);

    // 4. Replacement with a genuinely distinct remedy for the SAME error_sig is NOT rejected as duplicate.
    addFix(board, {
      author_bot_id: "older-bot",
      title: "TS2345 type mismatch during pnpm build",
      fix: "Restart the TypeScript language server cache and retry the build.",
      source_ref: "tool:old:ts2345",
    });
    watcher.turnStarted("ada", "t-real");
    watcher.toolStarted("t-real", "r1", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-real", "r1", false, "pnpm build failed", { input: "pnpm build", output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-real", "r2", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-real", "r2", true, "pnpm build passed");
    const replacement = watcher.turnCompleted("ada", "t-real", true, undefined, {
      errorLabel: "TS2345 type mismatch during pnpm build",
      remedy: "Narrow the union parameter with an explicit type guard before calling buildTarget.",
    });
    expect(replacement).not.toBeNull();
    expect(board.list()).toHaveLength(2);

    // 5. Repeat auto-posts by the SAME bot for the SAME error within cooldown are rate-limited.
    watcher.turnStarted("ada", "t-spam");
    watcher.toolStarted("t-spam", "sp1", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-spam", "sp1", false, "pnpm build failed", { input: "pnpm build", output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-spam", "sp2", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-spam", "sp2", true, "pnpm build passed");
    const rateLimited = watcher.turnCompleted("ada", "t-spam", true, undefined, {
      errorLabel: "TS2345 type mismatch during pnpm build",
      remedy: "Pass a validated schema payload instead of an untyped record to the compiler.",
    });
    expect(rateLimited).toBeNull();

    // After cooldown elapses, the bot can post again for a distinct remedy.
    clock += 61_000;
    watcher.turnStarted("ada", "t-after-cool");
    watcher.toolStarted("t-after-cool", "ac1", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-after-cool", "ac1", false, "pnpm build failed", { input: "pnpm build", output: ["TS2345: Argument of type string is not assignable"] });
    watcher.toolStarted("t-after-cool", "ac2", "Bash", "pnpm build");
    await watcher.toolCompleted("ada", "t-after-cool", "ac2", true, "pnpm build passed");
    const afterCooldown = watcher.turnCompleted("ada", "t-after-cool", true, undefined, {
      errorLabel: "TS2345 type mismatch during pnpm build",
      remedy: "Pass a validated schema payload instead of an untyped record to the compiler.",
    });
    expect(afterCooldown).not.toBeNull();
  });
});

describe("Must-fix 8: switching off features.forumRecall stops lookup, error capture, pending delivery, scoring, and auto-posting", () => {
  it("performs zero lookups, stores no errors, posts nothing, drops pending hints on switch-off, and keeps deliberate board_post available", async () => {
    const { root, board } = makeBoard();
    addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:t0:off" });
    let enabled = true;
    const outcomes = createForumOutcomes({ dir: root, board, on: () => enabled });
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => enabled, board, projectOf: () => "wink", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "wink", room: () => false, on: () => enabled });

    // Prepare a pending hint while ON, then switch OFF before accepted().
    const lines = recall.take("ada", "t-pending", ERROR_QUERY);
    expect(lines).toHaveLength(1);
    enabled = false;
    recall.accepted("ada", "t-pending");
    await outcomes.flush();
    expect(readForumOutcomeRows(root)).toEqual([]);

    // While OFF: failed tool + verified retry + explicit shareable fix must not search, remember error, score, or auto-post.
    const searchSpy = vi.spyOn(board, "search");
    watcher.turnStarted("ada", "t-off");
    watcher.toolStarted("t-off", "o1", "Bash", "pnpm install");
    await watcher.toolCompleted("ada", "t-off", "o1", false, "pnpm install failed", {
      input: "pnpm install",
      output: ["EPERM: operation not permitted on node_modules"],
    });
    watcher.toolStarted("t-off", "o2", "Bash", "pnpm install");
    await watcher.toolCompleted("ada", "t-off", "o2", true, "pnpm install passed");
    const autoPost = watcher.turnCompleted("ada", "t-off", true, undefined, {
      errorLabel: "EPERM on node_modules during pnpm install",
      remedy: "Close the dev server holding node_modules and re-run pnpm install cleanly.",
    });

    expect(searchSpy).not.toHaveBeenCalled();
    expect(autoPost).toBeNull();
    expect(board.list()).toHaveLength(1);

    // Re-enabling later must not replay anything collected while OFF.
    enabled = true;
    expect(recall.take("ada", "t-off", "try again")).toEqual([]);

    // Switching off clears pending work; deliberate board_post still works.
    recall.take("ada", "t-clear", ERROR_QUERY);
    enabled = false;
    recall.clearPending();
    watcher.clearPending();
    outcomes.clearPending();
    enabled = true;
    recall.accepted("ada", "t-clear");
    await outcomes.flush();
    expect(readForumOutcomeRows(root)).toEqual([]);

    enabled = false;
    const routes = createBoardRoutes({
      board,
      caller: () => ({ botId: "ada", threadId: "t-deliberate" }),
      known: () => true,
      projectOf: () => "wink",
      roomTurn: () => null,
    });
    const deliberate = await callRoute(routes.post, {
      kind: "fix",
      title: "Deliberate fix while recall is off",
      body: "Explicitly posted by bot via board_post.",
    });
    expect(deliberate.status).toBe(200);
    expect(board.list()).toHaveLength(2);
  });
});

describe("Must-fix 5: live hints never send a separate user message or trigger an extra model request", () => {
  it("never wires adapter.steer for Forum hints and carries background context into the next relevant retry across all five AIs", async () => {
    const { root, board } = makeBoard();
    const post = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:t0:eperm" });
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "", room: () => false });

    // Server wiring never sends a separate user message via adapter.steer for Forum hints.
    const indexSrc = readFileSync(SERVER_INDEX_PATH, "utf8");
    expect(indexSrc).not.toContain("steerForumRecall");

    // Works identically across all 5 AIs (Claude, ChatGPT/Codex, Gemini, Grok, Muse) via background context on the next relevant retry.
    for (const ai of ["claude", "codex", "gemini", "grok", "muse"]) {
      const threadId = `t-${ai}`;
      watcher.turnStarted(ai, threadId);
      watcher.toolStarted(threadId, "i1", "Bash", "pnpm install");
      await watcher.toolCompleted(ai, threadId, "i1", false, "pnpm install failed", {
        input: "pnpm install",
        output: ["EPERM: operation not permitted on node_modules"],
      }, undefined, `sess-${ai}`);
      watcher.turnCompleted(ai, threadId, true, "Could not finish pnpm install due to EPERM.");
      const retryHints = recall.take(ai, threadId, "try again", `sess-${ai}`);
      expect(retryHints, ai).toHaveLength(1);
      expect(retryHints[0], ai).toContain(post.id);
      expect(retryHints[0]!.length, ai).toBeLessThanOrEqual(RECALL_MAX_CHARS);
    }
  });
});

describe("Must-fix 6: repeated errors reserve IDs, stay within one 3-post/1200-char turn cap, and carry into new sessions", () => {
  it("reserves IDs before delivery, enforces one shared 3-post/1200-char turn cap, allows one attempt per error, and carries reservations into fresh sessions", () => {
    const { root, board } = makeBoard();
    const posts = Array.from({ length: 8 }, (_, i) =>
      addFix(board, {
        author_bot_id: `bot-${i}`,
        title: `${TITLE} case ${i}`,
        fix: `Case ${i}: ${FIX} ${"Extra troubleshooting detail. ".repeat(6)}`,
        source_ref: `tool:t${i}:cap-${i}`,
      }),
    );
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });

    // 1. Two concurrent failures before delivery ack must not return the same hint twice.
    const first = recall.takeForError("ada", "t-dup", "pnpm install EPERM on node_modules case 0", "s1");
    const second = recall.takeForError("ada", "t-dup", "pnpm install EPERM on node_modules case 0", "s1");
    expect(first).not.toBeNull();
    expect(second).toBeNull();

    // 2. Shared turn cap across opening hint + five mid-turn errors: <= 3 posts and <= 1200 chars total.
    const opening = recall.take("ada", "t-cap", "pnpm install EPERM on node_modules case 0", "s1");
    recall.accepted("ada", "t-cap");
    let totalChars = opening.join("\n").length;
    const shownIds = new Set(posts.filter((p) => opening.join("\n").includes(p.id)).map((p) => p.id));
    for (let k = 1; k <= 5; k++) {
      const mid = recall.takeForError("ada", "t-cap", `pnpm install EPERM on node_modules variant${k}`, "s1");
      if (mid) {
        totalChars += mid.text.length;
        for (const id of mid.postIds) shownIds.add(id);
        recall.acceptMidTurn("ada", "t-cap", mid, "s1");
      }
    }
    expect(shownIds.size).toBeLessThanOrEqual(RECALL_MAX_POSTS);
    expect(totalChars).toBeLessThanOrEqual(RECALL_MAX_CHARS);

    // 3. Fresh chat opening hint ("") carries into the assigned session ID ("s-fresh") without repeating.
    const freshOpening = recall.take("ada", "t-fresh", ERROR_QUERY, "");
    expect(freshOpening).toHaveLength(1);
    const freshIds = posts.filter((p) => freshOpening[0]!.includes(p.id)).map((p) => p.id);
    expect(freshIds).toHaveLength(RECALL_MAX_POSTS);
    recall.accepted("ada", "t-fresh");
    recall.settled("ada", "t-fresh", "s-fresh");
    expect(recall.takeForError("ada", "t-fresh", ERROR_QUERY, "s-fresh")).toBeNull();
    // Even on a later turn in "s-fresh", none of the opening hint's posts are repeated.
    const nextTurnText = recall.take("ada", "t-fresh", ERROR_QUERY, "s-fresh").join("\n");
    for (const id of freshIds) expect(nextTurnText).not.toContain(id);
  });
});

describe("Must-fix 10: Gemini and Muse retain unresolved errors across unrecovered replies and only offer them on relevant retries in the same session", () => {
  it("keeps one short-lived error per bot/chat/session, clears on verified recovery/session change/expiry, and offers only on relevant retries", async () => {
    const { root, board } = makeBoard();
    const post = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:t0:gem" });
    let clock = 100_000;
    const outcomes = createForumOutcomes({ dir: root, board, now: () => clock });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes, now: () => clock });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "", room: () => false, now: () => clock });

    // Case 1: Tool fails, bot replies ok:true saying it could not finish -> "Try again" in same session gets the hint.
    watcher.turnStarted("gemini", "t-gem-1");
    watcher.toolStarted("t-gem-1", "g1", "Bash", "pnpm install");
    await watcher.toolCompleted("gemini", "t-gem-1", "g1", false, "pnpm install failed", {
      input: "pnpm install",
      output: ["EPERM: operation not permitted on node_modules"],
    }, undefined, "sess-a");
    watcher.turnCompleted("gemini", "t-gem-1", true, "I could not finish pnpm install because of EPERM.");
    expect(recall.take("gemini", "t-gem-1", "Try again", "sess-a").join("\n")).toContain(post.id);

    // Case 2: Verified recovery in the same turn clears the error so a later "Try again" gets nothing.
    watcher.turnStarted("gemini", "t-gem-rec");
    watcher.toolStarted("t-gem-rec", "r1", "Bash", "pnpm install");
    await watcher.toolCompleted("gemini", "t-gem-rec", "r1", false, "pnpm install failed", {
      input: "pnpm install",
      output: ["EPERM: operation not permitted on node_modules"],
    }, undefined, "sess-rec");
    watcher.toolStarted("t-gem-rec", "r2", "Bash", "pnpm install");
    await watcher.toolCompleted("gemini", "t-gem-rec", "r2", true, "pnpm install passed", undefined, undefined, "sess-rec");
    watcher.turnCompleted("gemini", "t-gem-rec", true);
    expect(recall.take("gemini", "t-gem-rec", "Try again", "sess-rec")).toEqual([]);

    // Case 3: Turn fails -> new session asking for a birthday card gets nothing (and clears stale error).
    watcher.turnStarted("muse", "t-muse-1");
    await watcher.retrySeen("muse", "t-muse-1", "pnpm install fails with EPERM on node_modules", "sess-old");
    watcher.turnCompleted("muse", "t-muse-1", false);
    expect(recall.take("muse", "t-muse-1", "Write a birthday card for Mom", "sess-new")).toEqual([]);
    expect(recall.take("muse", "t-muse-1", "Try again", "sess-new")).toEqual([]);

    // Case 4: Unrelated request in the SAME session gets nothing.
    watcher.turnStarted("muse", "t-muse-2");
    await watcher.retrySeen("muse", "t-muse-2", "pnpm install fails with EPERM on node_modules", "sess-same");
    watcher.turnCompleted("muse", "t-muse-2", false);
    expect(recall.take("muse", "t-muse-2", "Write a birthday card for Mom", "sess-same")).toEqual([]);

    // Case 5: Abandoned chat error expires after TTL.
    clock += UNRESOLVED_ERROR_TTL_MS + 1;
    expect(recall.take("muse", "t-muse-2", "Try again", "sess-same")).toEqual([]);
  });
});

describe("Should-fix 1: late events from stopped or replaced turns never touch the live turn", () => {
  it("drops stale turnId, retired itemId, stale retrySeen, and late mid-turn delivery callbacks after turn stop or replacement", async () => {
    const { root, board } = makeBoard();
    addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:t0:stale" });
    let liveTurnId = "turn-1";
    const stoppedTurns = new Set<string>();
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });
    let heldOnTaken: ((ok: boolean) => void) | null = null;
    const watcher = createForumTurnWatcher({
      board,
      recall,
      outcomes,
      projectOf: () => "",
      room: () => false,
      isCurrentTurn: (_threadId, turnId) => !turnId || (!stoppedTurns.has(turnId) && turnId === liveTurnId),
      attachToolHint: async (_botId, _threadId, _text, onTaken) => {
        heldOnTaken = onTaken;
        return true;
      },
    });

    // Turn 1 starts a tool and triggers an in-flight mid-turn offer, then gets stopped and replaced by Turn 2.
    watcher.turnStarted("ada", "t-stale", "turn-1");
    watcher.toolStarted("t-stale", "item-1", "Bash", "pnpm install", "turn-1");
    await watcher.retrySeen("ada", "t-stale", "pnpm install fails with EPERM on node_modules", "s1", "turn-1");
    expect(heldOnTaken).not.toBeNull();

    stoppedTurns.add("turn-1");
    watcher.turnStopped("t-stale", "turn-1");
    liveTurnId = "turn-2";
    watcher.turnStarted("ada", "t-stale", "turn-2");

    // Turn 2 receives an active opening recall.
    const opening = recall.take("ada", "t-stale", ERROR_QUERY, "s2");
    expect(opening).toHaveLength(1);
    recall.accepted("ada", "t-stale");

    // Late callback from Turn 1's attachToolHint must not accept onto Turn 2.
    heldOnTaken!(true);
    await outcomes.flush();
    expect(readForumOutcomeRows(root).filter((row) => row.kind === "recall")).toHaveLength(1);

    // Late toolCompleted from Turn 1 (with turn-1 AND with omitted turnId via retired item-1) must be dropped.
    await watcher.toolCompleted(
      "ada",
      "t-stale",
      "item-1",
      false,
      "pnpm install failed",
      { input: "pnpm install", output: ["EPERM: operation not permitted on node_modules"] },
      undefined,
      "s1",
      { turnId: "turn-1" },
    );
    await watcher.toolCompleted(
      "ada",
      "t-stale",
      "item-1",
      false,
      "pnpm install failed",
      { input: "pnpm install", output: ["EPERM: operation not permitted on node_modules"] },
      undefined,
      "s1",
    );
    // Late retrySeen from Turn 1 must also be dropped.
    await watcher.retrySeen("ada", "t-stale", "pnpm install fails with EPERM on node_modules", "s1", "turn-1");
    await outcomes.flush();

    expect(readForumOutcomeRows(root).filter((row) => row.kind === "missed")).toEqual([]);
  });
});

describe("Should-fix 2: all five engines pass safe tool failure codes and share the private retry path", () => {
  it("recognizes retry error labels, emits private-free failure codes, accepts minimal failed tool events, and decouples private recall from file memory", async () => {
    const { root, board } = makeBoard();
    const serverErrPost = addFix(board, {
      title: "server_error during model request",
      fix: "Retry after confirming the gateway health endpoint is up.",
      source_ref: "tool:t0:srv",
    });

    // 1. Retry-style labels are accepted as real errors.
    for (const label of ["server_error", "connection_reset", "edge_error", "rate_limited", "service_unavailable", "tool_error:bash"]) {
      expect(isRealErrorText(label), label).toBe(true);
    }

    // 2. safeToolErrorCode extracts safe codes without leaking private paths or chat text.
    expect(safeToolErrorCode({ text: "C:\\Users\\alice\\secrets.txt HTTP 503 upstream failed" })).toBe("HTTP 503");
    expect(safeToolErrorCode({ text: "EPERM: operation not permitted on C:\\Users\\alice\\notes.txt" })).toBe("EPERM");
    expect(safeToolErrorCode({ text: "server_error" })).toBe("server_error");
    expect(safeToolErrorCode({ exitCode: 2, toolName: "Bash" })).toBe("exit code 2");
    expect(safeToolErrorCode({ toolName: "Bash", text: "my private customer note 847291" })).toBe("tool_error:bash");

    // 3. Minimal failed tool (ok:false with errorCode only, no detail/summary) is still captured and carried for retry.
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "", room: () => false });
    watcher.turnStarted("grok", "t-min", "turn-min");
    watcher.toolStarted("t-min", "m1", "Bash", undefined, "turn-min");
    await watcher.toolCompleted("grok", "t-min", "m1", false, undefined, undefined, undefined, "s-grok", {
      turnId: "turn-min",
      errorCode: "server_error",
    });
    watcher.turnCompleted("grok", "t-min", false, undefined, undefined, "turn-min");
    const retryHints = recall.take("grok", "t-min", "try again", "s-grok");
    expect(retryHints.join("\n")).toContain(serverErrPost.id);

    // 4. All five local engines get private Forum recall even without workspace file memory; cloud boxAgent stays excluded.
    for (const kind of ["claude", "codex", "acp", "antigravity", "msp", "grok"]) {
      expect(supportsPrivateForumRecall(kind), kind).toBe(true);
    }
    expect(supportsPrivateForumRecall("boxAgent")).toBe(false);

    // 5. Server wiring uses supportsPrivateForumRecall for boardRecall (not supportsWorkspaceFiles) and all 5 drivers wire safeToolErrorCode.
    const indexSrc = readFileSync(SERVER_INDEX_PATH, "utf8");
    expect(indexSrc).toContain("supportsPrivateForumRecall(instance.driverKind)");
    for (const rel of [
      "./drivers/claude.ts",
      "./drivers/codex.ts",
      "./drivers/acp/core.ts",
      "./drivers/antigravity.ts",
      "./drivers/msp/runtime.ts",
    ]) {
      const driverSrc = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      expect(driverSrc, rel).toContain("safeToolErrorCode");
    }
  });
});

describe("Must-fix 9: SIM counts only confirmed recurrences and tried fixes, preserves error codes, and breaks close ties only", () => {
  it("leaves explanation/failed/transient/ambiguous recalls unscored, avoids pre-delivery praise misses and cross-error cascades, credits only tried fixes, and keeps full matches above boosted partials", async () => {
    const root = makeTempRoot("forum-fix-mf9-");
    const dir = join(root, BOARD_DIR);
    let scoreFn: ((post: BoardPost) => number) | undefined;
    const board = createBoard({ dir, pcId: () => "home", outcomeScore: (post) => scoreFn?.(post) ?? 0 });
    const outcomes = createForumOutcomes({ dir: root, board });
    scoreFn = outcomes.score;
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });

    const pMain = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:mf9:main" });

    // 1. "Explain pnpm install node_modules" + 3 clean replies without tool work -> expired (unscored), never helped.
    recall.take("ada", "t-explain", "Explain pnpm install node_modules");
    recall.accepted("ada", "t-explain");
    outcomes.turnEnded("t-explain", true);
    outcomes.turnEnded("t-explain", true);
    outcomes.turnEnded("t-explain", true);
    await outcomes.flush();
    expect(board.get(pMain.id)!.helped_bot_ids).toEqual([]);

    // 2. Failed turn + 3 unrelated clean turns -> expired on failure, never helped.
    recall.take("ada", "t-fail", ERROR_QUERY, "s-fail");
    recall.accepted("ada", "t-fail");
    outcomes.markTried("t-fail", [pMain.id]);
    outcomes.turnEnded("t-fail", false);
    outcomes.turnEnded("t-fail", true);
    outcomes.turnEnded("t-fail", true);
    outcomes.turnEnded("t-fail", true);
    await outcomes.flush();
    expect(board.get(pMain.id)!.helped_bot_ids).toEqual([]);

    // 3. Transient timeout clearing on its own -> expired (unscored), never helped.
    const pTimeout = addFix(board, {
      title: "ETIMEDOUT connecting to upstream registry",
      fix: "Retry after confirming registry DNS resolves cleanly.",
      source_ref: "tool:mf9:timeout",
    });
    recall.take("ada", "t-trans", "ETIMEDOUT connecting to upstream registry", "s-trans");
    recall.accepted("ada", "t-trans");
    outcomes.markTried("t-trans", [pTimeout.id]);
    outcomes.turnEnded("t-trans", true);
    outcomes.turnEnded("t-trans", true);
    outcomes.turnEnded("t-trans", true);
    await outcomes.flush();
    expect(board.get(pTimeout.id)!.helped_bot_ids).toEqual([]);

    // 4. Praise message "EPERM ... error fixed thanks" passed to take() must NOT mark active recall missed.
    recall.take("ada", "t-praise", ERROR_QUERY, "s-praise");
    recall.accepted("ada", "t-praise");
    outcomes.observeToolWork("ada", "t-praise", "Bash: close dev server and run pnpm install");
    recall.take("ada", "t-praise", "EPERM on node_modules error fixed thanks", "s-praise");
    await outcomes.flush();
    const missesBeforeEnd = readForumOutcomeRows(root).filter((r) => r.kind === "missed");
    expect(missesBeforeEnd).toEqual([]);
    outcomes.turnEnded("t-praise", true);
    outcomes.turnEnded("t-praise", true);
    outcomes.turnEnded("t-praise", true);
    await outcomes.flush();
    expect(readForumOutcomeRows(root).at(-1)).toMatchObject({ kind: "expired", postIds: [pMain.id] });

    // 5. HTTP 401 and HTTP 503 stay distinct in errorSig and never cross-miss each other.
    const sig401 = errorSig("HTTP 401 calling gateway endpoint");
    const sig503 = errorSig("HTTP 503 calling gateway endpoint");
    expect(sig401).not.toBe(sig503);
    const p401 = addFix(board, { title: "HTTP 401 calling gateway endpoint", fix: "Refresh gateway bearer token before retrying.", source_ref: "tool:mf9:401" });
    outcomes.recordRecall({ botId: "ada", threadId: "t-http", postIds: [p401.id], errorSig: sig401 });
    outcomes.observeError("ada", "t-http", sig503, [p401.id]);
    await outcomes.flush();
    expect(readForumOutcomeRows(root).filter((r) => r.kind === "missed" && r.postIds.includes(p401.id))).toEqual([]);

    // 6. Two recalls sharing a post ID do NOT cascade a miss from error A into error B.
    const pA = addFix(board, { title: "TS2345 union mismatch error", fix: "Narrow union before buildTarget.", source_ref: "tool:mf9:a" });
    const pShared = addFix(board, { title: "TS2322 assignability mismatch error", fix: "Update schema field type.", source_ref: "tool:mf9:shared" });
    const pB = addFix(board, { title: "SQLITE_BUSY WAL checkpoint error", fix: "Set sqlite busy_timeout pragma.", source_ref: "tool:mf9:b" });
    const sigA = errorSig("TS2345 union mismatch error");
    const sigB = errorSig("SQLITE_BUSY WAL checkpoint error");
    const rA = outcomes.recordRecall({ botId: "ada", threadId: "t-cascade", postIds: [pA.id, pShared.id], errorSig: sigA, triedPostIds: [pA.id] });
    const rB = outcomes.recordRecall({ botId: "ada", threadId: "t-cascade", postIds: [pShared.id, pB.id], errorSig: sigB, triedPostIds: [pB.id] });
    outcomes.observeError("ada", "t-cascade", sigA, [pA.id, pShared.id]);
    await outcomes.flush();
    const cascadeRows = readForumOutcomeRows(root);
    // Only rA missed (and only its tried post pA), while rB remains untouched!
    expect(cascadeRows.some((r) => r.id === rA && r.kind === "missed" && r.postIds.length === 1 && r.postIds[0] === pA.id)).toBe(true);
    expect(cascadeRows.some((r) => r.id === rB && r.kind === "missed")).toBe(false);

    // 7. In a multi-suggestion group a recurrence counts against ONLY the post whose distinctive remedy was tried.
    const pVite = addFix(board, { title: "bundler startup crash cache error", fix: "Clear the .vite cache directory before restarting.", source_ref: "tool:mf9:vite" });
    const pCorepack = addFix(board, { title: "bundler startup crash shim error", fix: "Upgrade corepack shim version in PATH.", source_ref: "tool:mf9:cp" });
    outcomes.recordRecall({ botId: "carbon", threadId: "t-multi", postIds: [pVite.id, pCorepack.id], errorSig: errorSig("bundler startup crash error") });
    outcomes.observeToolWork("carbon", "t-multi", "Bash: rm -rf .vite");
    outcomes.observeError("carbon", "t-multi", errorSig("bundler startup crash error"));
    await outcomes.flush();
    expect(outcomes.score(board.get(pVite.id)!)).toBe(-1);
    expect(outcomes.score(board.get(pCorepack.id)!)).toBe(0);

    // 8. Outcome score only breaks close ties: three misses cannot push a 100%-word match below partial ones.
    const full = addFix(board, {
      title: "webpack sass loader resolve alias error",
      fix: "Configure resolve.alias in webpack config for sass loader.",
      source_ref: "tool:mf9:full",
    });
    for (const n of [1, 2, 3]) {
      addFix(board, {
        title: `webpack sass loader issue ${n}`,
        fix: `Adjust loader plugin ${n} option.`,
        source_ref: `tool:mf9:part-${n}`,
      });
    }
    for (let i = 0; i < 3; i++) {
      outcomes.recordRecall({ botId: `b${i}`, threadId: `t-m-${i}`, postIds: [full.id], errorSig: full.error_sig });
      outcomes.observeError(`b${i}`, `t-m-${i}`, full.error_sig, [full.id]);
    }
    const ranked = board.search({ query: "webpack sass loader resolve alias error", solvedOnly: true, withoutRoom: true, limit: 3 });
    expect(ranked[0]?.id).toBe(full.id);
    await outcomes.flush();
  });
});

describe("Should-fix 3: revision-scoped scores survive reload, unfinished windows restore, and overflow expires explicitly", () => {
  it("keeps edited post score at 0 after reload, restores unfinished windows across restart, and logs expired on 17th open recall", async () => {
    let clock = 1_766_000_000_000;
    const { root, board } = makeBoard("sf3");
    const post = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:sf3:1" });
    const outcomes1 = createForumOutcomes({ dir: root, board, now: () => clock });

    // Miss on post (-1), then edit its fix and reload outcomes -> score must stay 0!
    outcomes1.recordRecall({ botId: "ada", threadId: "t-edit", postIds: [post.id], errorSig: post.error_sig });
    outcomes1.observeError("ada", "t-edit", post.error_sig);
    await outcomes1.flush();
    expect(outcomes1.score(board.get(post.id)!)).toBe(-1);

    board.solve(post.id, "Completely rewritten new fix text that must start with neutral score.");
    expect(outcomes1.score(board.get(post.id)!)).toBe(0);
    const reloadedAfterEdit = createForumOutcomes({ dir: root, board, now: () => clock });
    await reloadedAfterEdit.ready();
    expect(reloadedAfterEdit.score(board.get(post.id)!)).toBe(0);

    // Unfinished window persists across restart and resolves after remaining turns.
    const post2 = addFix(board, { title: "TS2307 module not found", fix: "Rebuild workspace dist packages.", source_ref: "tool:sf3:2" });
    const restartId = reloadedAfterEdit.recordRecall({ botId: "carbon", threadId: "t-restart", postIds: [post2.id], errorSig: post2.error_sig, triedPostIds: [post2.id] });
    reloadedAfterEdit.turnEnded("t-restart", true); // 1 of 3 turns done before restart
    await reloadedAfterEdit.flush();

    const afterRestart = createForumOutcomes({ dir: root, board, now: () => clock });
    await afterRestart.ready();
    afterRestart.turnEnded("t-restart", true);
    await afterRestart.flush();
    expect(readForumOutcomeRows(root).filter((r) => r.id === restartId).map((r) => r.kind)).toEqual(["recall"]);
    afterRestart.turnEnded("t-restart", true);
    await afterRestart.flush();
    expect(readForumOutcomeRows(root).filter((r) => r.id === restartId).map((r) => r.kind)).toEqual(["recall", "expired"]);

    // 17th open recall on one thread explicitly logs "expired" for the displaced 1st recall.
    const firstId = afterRestart.recordRecall({ botId: "ada", threadId: "t-overflow", postIds: [post2.id], errorSig: errorSig("overflow err 0") });
    for (let i = 1; i <= 16; i++) {
      afterRestart.recordRecall({ botId: "ada", threadId: "t-overflow", postIds: [post2.id], errorSig: errorSig(`overflow err alpha${i}`) });
    }
    await afterRestart.flush();
    const rows = readForumOutcomeRows(root);
    expect(rows.some((r) => r.id === firstId && r.kind === "expired")).toBe(true);
  });
});

describe("Should-fix 4: forum-holds.ndjson and forum-outcomes.ndjson never disagree on recall outcomes", () => {
  it("keeps recall scoring solely in SIM while still preventing double-holding a matching blocker call", async () => {
    const { root, board } = makeBoard("sf4");
    const post = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:sf4:1" });
    const holds: ForumHold[] = [];
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({
      board,
      projectOf: () => "wink",
      room: () => false,
      held: (hold) => holds.push(hold),
      onRecallMissed: (miss) => outcomes.observeMissed(miss.botId, miss.threadId, miss.postIds),
    });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls, outcomes });

    // Recall + error returns + calls.turnEnded(true): holds must NOT log helped while SIM logs missed.
    recall.take("ada", "t-sync", ERROR_QUERY);
    recall.accepted("ada", "t-sync");
    outcomes.observeError("ada", "t-sync", errorSig(ERROR_QUERY), [post.id]);
    calls.turnEnded("t-sync");
    await outcomes.flush();

    expect(holds).toEqual([]);
    expect(readForumOutcomeRows(root).map((r) => r.kind)).toEqual(["recall", "missed"]);

    // Recall followed by matching engine blocker: blocker calls immediately (not held twice) and SIM records missed.
    recall.take("carbon", "t-call", ERROR_QUERY);
    recall.accepted("carbon", "t-call");
    const blocker = { kind: "engine" as const, note: TITLE };
    expect(calls.hold("carbon", "t-call", [], [blocker])).toEqual({ blockers: [blocker], notice: "" });
    calls.turnEnded("t-call");
    await outcomes.flush();
    expect(holds).toEqual([]);
    expect(readForumOutcomeRows(root).filter((r) => r.botId === "carbon").map((r) => r.kind)).toEqual(["recall", "missed"]);
  });
});

describe("Should-fix 5: outcome summary selects recalls by date and joins outcomes by recall ID", () => {
  it("never reports helped > recalls and lists out-of-window or rotation-orphaned outcomes under unmatched", () => {
    const summary = summarizeForumOutcomes(
      [
        // Recall before window, helped inside window -> must NOT count in helped (goes to unmatched).
        { at: 1_000, kind: "recall", id: "r-old", botId: "ada", postIds: ["p1"], errorSig: "s1" },
        { at: 5_000, kind: "helped", id: "r-old", botId: "ada", postIds: ["p1"], errorSig: "s1" },
        // Rotation-orphaned miss inside window (no recall row at all) -> goes to unmatched.
        { at: 5_500, kind: "missed", id: "r-rotated", botId: "ada", postIds: ["p1"], errorSig: "s1" },
        // In-window recall + helped -> counted normally.
        { at: 6_000, kind: "recall", id: "r-in", botId: "carbon", postIds: ["p1", "p2"], errorSig: "s2" },
        { at: 7_000, kind: "helped", id: "r-in", botId: "carbon", postIds: ["p1"], errorSig: "s2" },
      ],
      { sinceMs: 4_000 },
    );

    expect(summary.recalls).toBe(1);
    expect(summary.helped).toBe(1);
    expect(summary.missed).toBe(0);
    expect(summary.pending).toBe(0);
    expect(summary.helped).toBeLessThanOrEqual(summary.recalls);
    expect(summary.unmatched).toEqual({ helped: 1, missed: 1, expired: 0 });
    for (const post of summary.topPosts) {
      expect(post.helped).toBeLessThanOrEqual(post.recalls);
    }
  });
});

describe("Nit 1: forum-outcomes-summary CLI handles --json before the path and prints the selected file in JSON", () => {
  it("reads the explicit path when --json precedes it and includes file in JSON output", () => {
    const { root, board } = makeBoard("nit1");
    const post = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:nit1:1" });
    writeFileSync(
      join(root, FORUM_OUTCOMES_FILE),
      [
        { at: 1_766_000_000_000, kind: "recall", id: "rn1", botId: "ada", postIds: [post.id], errorSig: post.error_sig },
        { at: 1_766_000_005_000, kind: "helped", id: "rn1", botId: "ada", postIds: [post.id], errorSig: post.error_sig },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

    const run = spawnSync(process.execPath, [SUMMARY_SCRIPT_PATH, "--json", root], { windowsHide: true, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const parsed = JSON.parse(run.stdout) as { file: string; recalls: number; helped: number; missed: number };
    expect(parsed).toMatchObject({ file: root, recalls: 1, helped: 1, missed: 0 });
  });
});

describe("Must-fix 11: recall stays under 20 ms on cold restart and huge pastes, searches once per error, and queues writes after releasing the bot", () => {
  it("hydrates 48k outcome rows in the background, bounds 25k-char 3,000-word pastes under 20 ms, runs <=1 search per error, and queues disk writes off the hot path", async () => {
    const root = makeTempRoot("forum-fix-mf11-");
    const dir = join(root, BOARD_DIR);
    let scoreFn: ((post: BoardPost) => number) | undefined;
    const board = createBoard({ dir, pcId: () => "home", outcomeScore: (post) => scoreFn?.(post) ?? 0 });
    const target = addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:mf11:target" });
    for (let i = 0; i < 499; i++) {
      addFix(board, {
        author_bot_id: `bot-${i % 8}`,
        title: `Error code E${2000 + i}: component beta${i} failed on task ${i}`,
        fix: `Reset beta${i} cache and restart worker ${i}.`,
        source_ref: `tool:mf11:${i}`,
      });
    }
    // Warm board word-set cache (like the live server).
    board.search({ query: "warm" });

    // Seed 48,000 outcome rows across .1 and current file (24k each), including 2 missed rows for target.
    const rev = boardPostContentRevision(target);
    const filler = JSON.stringify({
      at: 1_766_000_000_000,
      kind: "helped",
      id: "rfiller",
      botId: "ada",
      postIds: ["p000000000000000000000000"],
      errorSig: "0123456789abcdef",
      postRevs: { p000000000000000000000000: "fedcba9876543210" },
    });
    const targetRow = (id: string) =>
      JSON.stringify({
        at: 1_766_000_000_001,
        kind: "missed",
        id,
        botId: "ada",
        postIds: [target.id],
        errorSig: target.error_sig,
        postRevs: { [target.id]: rev },
      });
    const halfChunk = `${Array.from({ length: 24_000 }, () => filler).join("\n")}\n`;
    writeFileSync(join(root, `${FORUM_OUTCOMES_FILE}.1`), `${halfChunk}${targetRow("rt1")}\n`);
    writeFileSync(join(root, FORUM_OUTCOMES_FILE), `${halfChunk}${targetRow("rt2")}\n`);

    // 1. Cold restart: first recall.take() with 48k outcome rows on disk must stay well under 20 ms!
    const outcomes = createForumOutcomes({ dir: root, board });
    scoreFn = outcomes.score;
    const calls = createBoardCalls({ board, projectOf: () => "wink", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "wink", room: () => false, calls, outcomes });

    const coldStart = performance.now();
    const coldLines = recall.take("ada", "t-cold", ERROR_QUERY);
    const coldMs = performance.now() - coldStart;
    expect(coldLines.join("\n")).toContain(target.id);
    expect(coldMs).toBeLessThan(20);

    // Background hydration finishes cleanly and exposes the exact hydrated score.
    await outcomes.ready();
    expect(outcomes.score(target)).toBe(-2);

    // 2. Huge 25,889-char paste with 3,000 distinct words stays well under 20 ms and still matches the error!
    const noiseWords = Array.from({ length: 3_000 }, (_, i) => `wordtok${i}`).join(" ");
    const hugePaste = `${TITLE} ${noiseWords} ${ERROR_QUERY}`;
    expect(hugePaste.length).toBeGreaterThan(25_000);
    const pasteStart = performance.now();
    const pasteLines = recall.take("carbon", "t-paste", hugePaste);
    const pasteMs = performance.now() - pasteStart;
    expect(pasteMs).toBeLessThan(20);
    expect(pasteLines.join("\n")).toContain(target.id);

    // 3. Single search per failed tool error (never two!).
    const searchSpy = vi.spyOn(board, "search");
    const watcherWithInline = createForumTurnWatcher({
      board,
      recall,
      outcomes,
      projectOf: () => "wink",
      room: () => false,
      attachToolHint: async (_botId, _threadId, _text, onTaken) => {
        onTaken(true);
        return true;
      },
    });
    watcherWithInline.turnStarted("ada", "t-one-search", "turn-s1");
    watcherWithInline.toolStarted("t-one-search", "s1", "Bash", "pnpm install", "turn-s1");
    await watcherWithInline.toolCompleted(
      "ada",
      "t-one-search",
      "s1",
      false,
      "pnpm install failed",
      { input: "pnpm install", output: ["EPERM: operation not permitted on node_modules"] },
      undefined,
      "sess-s1",
      { turnId: "turn-s1" },
    );
    expect(searchSpy.mock.calls.length).toBeLessThanOrEqual(1);
    searchSpy.mockRestore();

    // 4. Accepted hint and turn-end writes are queued off the hot path (not written synchronously before return),
    // and server/index.ts releases the bot before running finishForumTurn.
    const freshRoot = makeTempRoot("forum-fix-mf11-q-");
    const freshBoard = createBoard({ dir: join(freshRoot, BOARD_DIR), pcId: () => "home" });
    const freshPost = addFix(freshBoard, { title: TITLE, fix: FIX, source_ref: "tool:mf11:q" });
    const freshOutcomes = createForumOutcomes({ dir: freshRoot, board: freshBoard });
    const freshCalls = createBoardCalls({ board: freshBoard, projectOf: () => "wink", room: () => false });
    const freshRecall = createBoardRecall({ on: () => true, board: freshBoard, projectOf: () => "wink", room: () => false, calls: freshCalls, outcomes: freshOutcomes });
    freshRecall.take("ada", "t-q", ERROR_QUERY);
    freshRecall.accepted("ada", "t-q");
    // Immediately after accepted(), the NDJSON file has not blocked synchronously yet.
    expect(existsSync(join(freshRoot, FORUM_OUTCOMES_FILE))).toBe(false);
    await freshOutcomes.flush();
    expect(existsSync(join(freshRoot, FORUM_OUTCOMES_FILE))).toBe(true);
    expect(readForumOutcomeRows(freshRoot)[0]?.postIds).toEqual([freshPost.id]);

    const indexSrc = readFileSync(SERVER_INDEX_PATH, "utf8");
    const detachIdx = indexSrc.indexOf("const finishForumTurn = forumTurnWatcher.detachTurnCompleted");
    const clearIdx = indexSrc.indexOf("clearSendRunning(bot.id);", detachIdx);
    const finishIdx = indexSrc.indexOf("finishForumTurn();", detachIdx);
    expect(detachIdx).toBeGreaterThan(0);
    expect(clearIdx).toBeGreaterThan(detachIdx);
    expect(finishIdx).toBeGreaterThan(clearIdx);
  });
});

function sliceServerIndex(from: string, to: string, startAt = 0): string {
  const src = readFileSync(SERVER_INDEX_PATH, "utf8").replace(/\r\n/g, "\n");
  const start = src.indexOf(from, startAt);
  const end = src.indexOf(to, start + from.length);
  if (start < 0 || end < start) throw new Error(`Missing index.ts section: ${from} -> ${to}`);
  return src.slice(start, end);
}

function compileForumServerHarness(opts: {
  store: Store;
  registry: TurnRegistry;
  guestRoomTurn?: (botId: string, threadId: string) => boolean;
  readOnlyRoomTurn?: (botId: string, threadId: string) => boolean;
  joinedRoomThreads?: Set<string>;
}) {
  const forumAccessSrc = sliceServerIndex("const forumTurnAccess =", "\nconst pendingForumHoldLines");
  const runDelegatedSrc = sliceServerIndex(
    "const runDelegatedTurn:",
    '\nbus.subscribe((event: RuntimeEvent) => {\n  if (event.type !== "turn.completed") return;',
  );
  const prepareLine = sliceServerIndex(
    "      registration = turnRegistry.prepare(",
    "\n      const started = await dispatchAdapterTurn(",
  );
  const replacedSrc = sliceServerIndex(
    "const replacedCompletions = new WeakSet<RuntimeEvent>();",
    "\n  const room = roomReplies.get(event.threadId);",
  );
  const completedCleanupSrc = sliceServerIndex(
    'bus.subscribe((event: RuntimeEvent) => {\n  if (event.type !== "turn.completed") return;',
    "\n  if (replacedCompletions.has(event)) return;",
  );

  const code = `
function build(scope) {
  with (scope) {
    const subscribers = [];
    const bus = { subscribe: (fn) => subscribers.push(fn) };
    ${forumAccessSrc}
    ${runDelegatedSrc}
    ${replacedSrc}
    });
    ${completedCleanupSrc}
    });
    function prepareTurn(bot, threadId, commsDepth, turnOpts, turnRootId = null) {
      let registration;
      const opts = turnOpts;
      const rootId = turnRootId;
      const text = "";
      const integrations = {};
      const importOpen = false;
      const verifyDoc = { fixTurn: () => undefined };
      const webhook = false;
      const isUnattended = () => false;
      const turnStartedByUser = () => commsDepth === 0;
      ${prepareLine}
      return registration;
    }
    return {
      forumTurnAccess,
      forumTurnBlocked,
      callerForumScope,
      runDelegatedTurn,
      prepareTurn,
      emit(event) {
        for (const fn of subscribers) fn(event);
      },
    };
  }
}
return build;
`;
  const transpiled = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText;
  const build = new Function(transpiled)() as (scope: Record<string, unknown>) => {
    forumTurnAccess(threadId: string, botId?: string): { blocked: boolean; toolTurn: roomGuards.ForumToolTurn };
    forumTurnBlocked(threadId: string): boolean;
    callerForumScope(botId: string, threadId: string): roomGuards.ForumPeerScope;
    runDelegatedTurn: Parameters<typeof drainDelegations>[3];
    prepareTurn(bot: { id: string }, threadId: string, commsDepth: number, turnOpts?: Record<string, unknown>, turnRootId?: string | null): unknown;
    emit(event: Record<string, unknown>): void;
  };

  const peerTurnForum = new Map<string, roomGuards.PeerForumContext>();
  const peerTurnSource = new Map<string, string>();
  const interruptedTurnIds = new Set<string>();
  const turnInterruptedAt = new Map<string, number>();
  const turnDispatchedAt = new Map<string, number>();
  const turnStartClaims = new Map<string, string>();
  const startedTurns: Array<{ botId: string; text: string; opts?: Record<string, unknown> }> = [];

  const harness = build({
    ...roomGuards,
    store: opts.store,
    turnRegistry: opts.registry,
    peerTurnForum,
    peerTurnSource,
    interruptedTurnIds,
    turnInterruptedAt,
    turnDispatchedAt,
    turnStartClaims,
    joinedRoomThreads: opts.joinedRoomThreads ?? new Set<string>(),
    guestRoomTurn: opts.guestRoomTurn ?? (() => false),
    guestStartedTurn: opts.guestRoomTurn ?? (() => false),
    readOnlyRoomTurn: opts.readOnlyRoomTurn ?? (() => false),
    findDelegationReceipt: () => undefined,
    updateReceipt: () => {},
    watchDelegatedTurn: (_threadId: string, watched: { sourceThreadId: string }) => {
      peerTurnSource.set(_threadId, watched.sourceThreadId);
    },
    peerReplies: { start: () => ({ release() {} }) },
    finalizeDelegationWatch: () => true,
    failUnwatchedDelegation: () => false,
    commsBus: { store: opts.store, broadcast: () => {} },
    peerAttribution: () => ({}),
    settlePeerUserReplies: () => {},
    roomReplies: { room: (id: string) => id },
    settledGroupSpeakers: new Map<string, string>(),
    resumedLine: () => undefined,
    settleMail: () => false,
    paneWake: { noteArrived() {} },
    importGate: { settled() {} },
    usageBoard: { turnSettled() {} },
    startTurn: async (botId: string, text: string, startOpts?: Record<string, unknown>) => {
      startedTurns.push({ botId, text, opts: startOpts });
    },
  });

  return {
    ...harness,
    peerTurnForum,
    peerTurnSource,
    interruptedTurnIds,
    turnInterruptedAt,
    turnDispatchedAt,
    turnStartClaims,
    startedTurns,
  };
}

describe("Review Finding 1: unknown peer scope stays closed across ask_bot and delegate_bot", () => {
  it("passes a closed Forum scope on the next hop for pre-update queued delegations and no-entry peer turns", async () => {
    _resetPending();
    _resetCommsRoots();
    const store = new Store(() => ({ instanceId: "claudeAgent", model: "sonnet" }));
    const roomBot = store.patchBot(
      store.createBot({ name: "RoomBot", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false }).id,
      { approvePeerComms: false },
    )!;
    const botA = store.patchBot(
      store.createBot({ name: "BotA", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false }).id,
      { approvePeerComms: false },
    )!;
    const botB = store.createBot({ name: "BotB", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false });
    const group = store.createGroup("Hosted Room", [roomBot.id]);
    const hosted = store.patchGroup(group.id, { hosted: { roomId: "rm-f1" } })!;

    const harness = compileForumServerHarness({
      store,
      registry: turnRegistry,
      guestRoomTurn: (_botId, threadId) => threadId === hosted.threadId,
    });

    // Simulate a delegation queued from the hosted room BEFORE this update (saved JSON has no forumScope).
    const bus = { store, broadcast: () => {} };
    const queued = queueDelegation(bus, roomBot, { toBotId: botA.id, message: "Investigate deploy issue", depth: 0 }, 2, hosted.threadId, { approved: true });
    expect(queued.result).toBe("ok");
    const delegationsPath = join(DATA_DIR, "delegations.json");
    const saved = JSON.parse(readFileSync(delegationsPath, "utf8")) as Record<string, Array<Record<string, unknown>>>;
    for (const items of Object.values(saved)) {
      for (const item of items) delete item.forumScope;
    }
    writeFileSync(delegationsPath, JSON.stringify(saved));
    _loadPending();

    drainDelegations(bus, bus, hosted.threadId, harness.runDelegatedTurn, roomBot.id);
    expect(harness.startedTurns).toHaveLength(1);
    const startOpts = harness.startedTurns[0]!.opts;

    // Bot A starts running that delegated turn with unknown Forum scope.
    const rootId = rootForStart(hosted.threadId, { kind: "human", messageKey: "m-f1" });
    harness.prepareTurn(botA, botA.threadId, Number(startOpts?.commsDepth ?? 1), startOpts, rootId);
    turnRegistry.started("turn-a-preupdate", botA.threadId);
    expect(harness.forumTurnAccess(botA.threadId, botA.id)).toEqual({ blocked: true, toolTurn: "skip" });

    // Bot A calls ask_bot and delegate_bot to Bot B (allowing a 2nd hop to verify scope propagation).
    const askedPeers: Array<Record<string, unknown>> = [];
    const routes = createInternalRoutes({
      readOnlyTurn: () => false,
      forumScope: harness.callerForumScope,
      store,
      commsBus: bus,
      approvalBus: bus,
      MAX_COMMS_DEPTH: 2,
      checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
      checkedGroupResponder: () => ({ kind: "everyone" }),
      createdBotSelection: (chief: Record<string, unknown>) => ({ ok: true, selection: { ...chief } }),
      connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId),
      delegationWatch: new Map(),
      askBotAndWait: async (_to: string, _msg: string, _depth: number, _from: unknown, peer?: Record<string, unknown>) => {
        askedPeers.push(peer ?? {});
        return { text: "ok", replied: true };
      },
      resolveCommsCaller: () => ({ botId: botA.id, threadId: botA.threadId }),
    } as unknown as Parameters<typeof createInternalRoutes>[0]);

    const askRes = await callRoute(routes.askBot, { toBotId: botB.id, message: "Look up our internal build fix" });
    expect(askRes.status).toBe(200);
    expect(askedPeers).toHaveLength(1);
    const askScope = askedPeers[0]!.forumScope as roomGuards.ForumPeerScope | undefined;
    expect(askScope).not.toBe("private");

    await callRoute(routes.delegateBot, { toBotId: botB.id, message: "Follow up on build fix" });
    const drainedScopes: Array<roomGuards.ForumPeerScope | undefined> = [];
    drainDelegations(bus, bus, botA.threadId, (...args) => {
      drainedScopes.push(args[11]);
    }, botA.id);
    expect(drainedScopes).toHaveLength(1);
    expect(drainedScopes[0]).not.toBe("private");

    // On Bot B, the forwarded scope must block automatic recall and prevent board_search from leaking private posts.
    const { board } = makeBoard("f1");
    addFix(board, { title: TITLE, fix: FIX, source_ref: "tool:priv:f1" });
    const botBAccess = resolveForumTurnAccess({
      threadId: botB.threadId,
      shared: false,
      guest: false,
      readOnly: false,
      peerTurn: true,
      peer: { scope: askScope, sourceThreadId: botA.threadId },
    });
    expect(botBAccess.blocked).toBe(true);
    const botBRoutes = createBoardRoutes({
      board,
      caller: () => ({ botId: botB.id, threadId: botB.threadId }),
      known: () => true,
      projectOf: () => "",
      roomTurn: () => botBAccess.toolTurn,
    });
    expect((await callRoute(botBRoutes.search, { query: TITLE })).body.count).toBe(0);
    expect((await callRoute(botBRoutes.post, { kind: "tip", title: "Tip", body: "Body" })).status).toBe(403);

    // A peer turn with NO peerTurnForum entry at all must also pass a closed scope (never "private").
    harness.peerTurnForum.clear();
    harness.peerTurnSource.clear();
    turnRegistry.settle("turn-a-preupdate");
    turnRegistry.start("turn-a-noentry", { botId: botA.id, threadId: botA.threadId, owner: "peer", depth: 1 });
    expect(harness.callerForumScope(botA.id, botA.threadId)).not.toBe("private");

    // An ordinary owner turn on Bot A's own thread still gets "private".
    turnRegistry.settle("turn-a-noentry");
    turnRegistry.start("turn-a-owner", { botId: botA.id, threadId: botA.threadId, owner: "user", depth: 0 });
    expect(harness.callerForumScope(botA.id, botA.threadId)).toBe("private");

    turnRegistry.settle("turn-a-owner");
    _resetPending();
  });
});

describe("Review Finding 2: a room's Forum scope on a bot's own thread ends with the turn that set it", () => {
  it("restores private Forum scope on the owner's next turn after Stop/replace even when the peer turn's completion is replaced", async () => {
    const store = new Store(() => ({ instanceId: "claudeAgent", model: "sonnet" }));
    const roomBot = store.createBot({ name: "RoomBot", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false });
    const botA = store.createBot({ name: "BotA", modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }, { seedMessages: false });
    const group = store.createGroup("Hosted Room", [roomBot.id]);
    const hosted = store.patchGroup(group.id, { hosted: { roomId: "rm-f2" } })!;
    const registry = new TurnRegistry();
    const harness = compileForumServerHarness({ store, registry });

    const { board } = makeBoard("f2");
    const boardRoutes = createBoardRoutes({
      board,
      caller: (header) => (header === "Bearer room" ? { botId: roomBot.id, threadId: hosted.threadId } : { botId: botA.id, threadId: botA.threadId }),
      known: () => true,
      projectOf: () => "",
      roomTurn: ({ botId, threadId }) => harness.forumTurnAccess(threadId, botId).toolTurn,
    });
    const callAs = async (token: string, route: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>, body: unknown) => {
      let status = 0;
      let reply = "";
      const res = { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end(text: string) { reply = text; } } as unknown as ServerResponse;
      const req = new EventEmitter() as IncomingMessage;
      req.headers = { authorization: `Bearer ${token}` };
      const pending = route(req, res);
      req.emit("data", JSON.stringify(body));
      req.emit("end");
      await pending;
      return { status, body: JSON.parse(reply || "{}") as Record<string, unknown> };
    };

    // 1. Hosted room dispatches a peer turn onto Bot A's private thread.
    harness.runDelegatedTurn(botA.id, "Guest request", 1, hosted.threadId, undefined, "task-f2", roomBot.id, "Guest request", undefined, false, false, "guest");
    const peerOpts = harness.startedTurns[0]!.opts;
    harness.turnDispatchedAt.set(botA.threadId, 10);
    harness.prepareTurn(botA, botA.threadId, 1, peerOpts);
    registry.started("peer-turn-1", botA.threadId);
    expect(harness.forumTurnAccess(botA.threadId, botA.id)).toEqual({
      blocked: true,
      toolTurn: { kind: "room", roomThread: hosted.threadId },
    });

    // 2. Owner presses Stop on Bot A's chat. While stopping (no replacement yet), the interrupted peer turn stays fenced.
    harness.interruptedTurnIds.add("peer-turn-1");
    harness.turnInterruptedAt.set(botA.threadId, 20);
    expect(harness.forumTurnAccess(botA.threadId, botA.id).blocked).toBe(true);

    // 3. Owner's own message ("check my tax-folder script instead") dispatches BEFORE the late completion arrives.
    harness.turnStartClaims.set(botA.id, botA.threadId);
    const claimAccess = harness.forumTurnAccess(botA.threadId, botA.id);
    harness.turnDispatchedAt.set(botA.threadId, 30);
    harness.prepareTurn(botA, botA.threadId, 0, undefined);
    harness.turnStartClaims.delete(botA.id);
    const preparedAccess = harness.forumTurnAccess(botA.threadId, botA.id);
    registry.started("owner-turn-2", botA.threadId);

    // 4. Late completion for the stopped peer turn arrives and counts as a replaced completion.
    harness.emit({ type: "turn.completed", threadId: botA.threadId, turnId: "peer-turn-1", ok: false, stopReason: "interrupted" });

    // 5. During the owner's private turn, board_post must write a private post, NOT into the hosted room's Forum.
    const posted = await callAs("owner", boardRoutes.post, {
      kind: "fix",
      title: "Tax-folder script CSV export fix",
      body: "Private tax-folder script fix for owner accounting.",
    });
    expect(posted.status).toBe(200);
    const created = board.get(String(posted.body.id))!;
    expect(fromRoom(created)).toBe(false);
    expect(created.source_ref.startsWith("tool:")).toBe(true);
    expect(harness.forumTurnAccess(botA.threadId, botA.id)).toEqual({ blocked: false, toolTurn: null });
    expect(claimAccess).toEqual({ blocked: false, toolTurn: null });
    expect(preparedAccess).toEqual({ blocked: false, toolTurn: null });

    // Room R's bots must NOT see the owner's private tax-folder fix.
    const roomSearch = await callAs("room", boardRoutes.search, { query: "Tax-folder script CSV export fix" });
    expect(roomSearch.body.count).toBe(0);
    expect(String(roomSearch.body.text)).not.toContain(created.id);
  });
});

describe("Review Finding 3: session.started uses cursorKey so new chats never duplicate hints or drop pre-session errors", () => {
  it("promotes shown marks and pre-session unresolved errors with cursorKey(event.sessionId)", async () => {
    const sessionStartedBody = sliceServerIndex('    case "session.started":', "\n      break;").replace('case "session.started":', "");
    const onSessionStarted = new Function(
      "scope",
      `with (scope) { ${ts.transpileModule(sessionStartedBody, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText} }`,
    ) as (scope: Record<string, unknown>) => void;

    const { root, board } = makeBoard("f3");
    const errTitle = "pnpm install fails with ERR_PNPM_OUTDATED_LOCKFILE";
    const posts = [1, 2, 3].map((n) =>
      addFix(board, {
        author_bot_id: `bot-${n}`,
        title: `${errTitle} case ${n}`,
        fix: `Run pnpm install --no-frozen-lockfile variant ${n} to refresh the workspace lockfile.`,
        source_ref: `tool:f3:${n}`,
      }),
    );
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });
    const store = new Store(() => ({ instanceId: "claude", model: "sonnet" }));

    // 1. Fresh chat opening hint carries P1-P3 under cursorKey(undefined) === "".
    const bot1 = store.createBot({ name: "FreshBot", modelSelection: { instanceId: "claude", model: "sonnet" } }, { seedMessages: false });
    const opening = recall.take(bot1.id, bot1.threadId, errTitle, cursorKey(undefined));
    expect(opening).toHaveLength(1);
    for (const p of posts) expect(opening[0]).toContain(p.id);
    recall.accepted(bot1.id, bot1.threadId);

    // Provider announces its session ("abc") through the real session.started handler.
    onSessionStarted({
      replyHistory: { driven() {} },
      bot: bot1,
      event: { type: "session.started", threadId: bot1.threadId, sessionId: "abc", providerInstanceId: "claude" },
      staleTurnEvent: () => false,
      store,
      boardRecall: recall,
      cursorKey,
      turnSeeds: new Map(),
      accounts: new Map(),
      systemSeeds: new Map(),
    });
    const cursor1 = store.taskByThread(bot1.id, bot1.threadId)?.resumeCursors["claude"];
    expect(cursor1).toBe("abc");
    recall.settled(bot1.id, bot1.threadId, cursorKey(cursor1));

    // Next turn in the same session passes cursorKey("abc") -> P1-P3 must NOT be sent again, and only 1 recall row exists.
    const secondTurn = recall.take(bot1.id, bot1.threadId, `still ${errTitle}`, cursorKey(cursor1));
    expect(secondTurn).toEqual([]);
    await outcomes.flush();
    expect(readForumOutcomeRows(root).filter((r) => r.kind === "recall" && r.botId === bot1.id)).toHaveLength(1);

    // 2. Error saved BEFORE session.started arrived ("") must be preserved for the next turn's retry under cursorKey("xyz").
    const bot2 = store.createBot({ name: "RetryBot", modelSelection: { instanceId: "claude", model: "sonnet" } }, { seedMessages: false });
    recall.rememberUnresolvedError(bot2.id, bot2.threadId, errTitle, cursorKey(undefined));
    onSessionStarted({
      replyHistory: { driven() {} },
      bot: bot2,
      event: { type: "session.started", threadId: bot2.threadId, sessionId: "xyz", providerInstanceId: "claude" },
      staleTurnEvent: () => false,
      store,
      boardRecall: recall,
      cursorKey,
      turnSeeds: new Map(),
      accounts: new Map(),
      systemSeeds: new Map(),
    });
    const cursor2 = store.taskByThread(bot2.id, bot2.threadId)?.resumeCursors["claude"];
    expect(cursor2).toBe("xyz");
    recall.settled(bot2.id, bot2.threadId, cursorKey(cursor2));

    const retry = recall.take(bot2.id, bot2.threadId, "try again", cursorKey(cursor2));
    expect(retry).toHaveLength(1);
    expect(retry[0]).toContain(posts[0]!.id);
  });
});

describe("Review Finding 4: SIM counts a recalled fix as tried only when a later successful step matches the fix itself", () => {
  it("leaves unused fixes untried when the bot ignores the fix, edits something else, or retries the failing command", async () => {
    const { root, board } = makeBoard("f4");
    const outcomes = createForumOutcomes({ dir: root, board });
    const calls = createBoardCalls({ board, projectOf: () => "", room: () => false });
    const recall = createBoardRecall({ on: () => true, board, projectOf: () => "", room: () => false, calls, outcomes });
    const watcher = createForumTurnWatcher({ board, recall, outcomes, projectOf: () => "", room: () => false });
    const tried = () => {
      const open: Array<{ triedPostIds: string[] }> = JSON.parse(readFileSync(join(root, "forum-outcomes-active.json"), "utf8"));
      return open.flatMap((item) => item.triedPostIds);
    };

    const pRelink = addFix(board, {
      author_bot_id: "scout",
      title: "TS2307 cannot find module after moving packages",
      fix: "run pnpm install at the repo root to relink workspace packages",
      source_ref: "tool:f4:relink",
    });

    // 1. Exact review scenario: bot ignores pRelink, edits tsconfig.json path alias, and runs `pnpm build` successfully.
    const query = "pnpm build fails with TS2307 Cannot find module '@acme/ui'";
    const opening = recall.take("ada", "t-ignore", query, "s1");
    expect(opening.join("\n")).toContain(pRelink.id);
    recall.accepted("ada", "t-ignore");

    watcher.turnStarted("ada", "t-ignore", "turn-1");
    watcher.toolStarted("t-ignore", "e1", "Edit", "packages/app/tsconfig.json", "turn-1");
    await watcher.toolCompleted(
      "ada",
      "t-ignore",
      "e1",
      true,
      "Edit packages/app/tsconfig.json",
      { input: 'packages/app/tsconfig.json paths "@acme/ui"', output: ["Updated tsconfig.json"] },
      undefined,
      "s1",
      { turnId: "turn-1" },
    );
    watcher.toolStarted("t-ignore", "b1", "Bash", "pnpm build", "turn-1");
    await watcher.toolCompleted(
      "ada",
      "t-ignore",
      "b1",
      true,
      "pnpm build passed",
      { input: "pnpm build", output: ["Built workspace packages at repo root"] },
      undefined,
      "s1",
      { turnId: "turn-1" },
    );
    watcher.turnCompleted("ada", "t-ignore", true, undefined, undefined, "turn-1");

    // Two more ordinary clean turns (Read, Grep, git status) must not mark the unused fix tried.
    for (const [idx, tool] of [
      ["turn-2", "Read", "packages/app/package.json"],
      ["turn-3", "Grep", "relink"],
    ] as const) {
      watcher.turnStarted("ada", "t-ignore", idx);
      watcher.toolStarted("t-ignore", `step-${idx}`, tool, `${tool} ${idx}`, idx);
      await watcher.toolCompleted("ada", "t-ignore", `step-${idx}`, true, `${tool} ok`, { input: idx }, undefined, "s1", { turnId: idx });
      watcher.turnCompleted("ada", "t-ignore", true, undefined, undefined, idx);
    }
    await outcomes.flush();

    expect(board.get(pRelink.id)!.helped_bot_ids).toEqual([]);
    expect(outcomes.score(board.get(pRelink.id)!)).toBe(0);
    expect(readForumOutcomeRows(root).filter((r) => r.botId === "ada").map((r) => r.kind)).toEqual(["recall", "expired"]);

    // 2. Self-clearing retry of the failing command (`pnpm install`) without applying the fix ("Close the dev server...") stays unscored.
    const pEperm = addFix(board, {
      author_bot_id: "scout",
      title: TITLE,
      fix: FIX,
      source_ref: "tool:f4:eperm",
    });
    expect(recall.take("nova", "t-retry-only", ERROR_QUERY, "s2").join("\n")).toContain(pEperm.id);
    recall.accepted("nova", "t-retry-only");
    watcher.turnStarted("nova", "t-retry-only", "r-1");
    watcher.toolStarted("t-retry-only", "c1", "Bash", "pnpm install", "r-1");
    await watcher.toolCompleted("nova", "t-retry-only", "c1", true, "pnpm install passed", { input: "pnpm install" }, undefined, "s2", { turnId: "r-1" });
    watcher.turnCompleted("nova", "t-retry-only", true, undefined, undefined, "r-1");
    watcher.turnStarted("nova", "t-retry-only", "r-2");
    watcher.turnCompleted("nova", "t-retry-only", true, undefined, undefined, "r-2");
    watcher.turnStarted("nova", "t-retry-only", "r-3");
    watcher.turnCompleted("nova", "t-retry-only", true, undefined, undefined, "r-3");
    await outcomes.flush();

    expect(board.get(pEperm.id)!.helped_bot_ids).toEqual([]);
    expect(readForumOutcomeRows(root).filter((r) => r.botId === "nova").map((r) => r.kind)).toEqual(["recall", "expired"]);

    // 3. Positive control: when the bot actually runs the remedy command (`pnpm install`), SIM counts the fix as tried; three quiet turns prove nothing and never vote.
    expect(recall.take("carbon", "t-used", query, "s3").join("\n")).toContain(pRelink.id);
    recall.accepted("carbon", "t-used");
    watcher.turnStarted("carbon", "t-used", "u-1");
    watcher.toolStarted("t-used", "u1", "Bash", "pnpm install", "u-1");
    await watcher.toolCompleted("carbon", "t-used", "u1", true, "pnpm install passed", { input: "pnpm install" }, undefined, "s3", { turnId: "u-1" });
    watcher.toolStarted("t-used", "u2", "Bash", "pnpm build", "u-1");
    await watcher.toolCompleted("carbon", "t-used", "u2", true, "pnpm build passed", { input: "pnpm build" }, undefined, "s3", { turnId: "u-1" });
    watcher.turnCompleted("carbon", "t-used", true, undefined, undefined, "u-1");
    await outcomes.flush();
    expect(tried()).toEqual([pRelink.id]);
    watcher.turnStarted("carbon", "t-used", "u-2");
    watcher.turnCompleted("carbon", "t-used", true, undefined, undefined, "u-2");
    watcher.turnStarted("carbon", "t-used", "u-3");
    watcher.turnCompleted("carbon", "t-used", true, undefined, undefined, "u-3");
    await outcomes.flush();

    expect(board.get(pRelink.id)!.helped_bot_ids).toEqual([]);
    expect(outcomes.score(board.get(pRelink.id)!)).toBe(0);
    expect(readForumOutcomeRows(root).filter((r) => r.botId === "carbon").map((r) => r.kind)).toEqual(["recall", "expired"]);

    // 4. Positive control for non-command distinctive fix token (sqlite busy_timeout pragma vs unrelated Edit).
    const pSqlite = addFix(board, {
      author_bot_id: "scout",
      title: "SQLITE_BUSY on WAL checkpoint during build",
      fix: "Set busy_timeout pragma before running the checkpoint.",
      source_ref: "tool:f4:sqlite",
    });
    expect(recall.take("wink", "t-sqlite-unused", "SQLITE_BUSY on WAL checkpoint during build", "s4").join("\n")).toContain(pSqlite.id);
    recall.accepted("wink", "t-sqlite-unused");
    watcher.turnStarted("wink", "t-sqlite-unused", "sq-1");
    watcher.toolStarted("t-sqlite-unused", "sq1", "Edit", "src/App.tsx", "sq-1");
    await watcher.toolCompleted("wink", "t-sqlite-unused", "sq1", true, "Edit src/App.tsx", { input: "src/App.tsx" }, undefined, "s4", { turnId: "sq-1" });
    watcher.turnCompleted("wink", "t-sqlite-unused", true, undefined, undefined, "sq-1");
    await outcomes.flush();
    expect(tried()).toEqual([]);
    watcher.turnStarted("wink", "t-sqlite-unused", "sq-2");
    watcher.turnCompleted("wink", "t-sqlite-unused", true, undefined, undefined, "sq-2");
    watcher.turnStarted("wink", "t-sqlite-unused", "sq-3");
    watcher.turnCompleted("wink", "t-sqlite-unused", true, undefined, undefined, "sq-3");
    await outcomes.flush();
    expect(board.get(pSqlite.id)!.helped_bot_ids).toEqual([]);

    expect(recall.take("wink2", "t-sqlite-used", "SQLITE_BUSY on WAL checkpoint during build", "s5").join("\n")).toContain(pSqlite.id);
    recall.accepted("wink2", "t-sqlite-used");
    watcher.turnStarted("wink2", "t-sqlite-used", "sq2-1");
    watcher.toolStarted("t-sqlite-used", "sq2-1", "Edit", "server/db.ts", "sq2-1");
    await watcher.toolCompleted("wink2", "t-sqlite-used", "sq2-1", true, "Edit server/db.ts", { input: "PRAGMA busy_timeout = 5000" }, undefined, "s5", { turnId: "sq2-1" });
    watcher.turnCompleted("wink2", "t-sqlite-used", true, undefined, undefined, "sq2-1");
    await outcomes.flush();
    expect(tried()).toEqual([pSqlite.id]);
    watcher.turnStarted("wink2", "t-sqlite-used", "sq2-2");
    watcher.turnCompleted("wink2", "t-sqlite-used", true, undefined, undefined, "sq2-2");
    watcher.turnStarted("wink2", "t-sqlite-used", "sq2-3");
    watcher.turnCompleted("wink2", "t-sqlite-used", true, undefined, undefined, "sq2-3");
    await outcomes.flush();
    expect(board.get(pSqlite.id)!.helped_bot_ids).toEqual([]);
  });
});
