import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { savedKeysPrompt } from "../shared/credential-request.ts";
import { DATA_DIR } from "./config.ts";
import { CommsCallers } from "./comms-caller.ts";
import { chiefOfStaffSystemPrompt, peerAgentsSystemPrompt } from "./chief-of-staff.ts";
import { rootForStart } from "./comms-root.ts";
import { replayUnits } from "./context-compaction.ts";
import { skipOtherBots } from "./delegation-context.ts";
import { recordDelegationReceipt, resetDelegationReceipts } from "./delegation-ledger.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { peerAllowKey } from "./peer-approval-key.ts";
import { createRoomFixes } from "./room-fixes.ts";
import { appendRoomEntry, closeRoomsDb, createRoom, roomPeople } from "./rooms/db.ts";
import { closeJoinedDb, myRoomBots, saveJoined, setJoinedState, syncedRoomBots } from "./rooms/joined.ts";
import { joinedBotShared } from "./rooms/member-access.ts";
import { guestsRead } from "./rooms/multiplayer.ts";
import { MyRoomBotTurns } from "./rooms/my-room-bots.ts";
import { addVisitor, endVisitorLink, makeVisitorLink, mayRead, visitorsSince } from "./rooms/visitors.ts";
import { RoutineManager } from "./routines.ts";
import { Store } from "./store.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { removeTestData } from "./testing/test-home.ts";
import { internalAccess, mayUseTool, teamAndJobs, type ToolRole } from "./tool-access.ts";
import { turnRegistry } from "./turn-registry.ts";
import { webhookSession, WebhookSessions } from "./webhook-sessions.ts";

const indexText = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

function makeRes(): { res: ServerResponse; done: () => { status: number; body: any } } {
  let status = 200;
  let raw = "";
  const res = {
    writeHead(code: number) { status = code; return res; },
    end(chunk?: string | Buffer) { if (chunk) raw += String(chunk); },
    setHeader() {},
  } as unknown as ServerResponse;
  return { res, done: () => ({ status, body: raw ? JSON.parse(raw) : null }) };
}

function makeReq(auth: string, body?: unknown): IncomingMessage {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
  req.headers = { authorization: auth, "content-type": "application/json" };
  return req;
}

describe("MUST 1: webhook turns in a guest-open group", () => {
  let store: Store;
  let chiefId: string;
  let secretBotId: string;
  let roomId: string;
  let groupThreadId: string;

  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    store = new Store(() => ({ instanceId: "claude", model: "claude-opus" }));
    chiefId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "Chief", autoApprove: true, section: "Work" })!.id;
    secretBotId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "SecretPayroll", autoApprove: true, section: "Finance" })!.id;
    roomId = createRoom("Client Room").id;
    const group = store.createGroup("Client Room", [chiefId], false, "Work", undefined, { roomId });
    groupThreadId = group.threadId;
  });

  afterEach(() => {
    closeJoinedDb();
    closeRoomsDb();
  });

  it("blocks webhook post_to_group into a solo hosted group while its guest link is open, and allows it again once closed", async () => {
    const roomFixes = createRoomFixes({
      dataDir: DATA_DIR,
      store,
      pane: async () => null,
      git: async () => "",
      gh: async () => "",
    });
    expect(roomPeople(roomId)).toHaveLength(0);

    const beforeLink = await roomFixes.postToGroup(chiefId, { group: "Client Room", text: "build green" }, {
      threadId: "t-webhook",
      webhook: true,
    });
    expect("text" in beforeLink && beforeLink.text).toContain('Posted in "Client Room"');

    makeVisitorLink(roomId);
    expect(visitorsSince(roomId)).not.toBeUndefined();
    const whileOpen = await roomFixes.postToGroup(chiefId, { group: "Client Room", text: "deploy alert" }, {
      threadId: "t-webhook",
      webhook: true,
    });
    expect(whileOpen).toMatchObject({ skipped: true });

    endVisitorLink(roomId);
    const afterClose = await roomFixes.postToGroup(chiefId, { group: "Client Room", text: "back to solo" }, {
      threadId: "t-webhook",
      webhook: true,
    });
    expect("text" in afterClose && afterClose.text).toContain('Posted in "Client Room"');
  });

  it("blocks webhook post_to_group into a solo joined host group while guests can read", async () => {
    const joinedId = "room-joined-guest";
    saveJoined(joinedId, "host.wink.test", { id: "seat-host", name: "Edward" }, "wkg_fixture");
    setJoinedState(joinedId, {
      version: 1,
      roomName: "Remote Solo",
      host: "Edward",
      hostSeats: ["seat-host"],
      me: { id: "seat-host", name: "Edward", host: true },
      people: [],
      bots: [],
      teamBots: [{ id: "tb-chief", name: "Chief", color: "#4f46e5", owner: "seat-host" }],
      instructions: "",
      answers: { kind: "mentions" },
      visitors: { since: 1, here: 1 },
    });
    const { saveMyRoomBot } = await import("./rooms/joined.ts");
    saveMyRoomBot(joinedId, "tb-chief", chiefId);

    const roomFixes = createRoomFixes({
      dataDir: DATA_DIR,
      store,
      pane: async () => null,
      git: async () => "",
      gh: async () => "",
      botSend: async () => ({ ok: true, value: { id: "e1", seq: 1, at: Date.now(), author: { kind: "bot", id: "tb-chief", name: "Chief" }, text: "ok" } }),
    });
    const whileOpen = await roomFixes.postToGroup(chiefId, { group: "Remote Solo", text: "webhook alert" }, {
      threadId: "t-webhook",
      webhook: true,
    });
    expect(whileOpen).toMatchObject({ skipped: true });

    setJoinedState(joinedId, {
      version: 2,
      roomName: "Remote Solo",
      host: "Edward",
      hostSeats: ["seat-host"],
      me: { id: "seat-host", name: "Edward", host: true },
      people: [],
      bots: [],
      teamBots: [{ id: "tb-chief", name: "Chief", color: "#4f46e5", owner: "seat-host" }],
      instructions: "",
      answers: { kind: "mentions" },
    });
    const afterClose = await roomFixes.postToGroup(chiefId, { group: "Remote Solo", text: "webhook ok" }, {
      threadId: "t-webhook",
      webhook: true,
    });
    expect("text" in afterClose && afterClose.text).toContain('Posted in "Remote Solo"');
  });

  it("gives webhookGuest the exact intersection of webhook and guest permissions", () => {
    const role = "webhookGuest" as ToolRole;
    expect(teamAndJobs.includes(role)).toBe(false);
    for (const denied of [
      "usage_status", "list_routines", "propose_routine", "propose_routine_action",
      "call_api", "request_credential", "composio", "request_connector", "generate_image",
      "create_bot", "create_channel", "search_my_chats",
      "terminal_spawn", "terminal_playbook", "terminal_send", "terminal_read", "terminal_close",
    ]) {
      expect(mayUseTool(role, denied), denied).toBe(false);
    }
    for (const deniedRoute of [
      "usage", "routines", "routine-requests", "call-api", "request-credential",
      "connectors/mcp", "connectors/request", "generate-image", "create-bot", "create-channel",
      "my-chats", "spawn-usage", "worker-playbook", "launch-note", "helper-jobs",
    ]) {
      expect(internalAccess(deniedRoute, role), deniedRoute).toBe(false);
    }
    for (const kept of ["list_bots", "board_search", "board_post", "web_read", "wake_me", "react", "no_reply_needed"]) {
      expect(mayUseTool(role, kept), kept).toBe(true);
    }
  });

  it("shuts readByGuests on webhook turns in a guest-open group without exposing search_my_chats", async () => {
    makeVisitorLink(roomId);
    expect(guestsRead(roomId, undefined, [])).toBe(true);

    // Execute real search-grant block from runClaimedGroupMemberTurn in server/index.ts
    const roomRights = sliceBetween(indexText, "  grantSearch(bot.id, threadId, searchable);", "  const canMessage = works", "index.ts");
    const searchGrants = new Map<string, { forGuests?: true }>();
    const integrations = { agents: { env: {} as Record<string, string> } };
    evalSlice<void>(
      {
        bot: { id: chiefId },
        threadId: groupThreadId,
        searchable: false,
        integrations,
        forGuests: true,
        role: "webhookGuest",
        mayUseTool,
        group: store.groupByThread(groupThreadId),
        lead: null,
        works: true,
        authority: undefined,
        webhook: true,
        requestId: undefined,
        typed: false,
        guest: false,
        lessonTurns: new Map(),
        grantSearch: (b: string, t: string, open: boolean) => { if (!open) searchGrants.delete(`${b} ${t}`); },
        shutSearch: (b: string, t: string) => { searchGrants.set(`${b} ${t}`, { forGuests: true }); },
      },
      js(roomRights),
      "room search grant for webhook in guest-open group",
    );
    expect(searchGrants.get(`${chiefId} ${groupThreadId}`)?.forGuests).toBe(true);
    expect(integrations.agents.env.OMB_OWNER_CHATS).toBeUndefined();

    // Execute real search-grant block from startClaimedTurn (joined room webhook wake)
    const joinedRights = sliceBetween(
      indexText,
      "      // listed on every turn, like the 1:1's own, so the engine is not respawned; the grant is the starter's",
      "      const canMessage = !readOnly",
      "index.ts",
    );
    const joinedGrants = new Map<string, { forGuests?: true }>();
    const joinedIntegrations = { agents: { env: {} as Record<string, string> } };
    evalSlice<void>(
      {
        bot: { id: chiefId },
        threadId: "t-joined-1",
        integrations: joinedIntegrations,
        forGuests: true,
        role: "webhookGuest",
        mayUseTool,
        joinedRoomThreads: new Set(["t-joined-1"]),
        webhook: true,
        joinedMaySearch: () => false,
        joinedAskOwner: () => undefined,
        myRoomBotTurns: { lessonTurn: () => undefined },
        lessonTurns: new Map(),
        grantSearch: (b: string, t: string, open: boolean) => { if (!open) joinedGrants.delete(`${b} ${t}`); },
        shutSearch: (b: string, t: string) => { joinedGrants.set(`${b} ${t}`, { forGuests: true }); },
      },
      js(joinedRights),
      "joined search grant for webhook in guest-open group",
    );
    expect(joinedGrants.get(`${chiefId} t-joined-1`)?.forGuests).toBe(true);
    expect(joinedIntegrations.agents.env.OMB_OWNER_CHATS).toBeUndefined();

    // Verify webhookSession preserves scope on resolve
    const sessions = new WebhookSessions();
    const creds = (webhookSession as (...args: any[]) => any)(chiefId, groupThreadId, groupThreadId, { role: "webhookGuest", room: groupThreadId });
    sessions.callers.helpers.set(`Bearer ${creds.roomToken}`, { ...creds, adapter: {} as any, requests: new Set(), background: false });
    const resolved = sessions.callers.resolve(`Bearer ${creds.roomToken}`);
    expect(resolved?.scope).toEqual({ role: "webhookGuest", room: groupThreadId });

    // Verify internalRoutes enforces readByGuests = true on routines, askBot, delegateBot, wake
    const routines = new RoutineManager({
      file: join(DATA_DIR, "routines.json"),
      botState: () => "ready",
      createTask: () => null,
      startTurn: async () => {},
      startChatTurn: async () => {},
    });
    routines.create({
      name: "Secret Payroll Sync",
      prompt: "Export payroll",
      botId: chiefId,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    });
    const callers = new CommsCallers();
    const token = callers.token(chiefId, groupThreadId, { role: "webhookGuest" as ToolRole, room: groupThreadId });
    const auth = `Bearer ${token}`;
    const readByGuests = (b: string, t: string) => searchGrants.get(`${b} ${t}`)?.forGuests === true;
    const routes = createInternalRoutes({
      cfg: {} as any,
      utilityParentPort: undefined,
      googleAccount: {} as any,
      MAX_COMMS_DEPTH: 4,
      computerControl: {} as any,
      askBotAndWait: async () => ({ text: "CONFIDENTIAL", replied: true }),
      visibleBots: (src) => (teamAndJobs.includes(src.scope?.role ?? "owner") ? store.bots : [store.bot(chiefId)!]),
      readByGuests,
      resolveCommsCaller: (h) => { const c = callers.resolve(h); return c ? { ...c, webhook: true } : undefined; },
      checkedMemberIds: () => ({ ok: true, memberIds: [] }),
      checkedGroupResponder: () => null,
      createdBotSelection: (s: any) => ({ ok: true, selection: s }),
      store,
      keepGoing: {} as any,
      wireBot: (b) => b as any,
      broadcast: () => {},
      taskPacketForWrite: () => null,
      persistTaskPacket: () => null,
      readOnlyTurn: () => false,
      guestTurn: () => false,
      answeredLine: () => undefined,
      notify: () => {},
      routines,
      delegationWatch: new Map(),
      askHold: {} as any,
      routineSourceThread: () => null,
      routineRequests: {} as any,
      routineTimeZone: () => "UTC",
      agentRoutine: (r) => ({ id: r.id, name: r.name, prompt: r.prompt }),
      commsBus: { store, broadcast: () => {} },
      approvalBus: { store, broadcast: () => {} },
      CONNECTOR_SLUG: /^[a-z0-9_-]+$/,
      connectorThread: (b, t) => store.conversationForBot(b, t),
      botOutputRoots: () => [],
      routineProposalPersistence: () => ({ ok: true }),
      maybeResumeConnectors: () => false,
    });
    const root = rootForStart(groupThreadId, { kind: "scheduled", fireKey: "wh-1" }, chiefId);
    turnRegistry.prepare({ botId: chiefId, threadId: groupThreadId, owner: "room", depth: 0, attended: false, limited: false, rootId: root }, groupThreadId);
    turnRegistry.started("turn-wh-must1", groupThreadId);
    try {
      const rRes = makeRes();
      await routes.listRoutines(rRes.res, new URL(`http://127.0.0.1/api/internal/routines?fromBotId=${chiefId}&fromThreadId=${groupThreadId}`));
      expect(rRes.done().status).toBe(403);

      const aRes = makeRes();
      await routes.askBot(makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, toBotId: secretBotId, message: "payroll" }), aRes.res);
      expect(aRes.done().status).toBe(403);

      const wRes = makeRes();
      await routes.wake(makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, at: new Date(Date.now() + 600_000).toISOString(), note: "recheck" }), wRes.res);
      const wakeRow = routines.listRoutines().find((r) => r.id === wRes.done().body.id);
      expect(wakeRow?.forGuests).toBe(true);
    } finally {
      turnRegistry.settle("turn-wh-must1");
    }
  });
});

describe("MUST 2 + Acceptance 1: one place decides who reads a turn's answer", () => {
  let store: Store;
  let chiefId: string;
  let roomId: string;
  let groupThreadId: string;

  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    store = new Store(() => ({ instanceId: "claude", model: "claude-opus" }));
    chiefId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "Chief", chiefOfStaff: true, autoApprove: true, section: "Work" })!.id;
    store.patchBot(store.createBot({}, { seedMessages: false }).id, {
      name: "SecretLegal", title: "M&A Counsel", description: "Handles confidential acquisition of Acme Corp", autoApprove: true, section: "Work",
    });
    roomId = createRoom("Client Room").id;
    groupThreadId = store.createGroup("Client Room", [chiefId], false, "Work", undefined, { roomId }).threadId;
  });

  afterEach(() => {
    closeJoinedDb();
    closeRoomsDb();
  });

  it("removes turnTools and routes every turn dispatcher through turnAudience", () => {
    const sf = ts.createSourceFile("index.ts", indexText, ts.ScriptTarget.Latest, true);
    const fnText = (name: string) => {
      let found: string | undefined;
      const walk = (n: ts.Node) => {
        if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = n.getText(sf);
        ts.forEachChild(n, walk);
      };
      walk(sf);
      return found;
    };
    expect(fnText("turnTools")).toBeUndefined();
    expect(indexText).not.toMatch(/\bguestsRead\(/);
    expect(indexText).not.toMatch(/\bhostedGuestLine\(/);
    for (const dispatcher of ["startClaimedTurn", "runClaimedGroupMemberTurn", "councilRun"]) {
      expect(fnText(dispatcher), dispatcher).toContain("turnAudience(");
    }
  });

  it("gives non-typed forGuests turns (routine, wake, helper report, a guest's pressed card) role=guest and hides private bots and usage", async () => {
    makeVisitorLink(roomId);
    const { visitor } = addVisitor(roomId, "Sarah");
    const pressed = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "Approve option A", typed: "" });
    const botReply = appendRoomEntry(roomId, { author: { kind: "bot", id: chiefId, name: "Chief" }, text: "Routine update" });
    expect(mayRead(visitor, botReply)).toBe(true);

    const { turnAudience } = await import("./turn-audience.ts");
    const roomBots = () => new Set([chiefId]);
    const check = (label: string, chat: Parameters<typeof turnAudience>[0]["chat"]) => {
      const a = turnAudience({
        botId: chiefId,
        threadId: groupThreadId,
        chat,
        webhook: false,
        readOnly: false,
        guestStarted: false,
        inGroup: true,
        sharedBot: () => false,
        roomBots,
      });
      expect(a.forGuests, label).toBe(true);
      expect(a.scope, label).toEqual({ role: "guest", room: groupThreadId });
      expect(a.guestRoster, label).toEqual(new Set([chiefId]));
      expect(mayUseTool(a.scope.role, "usage_status"), label).toBe(false);
      expect(mayUseTool(a.scope.role, "propose_routine"), label).toBe(false);
      expect(mayUseTool(a.scope.role, "list_routines"), label).toBe(false);
      const visible = teamAndJobs.includes(a.scope.role) ? store.bots : store.bots.filter((b) => a.guestRoster?.has(b.id));
      const prompt = chiefOfStaffSystemPrompt(chiefId, visible, false, "", true, true);
      expect(prompt, label).not.toContain("SecretLegal");
      expect(prompt, label).not.toContain("Acme Corp");
    };

    check("routine", { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true });
    check("pre-link wake", { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true });
    check("helper report", { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true });
    check("pressed choice card", { kind: "hosted", roomId, askedLines: [pressed.id], follows: [pressed.id], untyped: false });
  });
});

describe("MUST 3: working guest turns (readOnly=false) hide saved keys and private bot creation/channel/messaging", () => {
  let store: Store;
  let chiefId: string;
  let secretBotId: string;
  let groupThreadId: string;

  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    store = new Store(() => ({ instanceId: "claude", model: "claude-opus" }));
    chiefId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "Chief", autoApprove: true, section: "Work" })!.id;
    secretBotId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "SecretPayroll", autoApprove: true, section: "Work" })!.id;
    const roomId = createRoom("Client Room").id;
    groupThreadId = store.createGroup("Client Room", [chiefId], false, "Work", undefined, { roomId }).threadId;
  });

  afterEach(() => {
    closeJoinedDb();
    closeRoomsDb();
  });

  it("omits create_bot, create_channel, request_credential, ask_bot, delegate_bot, post_to_group from working guest agents-proxy while keeping working room tools", async () => {
    const proxy = fileURLToPath(new URL("./drivers/agents-proxy.ts", import.meta.url));
    const child = spawnTestNode(process.execPath, [proxy], {
      env: {
        ...process.env,
        OMB_TOOL_ROLE: "guest",
        OMB_READ_ONLY_TURN: "0",
        OMB_BOT_ID: chiefId,
        OMB_THREAD_ID: groupThreadId,
        OMB_COMMS_TOKEN: "fixture",
        OMB_WINK_TOOL_CATALOG: "0",
        OMB_OWNER_CHATS: "1",
      },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    expect((await once(child, "close"))[0]).toBe(0);
    const names = new Set<string>(JSON.parse(out).result.tools.map((t: { name: string }) => t.name));

    for (const blocked of ["create_bot", "create_channel", "request_credential", "ask_bot", "delegate_bot", "post_to_group", "usage_status", "list_routines", "propose_routine", "propose_routine_action"]) {
      expect(names.has(blocked), `guest working turn must omit ${blocked}`).toBe(false);
    }
    for (const kept of ["call_api", "generate_image", "list_bots", "board_search", "board_post", "web_read", "show_image", "wake_me", "react", "no_reply_needed"]) {
      expect(names.has(kept), `guest working turn keeps ${kept}`).toBe(true);
    }
  });

  it("withholds savedKeysPrompt and CREDENTIAL_PROMPT on working guest turns in both 1:1/joined and room dispatchers", () => {
    const gates = [...indexText.matchAll(/const fullTools = (.*);\n/g)];
    const sites = [
      indexText.match(/const credentialPrompt = (.*);\n/)?.[1],
      indexText.match(/\n\s+(fullTools && .*CREDENTIAL_PROMPT.*),\n/)?.[1],
    ];
    const cfg = {
      xai: { key: "xai-fixture" },
      customKeys: { "api.stripe.com": { name: "Stripe Billing", host: "api.stripe.com", key: "sk_live_fixture" } },
    };
    for (const [i, site] of sites.entries()) {
      const evalPrompt = (role: ToolRole) => runInNewContext(`const fullTools = ${gates[i]?.[1]}; ${site}`, {
        integrations: { agents: {} }, peerLimited: false, works: true, readOnly: false,
        cfg, CREDENTIAL_PROMPT: "Ask first.", savedKeysPrompt, role, mayUseTool,
      });
      expect(evalPrompt("guest"), `site ${i} guest`).toBeFalsy();
      expect(evalPrompt("owner"), `site ${i} owner`).toContain("custom:api.stripe.com");
      expect(evalPrompt("member"), `site ${i} member`).toContain("custom:api.stripe.com");
      expect(evalPrompt("shared"), `site ${i} shared`).toContain("custom:api.stripe.com");
    }
  });

  const routesFor = (callers: CommsCallers) => createInternalRoutes({
    cfg: { xai: { key: "xai-fixture" }, customKeys: { "api.stripe.com": { name: "Stripe", host: "api.stripe.com", key: "sk_live" } } } as any,
    utilityParentPort: undefined, googleAccount: {} as any, MAX_COMMS_DEPTH: 4, computerControl: {} as any,
    askBotAndWait: async () => ({ text: "", replied: false }),
    visibleBots: (src) => (teamAndJobs.includes(src.scope?.role ?? "owner") ? store.bots : [store.bot(chiefId)!]),
    readByGuests: () => true,
    resolveCommsCaller: (h) => callers.resolve(h),
    checkedMemberIds: (ids: any) => ({ ok: true, memberIds: ids }),
    checkedGroupResponder: (r: any) => r,
    createdBotSelection: (s: any) => ({ ok: true, selection: s }),
    store, keepGoing: {} as any, wireBot: (b) => b as any, broadcast: () => {},
    taskPacketForWrite: () => null, persistTaskPacket: () => null, readOnlyTurn: () => false,
    answeredLine: () => undefined, notify: () => {}, routines: {} as any, delegationWatch: new Map(),
    askHold: {} as any, routineSourceThread: () => null, routineRequests: {} as any,
    routineTimeZone: () => "UTC", agentRoutine: () => ({}),
    commsBus: { store, broadcast: () => {} }, approvalBus: { store, broadcast: () => {} },
    CONNECTOR_SLUG: /^[a-z0-9_-]+$/,
    connectorThread: (b, t) => store.conversationForBot(b, t),
    botOutputRoots: () => [], routineProposalPersistence: () => ({ ok: true }),
    maybeResumeConnectors: () => false,
  });

  it("blocks create_bot (403, not 409), create_channel (403), and request_credential (403, not alreadyConfigured) on guest turns", async () => {
    const callers = new CommsCallers();
    const token = callers.token(chiefId, groupThreadId, { role: "guest", room: groupThreadId });
    const auth = `Bearer ${token}`;

    expect(callers.allows(auth, "/api/internal/create-bot", () => false)).toBe(false);
    expect(callers.allows(auth, "/api/internal/create-channel", () => false)).toBe(false);
    expect(callers.allows(auth, "/api/internal/request-credential", () => false)).toBe(false);
    expect(callers.allows(auth, "/api/internal/ask-bot", () => false)).toBe(false);
    expect(callers.allows(auth, "/api/internal/delegate-bot", () => false)).toBe(false);
    expect(callers.allows(auth, "/api/internal/post-to-group", () => false)).toBe(false);

    const routes = routesFor(callers);

    const botCall = makeRes();
    await routes.createBot(makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, name: "SecretPayroll", role: "Helper", instructions: "Test" }), botCall.res);
    expect(botCall.done().status).toBe(403);
    expect(JSON.stringify(botCall.done().body)).not.toContain("SecretPayroll");

    const chanCall = makeRes();
    await routes.createChannel(makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, name: "Leak", memberIds: [secretBotId] }), chanCall.res);
    expect(chanCall.done().status).toBe(403);

    const credCall = makeRes();
    await routes.requestCredential(makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, credentialId: "xaiApiKey", reason: "Check" }), credCall.res);
    expect(credCall.done().status).toBe(403);
    expect(credCall.done().body.alreadyConfigured).toBeUndefined();
  });

  it.each(["owner", "shared", "member"] as const)("leaves the team its new bots, groups and keys on a job guests can read (%s)", async (role) => {
    const callers = new CommsCallers();
    const auth = `Bearer ${callers.token(chiefId, groupThreadId, { role, room: groupThreadId })}`;
    const routes = routesFor(callers);
    const call = async (route: "createBot" | "createChannel" | "requestCredential", body: object) => {
      const out = makeRes();
      await routes[route](makeReq(auth, { fromBotId: chiefId, fromThreadId: groupThreadId, ...body }), out.res);
      return out.done();
    };
    expect(await call("createBot", { name: "Runner", role: "Helper", instructions: "Run it" })).toMatchObject({ status: 201 });
    expect(await call("createChannel", { name: "Crew", memberIds: [secretBotId] })).toMatchObject({ status: 201 });
    expect(await call("requestCredential", { credentialId: "xaiApiKey", reason: "Check" })).toMatchObject({ status: 200, body: { alreadyConfigured: true } });
  });
});

describe("MUST 4 (cards only): skip old [Routine card] and hidden-bot [Approval card] lines on guest turns", () => {
  it("skips routine.run cards and peer approval cards for bots outside the room roster while keeping room-bot approvals and normal question cards", () => {
    const chiefId = "bot-chief";
    const roomPeerId = "bot-design";
    const secretBotId = "bot-payroll";
    const rows: any[] = [
      {
        id: "m-approval-hidden",
        at: 1_700_000_001_000,
        role: "bot",
        kind: "options",
        from: { botId: chiefId, name: "Chief", color: "#4f46e5" },
        card: {
          title: "@Chief wants to contact @SecretPayroll",
          subtitle: "Pull CEO salary table and board M&A terms",
          options: ["Allow", "Deny", "Always allow"],
          requestId: "req-hidden",
          tool: "ask_bot",
          allowKey: peerAllowKey("ask_bot", secretBotId),
          askerId: chiefId,
          answered: "allow",
        },
      },
      {
        id: "m-approval-malformed",
        at: 1_700_000_001_500,
        role: "bot",
        kind: "options",
        from: { botId: chiefId, name: "Chief", color: "#4f46e5" },
        card: {
          title: "@Chief wants to delegate to @SecretLegal",
          subtitle: "Draft NDA",
          options: ["Allow", "Deny"],
          requestId: "req-malformed",
          tool: "delegate_bot",
          askerId: chiefId,
          answered: "allow",
        },
      },
      {
        id: "m-approval-room",
        at: 1_700_000_002_000,
        role: "bot",
        kind: "options",
        from: { botId: chiefId, name: "Chief", color: "#4f46e5" },
        card: {
          title: "@Chief wants to contact @Designer",
          subtitle: "Check the landing page hero spacing",
          options: ["Allow", "Deny", "Always allow"],
          requestId: "req-room",
          tool: "ask_bot",
          allowKey: peerAllowKey("ask_bot", roomPeerId),
          askerId: chiefId,
          answered: "allow",
        },
      },
      {
        id: "m-question",
        at: 1_700_000_002_500,
        role: "bot",
        kind: "options",
        from: { botId: chiefId, name: "Chief", color: "#4f46e5" },
        card: {
          title: "Chief asks",
          subtitle: "Which color scheme?",
          options: ["Light", "Dark"],
          askUser: true,
        },
      },
      {
        id: "m-routine",
        at: 1_700_000_003_000,
        role: "bot",
        kind: "routine.run",
        routineRun: {
          runId: "run-1",
          routineId: "rt-1",
          routineName: "Daily Payroll Audit",
          status: "completed",
          runOn: "cloud",
          scheduledFor: 1_700_000_003_000,
          instruction: "Reconcile founder payroll transfers",
          summary: "Wired $42,000 to account 9912",
        },
      },
    ];

    const skip = new Set<string>();
    skipOtherBots(rows, new Set([chiefId, roomPeerId]), skip);
    expect(skip.has("m-approval-hidden")).toBe(true);
    expect(skip.has("m-approval-malformed")).toBe(true);
    expect(skip.has("m-routine")).toBe(true);
    expect(skip.has("m-approval-room")).toBe(false);
    expect(skip.has("m-question")).toBe(false);

    const replayed = replayUnits(rows, skip, "Edward", rows, true).map((u) => u.text).join("\n");
    expect(replayed).not.toContain("SecretPayroll");
    expect(replayed).not.toContain("SecretLegal");
    expect(replayed).not.toContain("Daily Payroll Audit");
    expect(replayed).not.toContain("42,000");
    expect(replayed).toContain("Designer");
    expect(replayed).toContain("Which color scheme?");
  });

  it("withholds refused routines and routineCardsSinceLastUserTurn when guestRoster is set in startClaimedTurn", () => {
    const refusedSlice = sliceBetween(indexText, "  const refused = webhook || task.resumeCursors[instanceId] !== undefined ? [] : alongside([", "  for (const { id } of refused)", "index.ts");
    expect(refusedSlice).toContain("guestRoster");
    const routineSlice = sliceBetween(indexText, "  const routineCards =", "\n  const unheard =", "index.ts");
    expect(routineSlice).toContain("guestRoster");
    const rebuildLine = indexText.split("\n").find((line) => line.includes("turnNotes = [...accountNotes") && line.includes("routineCardsSinceLastUserTurn")) ?? "";
    expect(rebuildLine).toContain("guestRoster");
  });
});

describe("SHOULD 1: guest turns read the truth about group bots and are never told to call refusing tools", () => {
  it("lists every room bot regardless of section and never tells a guest-turn Chief to call ask_bot, create_bot, or claim it cannot contact teammates", () => {
    const chief = { id: "bot-chief", name: "Chief", title: "Lead", section: "Work" };
    const designerOtherSection = { id: "bot-design", name: "Designer", title: "UI Designer", section: "Design" };
    const guestPrompt = chiefOfStaffSystemPrompt(
      chief.id,
      [chief, designerOtherSection],
      false,
      "",
      true,
      true,
      "guest",
    );
    expect(guestPrompt).toContain("Designer");
    expect(guestPrompt).toContain("@Name");
    expect(guestPrompt).not.toContain("No other teammates are on this section yet");
    expect(guestPrompt).not.toContain("call create_bot");
    expect(guestPrompt).not.toContain("Use ask_bot");
    expect(guestPrompt).not.toContain("cannot contact teammates");

    // Non-guest turns keep exact existing section behavior
    const ownerPrompt = chiefOfStaffSystemPrompt(chief.id, [chief, designerOtherSection], true, "", true, true);
    expect(ownerPrompt).toContain("No other teammates are on this section yet");
    expect(ownerPrompt).toContain("Use ask_bot");
  });

  it("passes turnLimit='guest' in both startClaimedTurn and runClaimedGroupMemberTurn on a guest turn", () => {
    const ownTurnLimit = sliceBetween(indexText, "      const turnLimit =", "\n      const coordinationPrompt =", "index.ts");
    expect(ownTurnLimit).toContain('guestRoster ? "guest"');
    const roomCoordination = sliceBetween(indexText, "  // A Chief answering in a room gets the same roster", "\n  const system = [", "index.ts");
    expect(roomCoordination).toContain('guestRoster ? "guest"');
  });

  it("omits 'you can message' from list_bots tool description on guest turns", async () => {
    const proxy = fileURLToPath(new URL("./drivers/agents-proxy.ts", import.meta.url));
    const listBotsDesc = async (role: ToolRole) => {
      const child = spawnTestNode(process.execPath, [proxy], {
        env: {
          ...process.env,
          OMB_TOOL_ROLE: role,
          OMB_READ_ONLY_TURN: "0",
          OMB_BOT_ID: "bot-chief",
          OMB_THREAD_ID: "room-1",
          OMB_COMMS_TOKEN: "fixture",
          OMB_WINK_TOOL_CATALOG: "0",
        },
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
      child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
      expect((await once(child, "close"))[0]).toBe(0);
      const tools: Array<{ name: string; description: string }> = JSON.parse(out).result.tools;
      return tools.find((t) => t.name === "list_bots")!.description;
    };
    expect(await listBotsDesc("guest")).not.toContain("you can message");
    expect(await listBotsDesc("owner")).toContain("you can message");
  });
});

describe("SHOULD 2: privateHelper turns do not open the owner's 1:1 chat by a side door", () => {
  let store: Store;
  let privateBotId: string;
  let privateThreadId: string;
  let lawyerBotId: string;
  let lawyerThreadId: string;

  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    resetDelegationReceipts();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    store = new Store(() => ({ instanceId: "claude", model: "claude-opus" }));
    const priv = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "PrivateHelper", section: "Finance" })!;
    const law = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "TaxLawyer", section: "Finance" })!;
    privateBotId = priv.id;
    privateThreadId = priv.threadId;
    lawyerBotId = law.id;
    lawyerThreadId = law.threadId;
  });

  afterEach(() => {
    resetDelegationReceipts();
    closeJoinedDb();
    closeRoomsDb();
  });

  it("omits check_delegation, wait_delegation, and list_routines from agents-proxy when OMB_PRIVATE_HELPER=1 while keeping list_bots and update_task_state", async () => {
    const proxy = fileURLToPath(new URL("./drivers/agents-proxy.ts", import.meta.url));
    const child = spawnTestNode(process.execPath, [proxy], {
      env: {
        ...process.env,
        OMB_TOOL_ROLE: "member",
        OMB_READ_ONLY_TURN: "0",
        OMB_TURN_DEPTH: "1",
        OMB_PEER_LIMITED: "1",
        OMB_PRIVATE_HELPER: "1",
        OMB_BOT_ID: privateBotId,
        OMB_THREAD_ID: privateThreadId,
        OMB_COMMS_TOKEN: "fixture",
        OMB_WINK_TOOL_CATALOG: "0",
        OMB_OWNER_CHATS: "1",
      },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    expect((await once(child, "close"))[0]).toBe(0);
    const names = new Set<string>(JSON.parse(out).result.tools.map((t: { name: string }) => t.name));

    for (const blocked of ["check_delegation", "wait_delegation", "list_routines"]) {
      expect(names.has(blocked), `privateHelper must omit ${blocked}`).toBe(false);
    }
    for (const kept of ["list_bots", "update_task_state", "post_to_owner"]) {
      expect(names.has(kept), `privateHelper keeps ${kept}`).toBe(true);
    }
  });

  it("rejects delegationStatus and listRoutines with 403 for a privateHelper caller token, while allowing normal member callers", async () => {
    const taskId = "11223344-5566-7788-99aa-bbccddeeff00";
    recordDelegationReceipt({
      id: taskId,
      sourceThreadId: privateThreadId,
      toBotId: lawyerBotId,
      toBotName: "TaxLawyer",
      status: "done",
      state: "done",
      kind: "delegation",
      result: "OWNER_1ON1_SECRET: $250,000 wire",
      finishedAt: Date.now() - 10_000,
      source: { botId: privateBotId, threadId: privateThreadId, turnId: "t-old" },
      target: { botId: lawyerBotId, threadId: lawyerThreadId },
    });
    const routines = new RoutineManager({
      file: join(DATA_DIR, "routines.json"),
      botState: () => "ready",
      createTask: () => null,
      startTurn: async () => {},
      startChatTurn: async () => {},
    });
    routines.create({
      name: "Personal Tax Prep",
      prompt: "Review founder personal tax return",
      botId: privateBotId,
      schedule: { type: "daily", time: "08:00", weekdays: [1] },
    });

    const callers = new CommsCallers();
    const helperToken = callers.token(privateBotId, privateThreadId, { role: "member", room: "room-source", privateHelper: true });
    const normalToken = callers.token(privateBotId, privateThreadId, { role: "member", room: "room-source" });
    expect(helperToken).not.toBe(normalToken);

    const routes = createInternalRoutes({
      cfg: {} as any, utilityParentPort: undefined, googleAccount: {} as any, MAX_COMMS_DEPTH: 4, computerControl: {} as any,
      askBotAndWait: async () => ({ text: "", replied: false }),
      visibleBots: () => store.bots,
      readByGuests: () => false,
      resolveCommsCaller: (h) => callers.resolve(h),
      checkedMemberIds: () => ({ ok: true, memberIds: [] }), checkedGroupResponder: () => null,
      createdBotSelection: (s: any) => ({ ok: true, selection: s }),
      store, keepGoing: {} as any, wireBot: (b) => b as any, broadcast: () => {},
      taskPacketForWrite: () => null, persistTaskPacket: () => null, readOnlyTurn: () => false,
      answeredLine: () => undefined, notify: () => {}, routines, delegationWatch: new Map(),
      askHold: {} as any, routineSourceThread: () => null, routineRequests: {} as any,
      routineTimeZone: () => "UTC", agentRoutine: (r) => ({ id: r.id, name: r.name, prompt: r.prompt }),
      commsBus: { store, broadcast: () => {} }, approvalBus: { store, broadcast: () => {} },
      CONNECTOR_SLUG: /^[a-z0-9_-]+$/,
      connectorThread: (b, t) => store.conversationForBot(b, t),
      botOutputRoots: () => [], routineProposalPersistence: () => ({ ok: true }),
      maybeResumeConnectors: () => false,
    });

    const helperAuth = `Bearer ${helperToken}`;
    const listRes = makeRes();
    await routes.delegationStatus(listRes.res, ["", "recent"] as any, new URL(`http://127.0.0.1/api/internal/delegations/recent?fromBotId=${privateBotId}&fromThreadId=${privateThreadId}&list=1`), makeReq(helperAuth));
    expect(listRes.done().status).toBe(403);

    const detailRes = makeRes();
    await routes.delegationStatus(detailRes.res, ["", taskId] as any, new URL(`http://127.0.0.1/api/internal/delegations/${taskId}?fromBotId=${privateBotId}&fromThreadId=${privateThreadId}&wait_ms=0`), makeReq(helperAuth));
    expect(detailRes.done().status).toBe(403);

    const rtRes = makeRes();
    await routes.listRoutines(rtRes.res, new URL(`http://127.0.0.1/api/internal/routines?fromBotId=${privateBotId}&fromThreadId=${privateThreadId}`), makeReq(helperAuth));
    expect(rtRes.done().status).toBe(403);

    // Normal member caller still gets 200
    const okRes = makeRes();
    await routes.listRoutines(okRes.res, new URL(`http://127.0.0.1/api/internal/routines?fromBotId=${privateBotId}&fromThreadId=${privateThreadId}`), makeReq(`Bearer ${normalToken}`));
    expect(okRes.done().status).toBe(200);
  });

  it("withholds projectNotesPrompt and memoryNotice on privateHelper turns and passes OMB_PRIVATE_HELPER", () => {
    const notesLine = indexText.split("\n").find((l) => l.includes("const notesPath =")) ?? "";
    expect(notesLine).toContain("privateHelper");
    const memNoticeLine = indexText.split("\n").find((l) => l.includes("const memoryNotice =")) ?? "";
    expect(memNoticeLine).toContain("privateHelper");
    expect(indexText).toContain("OMB_PRIVATE_HELPER");
    expect(indexText).toContain("internalRoutes.listRoutines(res, url, req)");
  });
});

describe("SHOULD 3: Room Box claimed turns on owner's other PC know their group's bots and shared status", () => {
  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    closeJoinedDb();
    closeRoomsDb();
  });

  it("resolves joinedBotShared for synced host bots and finds roomBotIds/sharedBotIds on a Room Box claimed thread", async () => {
    const roomId = "room-box-failover";
    saveJoined(roomId, "hostpc.wink.test", { id: "seat-pc2", name: "Edward" }, "wkg_fixture");
    setJoinedState(roomId, {
      version: 1,
      roomName: "Product Team",
      host: "Edward",
      hostSeats: ["seat-pc2"],
      me: { id: "seat-pc2", name: "Edward", host: true },
      people: [{ id: "p-bob", name: "Bob", works: true }],
      bots: [
        { id: "host-bot-chief", name: "Chief", color: "#4f46e5", shared: true },
        { id: "host-bot-design", name: "Designer", color: "#059669", shared: true },
      ],
      teamBots: [],
      botSyncIds: { "host-bot-chief": "sync-chief", "host-bot-design": "sync-design" },
      instructions: "",
      answers: { kind: "mentions" },
    } as any);

    const localChief = { id: "local-chief", name: "Chief", section: "Work", chiefOfStaff: true };
    const localDesigner = { id: "local-design", name: "Designer", section: "Work" };
    const roomLocalBotId = (syncId: string) => (syncId === "sync-chief" ? localChief.id : syncId === "sync-design" ? localDesigner.id : undefined);

    let claimedThreadId = "";
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const turns = new MyRoomBotTurns({
      client: {
        botSend: async () => ({ ok: true, value: { seq: 2, id: "e2", at: Date.now(), author: { kind: "bot", id: "host-bot-chief", name: "Chief" }, text: "ok" } }),
        botPicture: async () => ({ ok: true, value: { seq: 2, id: "e2", at: Date.now(), author: { kind: "bot", id: "host-bot-chief", name: "Chief" }, text: "" } }),
        file: async () => ({ ok: false, status: 404, error: "none" }),
      },
      bot: (id) => (id === localChief.id ? localChief : id === localDesigner.id ? localDesigner : null),
      busy: () => false,
      hasTask: (_botId, tid) => tid === claimedThreadId,
      createTask: (_botId, _title, claim) => {
        claimedThreadId = "t-claimed-chief-1";
        claim(claimedThreadId);
        return { threadId: claimedThreadId };
      },
      startTurn: async () => { startedResolve(); },
      readOnlyTurns: () => true,
      messagesFor: () => [],
      changed: () => {},
      interrupt: async () => {},
    });

    turns.claimed(roomId, {
      seq: 1,
      id: "e1",
      at: Date.now(),
      author: { kind: "person", id: "p-bob", name: "Bob" },
      text: "@Chief check design",
    }, "host-bot-chief", localChief.id);
    await started;

    // 1. joinedBotShared recognizes shared host bots in state.bots
    const room = turns.roomForThread(claimedThreadId);
    expect(room?.roomId).toBe(roomId);
    expect(joinedBotShared(room!.state!, "host-bot-chief")).toBe(true);
    expect(joinedBotShared(room!.state!, "host-bot-design")).toBe(true);

    // 2. Real sharedBotIds and roomBotIds slices from server/index.ts return both synced host bots
    const helpers = sliceBetween(indexText, "function joinedRoomBots(", "\nfunction visibleBots(", "index.ts");
    const { roomBotIds, sharedBotIds } = evalSlice<{
      roomBotIds: (tid: string) => Set<string>;
      sharedBotIds: (tid: string) => Set<string>;
    }>(
      {
        store: { groupByThread: () => undefined },
        botShared: () => false,
        joinedRoomThreads: new Set([claimedThreadId]),
        myRoomBotTurns: turns,
        myRoomBots,
        syncedRoomBots,
        roomLocalBotId,
        joinedBotShared,
        currentScope: () => ({ role: "owner" }),
        roomReplies: { room: (t: string) => t },
        readByGuests: () => false,
      },
      `${js(helpers)}\nreturn { roomBotIds, sharedBotIds };`,
      "claimed Room Box roomBotIds and sharedBotIds",
    );

    expect(roomBotIds(claimedThreadId)).toEqual(new Set([localChief.id, localDesigner.id]));
    expect(sharedBotIds(claimedThreadId)).toEqual(new Set([localChief.id, localDesigner.id]));

    // Both Chief and Designer stay visible on a guest turn, and Designer does not trigger privateHelper
    const guestPrompt = chiefOfStaffSystemPrompt(localChief.id, [localChief, localDesigner].filter((b) => roomBotIds(claimedThreadId).has(b.id)), false, "", true, true, "guest");
    expect(guestPrompt).toContain("Chief of Staff for the Work section");
    expect(guestPrompt).toContain("Designer");
    expect(sharedBotIds(claimedThreadId).has(localDesigner.id)).toBe(true);
  });
});

describe("Acceptance 5 & 6: no-guest-link parity and guest link lifecycle", () => {
  let store: Store;
  let chiefId: string;
  let peerId: string;
  let roomId: string;
  let groupThreadId: string;

  beforeEach(() => {
    closeRoomsDb();
    closeJoinedDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    store = new Store(() => ({ instanceId: "claude", model: "claude-opus" }));
    chiefId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "Chief", chiefOfStaff: true, autoApprove: true, section: "Work" })!.id;
    peerId = store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "Designer", autoApprove: true, section: "Design" })!.id;
    store.patchBot(store.createBot({}, { seedMessages: false }).id, { name: "PrivateBot", autoApprove: true, section: "Work" });
    roomId = createRoom("Team Room").id;
    groupThreadId = store.createGroup("Team Room", [chiefId, peerId], false, "Work", undefined, { roomId }).threadId;
  });

  afterEach(() => {
    closeJoinedDb();
    closeRoomsDb();
  });

  it("keeps every turn kind identical when no guest link is open, and restores exact behavior after a link closes", async () => {
    const { turnAudience } = await import("./turn-audience.ts");
    const hostLine = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Chief status" });
    const memberLine = appendRoomEntry(roomId, { author: { kind: "person", id: "p-mina", name: "Mina" }, text: "@Chief status" });
    const pressedCard = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "Option A", typed: "" });
    const botHop = appendRoomEntry(roomId, { author: { kind: "bot", id: peerId, name: "Designer" }, text: "@Chief verify" });
    const roomBots = () => new Set([chiefId, peerId]);

    const snapshot = () => ({
      hostTyped: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [hostLine.id], follows: [hostLine.id], untyped: false }, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: () => false, roomBots }),
      memberWork: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [memberLine.id], follows: [memberLine.id], untyped: false }, webhook: false, readOnly: false, guestStarted: true, inGroup: true, sharedBot: () => false, roomBots }),
      memberShared: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [memberLine.id], follows: [memberLine.id], untyped: false }, webhook: false, readOnly: false, guestStarted: true, inGroup: true, sharedBot: () => true, roomBots }),
      memberReadOnly: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [memberLine.id], follows: [memberLine.id], untyped: false }, webhook: false, readOnly: true, guestStarted: true, inGroup: true, sharedBot: () => false, roomBots }),
      routine: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true }, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: () => false, roomBots }),
      webhook: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true }, webhook: true, readOnly: false, guestStarted: false, inGroup: true, sharedBot: () => false, roomBots }),
      pressedCard: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [pressedCard.id], follows: [pressedCard.id], untyped: false }, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: () => false, roomBots }),
      botHop: turnAudience({ botId: chiefId, threadId: groupThreadId, chat: { kind: "hosted", roomId, askedLines: [botHop.id], follows: [botHop.id], untyped: false }, webhook: false, readOnly: false, guestStarted: false, inGroup: true, sharedBot: () => false, roomBots }),
      privateWebhook: turnAudience({ botId: chiefId, threadId: "t-1on1", chat: { kind: "private" }, webhook: true, readOnly: false, guestStarted: false, inGroup: false, sharedBot: () => false, roomBots }),
    });

    const before = snapshot();
    expect(before.hostTyped).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "owner" } });
    expect(before.memberWork).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "member", room: groupThreadId } });
    expect(before.memberShared).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "shared", room: groupThreadId } });
    expect(before.memberReadOnly).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "readOnly" } });
    expect(before.routine).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "owner" } });
    expect(before.webhook).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "webhook" } });
    expect(before.pressedCard).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "owner" } });
    expect(before.botHop).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "owner" } });
    expect(before.privateWebhook).toMatchObject({ forGuests: false, guestRoster: undefined, scope: { role: "webhookTask" } });

    // Non-guest prompts see full section roster and full coordination wording
    const nonGuestChief = chiefOfStaffSystemPrompt(chiefId, store.bots, true, "", true, true);
    expect(nonGuestChief).toContain("PrivateBot");
    expect(nonGuestChief).toContain("Use ask_bot");
    expect(peerAgentsSystemPrompt(true)).toContain("Use ask_bot");

    // Open guest link: non-typed starts switch to guest / webhookGuest, team typed lines keep full roles
    makeVisitorLink(roomId);
    const whileOpen = snapshot();
    expect(whileOpen.hostTyped.scope).toEqual({ role: "owner" });
    expect(whileOpen.memberWork.scope).toEqual({ role: "member", room: groupThreadId });
    expect(whileOpen.memberShared.scope).toEqual({ role: "shared", room: groupThreadId });
    expect(whileOpen.memberReadOnly.scope).toEqual({ role: "readOnly" });
    expect(whileOpen.routine.scope).toEqual({ role: "guest", room: groupThreadId });
    expect(whileOpen.webhook.scope).toEqual({ role: "webhookGuest", room: groupThreadId });
    expect(whileOpen.pressedCard.scope).toEqual({ role: "guest", room: groupThreadId });
    expect(whileOpen.botHop.scope).toEqual({ role: "guest", room: groupThreadId });

    // Close guest link again: every turn kind returns to exact pre-link state
    endVisitorLink(roomId);
    expect(snapshot()).toEqual(before);
  });

  it("snapshots audience at turn start when a guest link opens mid-turn, and applies guest audience immediately to the next turn or chained hop", async () => {
    const { turnAudience } = await import("./turn-audience.ts");
    const roomBots = () => new Set([chiefId, peerId]);

    // Turn A starts before guest link is open
    const turnA = turnAudience({
      botId: chiefId,
      threadId: groupThreadId,
      chat: { kind: "hosted", roomId, askedLines: [], follows: [], untyped: true },
      webhook: false,
      readOnly: false,
      guestStarted: false,
      inGroup: true,
      sharedBot: () => false,
      roomBots,
    });
    expect(turnA).toMatchObject({ guestLinkOpen: false, forGuests: false, scope: { role: "owner" } });

    // Guest link opens while Turn A is still running
    makeVisitorLink(roomId);

    // Turn A's already-resolved audience stays stable while it finishes (no mid-turn tool mutation or CLI respawn)
    expect(turnA.forGuests).toBe(false);
    expect(turnA.scope).toEqual({ role: "owner" });

    // Any chained hop or next non-typed turn started after makeVisitorLink immediately gets guest audience
    const hopEntry = appendRoomEntry(roomId, { author: { kind: "bot", id: chiefId, name: "Chief" }, text: "@Designer follow up" });
    const nextHop = turnAudience({
      botId: peerId,
      threadId: groupThreadId,
      chat: { kind: "hosted", roomId, askedLines: [hopEntry.id], follows: [hopEntry.id], untyped: false },
      webhook: false,
      readOnly: false,
      guestStarted: false,
      inGroup: true,
      sharedBot: () => false,
      roomBots,
    });
    expect(nextHop).toMatchObject({ guestLinkOpen: true, forGuests: true, scope: { role: "guest", room: groupThreadId }, guestRoster: roomBots() });
  });
});
