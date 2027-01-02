import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { skipOtherBots } from "./delegation-context.ts";
import { appendRoomEntry, closeRoomsDb, createRoom } from "./rooms/db.ts";
import { endVisitorLink, makeVisitorLink } from "./rooms/visitors.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { removeTestData } from "./testing/test-home.ts";
import { turnAudience } from "./turn-audience.ts";

const SERVER_DIR = fileURLToPath(new URL(".", import.meta.url));

function walkTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === "testing" || name === "node_modules") continue;
      walkTs(full, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("turnAudience", () => {
  let roomId: string;
  const botId = "bot-chief";
  const threadId = "group-thread-1";
  const roomBots = () => new Set([botId, "bot-peer"]);
  const notShared = () => false;
  const isShared = () => true;

  beforeEach(() => {
    closeRoomsDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    roomId = createRoom("Client Room").id;
  });

  afterEach(() => {
    closeRoomsDb();
  });

  it("covers every hosted turn start with link closed, link open, and link closed again", () => {
    const hostLine = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Chief status" });
    const teammateLine = appendRoomEntry(roomId, { author: { kind: "person", id: "p-mina", name: "Mina" }, text: "@Chief status" });
    const guestLine = appendRoomEntry(roomId, { author: { kind: "person", id: `visitor-${"g".repeat(22)}`, name: "Guest" }, text: "@Chief help", typed: "" });
    const replyToGuest = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Chief answer them", replyToId: guestLine.id });
    const pressedCard = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "Option A", typed: "" });
    const botHop = appendRoomEntry(roomId, { author: { kind: "bot", id: "bot-peer", name: "Peer" }, text: "@Chief take over" });

    const run = (overrides: Partial<Parameters<typeof turnAudience>[0]> & { chat: Parameters<typeof turnAudience>[0]["chat"] }) =>
      turnAudience({
        botId,
        threadId,
        webhook: false,
        readOnly: false,
        guestStarted: false,
        inGroup: true,
        sharedBot: notShared,
        roomBots,
        ...overrides,
      });

    // Link closed: normal team roles, except a direct reply to a guest's line stays guest
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [hostLine.id], follows: [hostLine.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
    expect(run({ guestStarted: true, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "member", room: threadId } });
    expect(run({ guestStarted: true, sharedBot: isShared, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "shared", room: threadId } });
    expect(run({ guestStarted: true, readOnly: true, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "readOnly" } });
    expect(run({ webhook: true, chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ forGuests: false, scope: { role: "webhook" } });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ forGuests: false, scope: { role: "owner" } });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [pressedCard.id], follows: [pressedCard.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "owner" } });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [botHop.id], follows: [botHop.id], untyped: false } })).toMatchObject({ forGuests: false, scope: { role: "owner" } });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [replyToGuest.id], follows: [replyToGuest.id], untyped: false } })).toMatchObject({ answersGuest: true, forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });

    // Guest link open: member-typed lines keep full rights; every untyped/non-member start becomes guest or webhookGuest
    makeVisitorLink(roomId);
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [hostLine.id], follows: [hostLine.id], untyped: false } })).toMatchObject({ guestLinkOpen: true, forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
    expect(run({ guestStarted: true, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ guestLinkOpen: true, forGuests: false, scope: { role: "member", room: threadId } });
    expect(run({ guestStarted: true, sharedBot: isShared, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ guestLinkOpen: true, forGuests: false, scope: { role: "shared", room: threadId } });
    expect(run({ guestStarted: true, readOnly: true, chat: { kind: "hosted", roomId, askedLines: [teammateLine.id], follows: [teammateLine.id], untyped: false } })).toMatchObject({ guestLinkOpen: true, forGuests: false, scope: { role: "readOnly" } });
    expect(run({ webhook: true, chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ forGuests: true, scope: { role: "webhookGuest", room: threadId }, guestRoster: roomBots() });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [pressedCard.id], follows: [pressedCard.id], untyped: false } })).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [botHop.id], follows: [botHop.id], untyped: false } })).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [replyToGuest.id], follows: [replyToGuest.id], untyped: false } })).toMatchObject({ answersGuest: true, forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });

    // Guest link closed again: back to pre-link behavior, only a reply to a guest stays guest
    endVisitorLink(roomId);
    expect(run({ webhook: true, chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ guestLinkOpen: false, forGuests: false, scope: { role: "webhook" }, guestRoster: undefined });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true } })).toMatchObject({ guestLinkOpen: false, forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [pressedCard.id], follows: [pressedCard.id], untyped: false } })).toMatchObject({ guestLinkOpen: false, forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
    expect(run({ chat: { kind: "hosted", roomId, askedLines: [replyToGuest.id], follows: [replyToGuest.id], untyped: false } })).toMatchObject({ answersGuest: true, forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
  });

  it("keeps what a member typed the team's through every hand-on while a guest link is open", () => {
    const host = { kind: "host", id: "host", name: "Edward" } as const;
    const peer = { kind: "bot", id: "bot-peer", name: "Peer" } as const;
    const says = (author: Parameters<typeof appendRoomEntry>[1]["author"], text: string, extra: Partial<Parameters<typeof appendRoomEntry>[1]> = {}) => appendRoomEntry(roomId, { author, text, ...extra }).id;
    const typed = says(host, "@Peer status");
    const handed = says(peer, "@Chief take over", { turnRootId: typed, requestIds: [typed] });
    const handedTwice = says({ ...peer, id: "team-bot", owner: "p-mina" }, "@Chief finish it", { replyToId: handed, requestIds: [handed] });
    const readOnly = says(peer, "@Chief take over", { turnRootId: typed, requestIds: [] });
    const midTurn = says(peer, "@Chief take over", { turnRootId: typed });
    const both = says(peer, "@Chief take over", { replyToId: typed, requestIds: [typed, says({ kind: "person", id: "p-mina", name: "Mina" }, "@Peer and mine")] });
    const pressed = says(host, "Option A", { typed: "" });
    const afterPressed = says(peer, "@Chief take over", { turnRootId: pressed, requestIds: [pressed] });
    const woke = says(peer, "@Chief take over");
    // its bot's instruction is still the last typed line
    const afterWake = says(peer, "@Chief take over", { turnRootId: typed, requestIds: [woke] });
    const ownName = says(peer, "@Chief take over", { requestIds: [typed] });
    const mixed = says(peer, "@Chief take over", { replyToId: typed, requestIds: [typed, woke] });
    const visitor = says({ kind: "person", id: `visitor-${"g".repeat(22)}`, name: "Guest" }, "help", { typed: "" });
    const forGuest = says(host, "@Peer answer them", { replyToId: visitor });
    const afterGuest = says(peer, "@Chief take over", { turnRootId: forGuest, requestIds: [forGuest] });

    const run = (follows: string | undefined, overrides: Partial<Parameters<typeof turnAudience>[0]> = {}) =>
      turnAudience({ botId, threadId, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: notShared, roomBots, chat: { kind: "hosted", roomId, askedLines: [undefined], follows: [follows], untyped: false }, ...overrides });
    const team = { forGuests: true, scope: { role: "owner" }, guestRoster: undefined };
    const guest = { forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() };
    makeVisitorLink(roomId);
    for (const line of [typed, handed, handedTwice, readOnly, midTurn, both]) expect(run(line)).toMatchObject(team);
    expect(run(handed, { guestStarted: true })).toMatchObject({ scope: { role: "member", room: threadId }, guestRoster: undefined });
    expect(run(handed, { guestStarted: true, sharedBot: isShared })).toMatchObject({ scope: { role: "shared", room: threadId }, guestRoster: undefined });
    expect(run(handed, { guestStarted: true, readOnly: true })).toMatchObject({ scope: { role: "readOnly" }, guestRoster: undefined });
    // the second bot of a line, after the first one handed on, or after it took a reply to a guest along
    const second = (line: string) => run(line, { chat: { kind: "hosted", roomId, askedLines: [line], follows: [line], untyped: false, carriedAnswersGuest: true } });
    expect(second(typed)).toMatchObject({ forGuests: false, answersGuest: false, scope: { role: "owner" }, guestRoster: undefined });
    for (const line of [forGuest, handed, visitor]) expect(second(line)).toMatchObject({ ...guest, answersGuest: true });
    // the next account takes the line up again
    expect(run(typed, { chat: { kind: "hosted", roomId, askedLines: [undefined], follows: [typed], untyped: true } })).toMatchObject(team);
    for (const line of [undefined, "gone", pressed, afterPressed, woke, afterWake, ownName, mixed]) expect(run(line)).toMatchObject({ ...guest, answersGuest: false });
    expect(run(typed, { webhook: true })).toMatchObject({ scope: { role: "webhookGuest", room: threadId } });
    // a key, an app or a choice of the team's own job; a guest's question and a webhook stay what they are
    const card = (line: string | undefined): Partial<Parameters<typeof turnAudience>[0]> => ({ chat: { kind: "hosted", roomId, askedLines: [undefined], follows: [line], untyped: true, carriedMemberBegan: true } });
    for (const line of [undefined, pressed, afterPressed]) expect(run(line, card(line))).toMatchObject(team);
    expect(run(forGuest, card(forGuest))).toMatchObject({ ...guest, answersGuest: true });
    expect(run(undefined, { ...card(undefined), webhook: true })).toMatchObject({ scope: { role: "webhookGuest", room: threadId } });
    for (const line of [forGuest, afterGuest]) expect(run(line)).toMatchObject({ ...guest, answersGuest: true });

    endVisitorLink(roomId);
    for (const line of [handed, afterPressed, woke, afterWake]) expect(run(line)).toMatchObject({ forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
    for (const line of [forGuest, afterGuest]) expect(run(line)).toMatchObject({ ...guest, answersGuest: true });
  });

  it("covers joined rooms and private chats", () => {
    const base = { botId, threadId, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: notShared, roomBots };
    expect(turnAudience({ ...base, chat: { kind: "joined", guestLinkOpen: false, memberTyped: false, memberBegan: false, answersGuestLine: false } })).toMatchObject({ forGuests: false, scope: { role: "owner" } });
    expect(turnAudience({ ...base, chat: { kind: "joined", guestLinkOpen: true, memberTyped: true, memberBegan: true, answersGuestLine: false } })).toMatchObject({ forGuests: false, scope: { role: "owner" } });
    expect(turnAudience({ ...base, chat: { kind: "joined", guestLinkOpen: true, memberTyped: false, memberBegan: false, answersGuestLine: false } })).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
    expect(turnAudience({ ...base, chat: { kind: "joined", guestLinkOpen: true, memberTyped: false, memberBegan: true, answersGuestLine: false } })).toMatchObject({ forGuests: true, scope: { role: "owner" }, guestRoster: undefined });
    expect(turnAudience({ ...base, webhook: true, chat: { kind: "joined", guestLinkOpen: true, memberTyped: false, memberBegan: false, answersGuestLine: false } })).toMatchObject({ forGuests: true, scope: { role: "webhookGuest", room: threadId }, guestRoster: roomBots() });
    expect(turnAudience({ ...base, chat: { kind: "joined", guestLinkOpen: false, memberTyped: true, memberBegan: true, answersGuestLine: true } })).toMatchObject({ answersGuest: true, forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
    expect(turnAudience({ ...base, inGroup: false, webhook: true, chat: { kind: "private" } })).toMatchObject({ forGuests: false, scope: { role: "webhookTask" } });
    expect(turnAudience({ ...base, inGroup: false, chat: { kind: "private", carriedForGuests: true } })).toMatchObject({ forGuests: true, scope: { role: "owner" }, guestRoster: undefined });
    expect(turnAudience({ ...base, inGroup: false, chat: { kind: "private", carriedForGuests: true, carriedAnswersGuest: true } })).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId }, guestRoster: roomBots() });
  });

  it("gives an alarm the team's tools back once the guest link it was set under is closed", () => {
    const index = readFileSync(join(SERVER_DIR, "index.ts"), "utf8").replace(/\r\n/g, "\n");
    const audience = (head: string, scope: object) => evalSlice<ReturnType<typeof turnAudience>>(
      { bot: { id: botId }, threadId, webhook: false, turnAudience, sharedBotIds: () => new Set(), roomBotIds: roomBots, ...scope },
      ts.transpileModule(`${sliceBetween(index, head, "\n  });\n", "index.ts")}\n  });\nreturn audienceNow();`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText,
      "the alarm's stubs",
    );
    // the mark startChatTurn hands on from an alarm that was set while guests read
    const hosted = () => audience("  const audienceNow = (readOnly = false, guestStarted = false) => turnAudience({\n", {
      group: { hosted: { roomId } }, turnRootId: undefined, askedLines: [undefined], follows: [undefined], cardContinuation: "an alarm", chain: { guest: false, forGuests: true },
    });
    const joined = (open: boolean) => audience("  const audienceNow = () => turnAudience({\n", {
      opts: { forGuests: true }, readOnly: false, privateHelper: false, joinedRoomThreads: new Set([threadId]), store: { groupByThread: () => undefined },
      myRoomBotTurns: { guestLinkOpen: () => open, memberTyped: () => false, memberBegan: () => false, answersGuest: () => false },
    });
    makeVisitorLink(roomId);
    for (const turn of [hosted(), joined(true)]) expect(turn).toMatchObject({ forGuests: true, scope: { role: "guest", room: threadId } });
    endVisitorLink(roomId);
    for (const turn of [hosted(), joined(false)]) expect(turn).toMatchObject({ forGuests: false, scope: { role: "owner" }, guestRoster: undefined });
  });

  it("asks again who reads the answer once a long summary is written", async () => {
    const index = readFileSync(join(SERVER_DIR, "index.ts"), "utf8").replace(/\r\n/g, "\n");
    const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const nothing = (names: string) => Object.fromEntries(names.split(" ").map((name) => [name, () => []]));
    const shared = { bot: { id: botId, name: "Chief" }, threadId, webhook: false, turnAudience, sharedBotIds: () => new Set(), roomBotIds: roomBots };

    const hosted = async (whileWriting?: () => unknown) => {
      const skipped: string[][] = [];
      const run = evalSlice<() => Promise<{ role: string; forGuests: boolean }>>({
        ...shared, botId, ownTools: false, skipOtherBots, group: { name: "Client Room", bulletin: "", hosted: { roomId } }, chain: {}, history: undefined,
        store: { activePath: () => [{ id: "card", kind: "routine.run" }, { id: "line", kind: "text", text: "check the oven" }], messagesFor: () => [] },
        prepareModelContext: async ({ excludeIds, hiddenIds }: { excludeIds: Set<string>; hiddenIds?: Set<string> }) => {
          expect([...hiddenIds ?? []]).toEqual([...excludeIds]);
          skipped.push([...excludeIds]);
          if (skipped.length === 1) whileWriting?.();
          return { status: "ready", transcript: [] };
        },
        cardContinuation: "a wake", groupTaskResumes: new Map(), spoken: new Set(), askedLines: [], follows: [], riders: [], instance: { adapter: { capabilities: {} } }, selection: {}, closes: { notes: () => [] },
        rowsFor: (_bot: string, rows: unknown) => rows, roomTurnMessages: (_room: string, rows: unknown) => rows, roomWorkerDelivery: () => ({ text: [] }), currentTurnEpoch: () => 0, epoch: 0,
        ...Object.fromEntries(["vote", "turnRootId", "shownTaskRecord", "hostShutdownStarted", "isCancelled", "turnKey", "modelContextWindow", "recovering", "userName", "taskRecordToFlush", "member", "excludeIds", "onDispatchError", "PANE_WAKE_PROMPT", "typed", "requestId", "lead", "authority", "chainAnswer", "guest"].map((name) => [name, undefined])),
        ...nothing("asksHeardBy taskRecordBlock isStatusTurn lastUserInstruction oneLineName logSummaryCall appendDispatchError mailForTurn asksNudge replayMessageText inertMentions memberClosedAskNotes asksWork hopStarts askAnswer askFromHost persistTaskPacket stampTaskResumePacket taskPacketForWrite"),
      }, js(`return async () => { ${sliceBetween(index, "  const history = vote?.messages ?? store.activePath(threadId);\n", "  if (guestChain) guestStartedTurns.add(", "index.ts").replace("const history =", "history =")}\nreturn { role: scope.role, forGuests }; };`), "the group turn's stubs");
      return { ...await run(), hidden: skipped.at(-1) };
    };
    expect(await hosted()).toEqual({ role: "owner", forGuests: false, hidden: [] });
    expect(await hosted(() => makeVisitorLink(roomId))).toEqual({ role: "guest", forGuests: true, hidden: ["card"] });
    expect(await hosted(() => endVisitorLink(roomId))).toEqual({ role: "owner", forGuests: false, hidden: [] });

    const joined = (...open: boolean[]) => evalSlice({
      ...shared, botId, opts: {}, privateHelper: false, joinedRoomThreads: new Set([threadId]), limitedStarts: new Set(), reportTurnThreads: new Set(), store: { groupByThread: () => undefined },
      myRoomBotTurns: { guestLinkOpen: () => open.shift(), memberTyped: () => false, memberBegan: () => false, answersGuest: () => false },
      ...Object.fromEntries(["turnKey", "initialText", "lane", "userMessage", "priorTaskPacket"].map((name) => [name, undefined])),
      cancelPreparation: () => {}, takeStartingHold: () => () => {}, startClaimedTurn: () => "prepared once more",
    }, js(`${sliceBetween(index, "  const readOnly = opts?.readOnly === true || opts?.webReader === true;\n", "  // Only the webhook run resuming", "index.ts")}
      ${sliceBetween(index, "  // the guest link can open while a summary is written", "  let transcript = prepared.transcript;", "index.ts")}
      return { role: scope.role, forGuests };`), "the joined turn's stubs");
    expect(joined(false, false)).toEqual({ role: "owner", forGuests: false });
    expect(joined(false, true)).toBe("prepared once more");
    expect(joined(true, false)).toEqual({ role: "guest", forGuests: true });
  });

  it("enforces that every production turn dispatcher routes through turnAudience and no second decision exists", () => {
    const allowedSendTurn = new Set(["index.ts", "webhook-sessions.ts", "drivers/glimmer.ts"]);
    const allowedShortAnswer = new Set(["index.ts", "rooms/council.ts"]);
    const allowedGuestHelpers = new Set(["turn-audience.ts", "rooms/multiplayer.ts"]);

    const sendTurnFiles = new Set<string>();
    const shortAnswerFiles = new Set<string>();
    const helperFiles = new Set<string>();
    const turnToolsFiles = new Set<string>();

    for (const file of walkTs(SERVER_DIR)) {
      const rel = relative(SERVER_DIR, file).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === "turnTools") turnToolsFiles.add(rel);
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          if (ts.isPropertyAccessExpression(expr) && expr.name.text === "sendTurn") sendTurnFiles.add(rel);
          if (ts.isIdentifier(expr) && expr.text === "shortAnswer") shortAnswerFiles.add(rel);
          if (ts.isIdentifier(expr) && (expr.text === "guestsRead" || expr.text === "hostedGuestLine")) helperFiles.add(rel);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect([...turnToolsFiles]).toEqual([]);
    expect([...sendTurnFiles].filter((f) => !allowedSendTurn.has(f))).toEqual([]);
    expect([...shortAnswerFiles].filter((f) => !allowedShortAnswer.has(f))).toEqual([]);
    expect([...helperFiles].filter((f) => !allowedGuestHelpers.has(f))).toEqual([]);

    // Verify each dispatcher in server/index.ts calls turnAudience and every webhookSession call passes scope
    const indexText = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
    const sf = ts.createSourceFile("index.ts", indexText, ts.ScriptTarget.Latest, true);
    const dispatchers = new Map<string, { hasAudience: boolean; sendCalls: number }>();
    const webhookScopeArgCounts: number[] = [];
    const contexts: string[] = [];

    const walkIndex = (node: ts.Node, currentFn?: string) => {
      let fn = currentFn;
      if (ts.isFunctionDeclaration(node) && node.name && ["startClaimedTurn", "runClaimedGroupMemberTurn", "councilRun"].includes(node.name.text)) {
        fn = node.name.text;
        dispatchers.set(fn, { hasAudience: false, sendCalls: 0 });
      }
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr) && expr.text === "turnAudience" && fn) dispatchers.get(fn)!.hasAudience = true;
        if (ts.isPropertyAccessExpression(expr) && expr.name.text === "sendTurn") {
          expect(fn, `sendTurn outside allowed dispatcher at pos ${node.getStart(sf)}`).toBeDefined();
          dispatchers.get(fn!)!.sendCalls += 1;
        }
        if (ts.isIdentifier(expr) && expr.text === "shortAnswer") {
          expect(fn).toBe("councilRun");
          dispatchers.get(fn!)!.sendCalls += 1;
        }
        if (ts.isIdentifier(expr) && expr.text === "webhookSession") {
          webhookScopeArgCounts.push(node.arguments.length);
        }
        const [read] = node.arguments;
        if (ts.isIdentifier(expr) && ["prepareModelContext", "planCompactionInPieces"].includes(expr.text) && read && ts.isObjectLiteralExpression(read)) {
          contexts.push(`${fn}: ${read.properties.some((given) => given.name?.getText(sf) === "hiddenIds")}`);
        }
      }
      ts.forEachChild(node, (child) => walkIndex(child, fn));
    };
    walkIndex(sf);

    for (const name of ["startClaimedTurn", "runClaimedGroupMemberTurn", "councilRun"]) {
      const info = dispatchers.get(name);
      expect(info?.hasAudience, `${name} must call turnAudience`).toBe(true);
      expect(info?.sendCalls, `${name} must dispatch turns`).toBeGreaterThan(0);
    }
    // short answers are the team's alone
    expect(contexts.sort()).toEqual(["councilRun: false", "runClaimedGroupMemberTurn: true", "startClaimedTurn: true", "startClaimedTurn: true"]);
    expect(webhookScopeArgCounts.length).toBeGreaterThanOrEqual(2);
    expect(webhookScopeArgCounts.every((n) => n >= 4)).toBe(true);
  });
});
