import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { renderSkillInstructions } from "./skill-library.ts";
import { mayUseTool } from "./tool-access.ts";
import { TurnWatchdog } from "./turn-watchdog.ts";
import { workspaceDir } from "./workspace.ts";

const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);

function nodes<T extends ts.Node>(guard: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  function visit(node: ts.Node) {
    if (guard(node)) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

describe("turn setup", () => {
  it.each([
    ["direct", 0, 0, true, false], ["peer", 0, 1, true, false], ["room", 1, 0, true, false], ["peer room", 1, 1, true, false],
    ["unsupported", 0, 0, false, false], ["unsupported room", 1, 1, false, false], ["reply-only room", 1, 0, true, true],
  ] as const)("mounts agents by capability for %s turns", (_, index, depth, capable, replyOnly) => {
    const mounts = nodes(ts.isIfStatement).filter((node) => node.thenStatement.getText(source).includes("integrations.agents = agentsIntegration("));
    expect(mounts).toHaveLength(2);
    const integration = nodes(ts.isFunctionDeclaration).find((node) => node.name?.text === "agentsIntegration")!;
    const script = ts.transpileModule(integration.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const agentsIntegration = new Function("process", "agentsProxyPath", "AGENTS_NODE_FLAG", "PORT", "commsCallers", "teamReports", "MAX_COMMS_DEPTH", `${script}; return agentsIntegration;`)(
      process, "/agents-proxy.ts", { ELECTRON_RUN_AS_NODE: "1" }, 8799,
      { token: () => "fixture-token" }, { prompt: () => "" }, 4,
    );
    const integrations: Record<string, { env: Record<string, string> }> = {};
    const run = new Function("integrations", "instance", "bot", "threadId", "commsDepth", "hop", "MAX_COMMS_DEPTH", "agentsIntegration", "searchable", "works", "readOnly", "handoff", "importMemory", "opts", "guestReadOnly", "ownerSearchListed", "notOwnerChats", "replyOnly", "token", "roomToken", "role", "mayUseTool", mounts[index]!.getText(source));
    run(integrations, { adapter: { capabilities: { agentsMcp: capable } } }, { id: "peer" }, "peer-thread", depth, depth, 4, agentsIntegration, false, true, false, null, { tool: false }, {}, false, () => false, () => new Set(), replyOnly, undefined, undefined, "owner", mayUseTool);
    if (capable && !replyOnly) expect(integrations.agents?.env).toMatchObject({
      OMB_BOT_ID: "peer", OMB_THREAD_ID: "peer-thread", OMB_COMMS_TOKEN: "fixture-token", OMB_TURN_DEPTH: String(depth), OMB_MAX_COMMS_DEPTH: "4",
    });
    else expect(integrations.agents).toBeUndefined();
  });

  it.each([
    ["the owner", false, false, true, false],
    ["a teammate who works, on an Auto bot", true, true, true, false],
    ["a teammate who works, on an Ask bot", true, false, true, true],
    ["a teammate who can't make bots work", true, true, false, true],
  ] as const)("mounts the room's Wink tools read-only exactly when the turn is read-only for %s", (_, guestAsked, autoApprove, works, readOnly) => {
    const room = nodes(ts.isIfStatement).filter((node) => node.thenStatement.getText(source).includes("integrations.agents = agentsIntegration("))[1]!;
    const guest = nodes(ts.isVariableDeclaration).find((node) => node.name.getText(source) === "guestReadOnly")!;
    const integrations: Record<string, { env: Record<string, string> }> = {};
    const agentsIntegration = (...args: unknown[]) => ({ env: args[4] ? { OMB_READ_ONLY_TURN: "1" } : {} });
    new Function("integrations", "instance", "bot", "threadId", "hop", "agentsIntegration", "searchable", "works", "handoff", "guestAsked", "replyOnly", "roomToken", "role",
      `const guestReadOnly = ${guest.initializer!.getText(source)}; ${room.getText(source)}`)(
      integrations, { adapter: { capabilities: { agentsMcp: true } } }, { id: "b", autoApprove }, "t", 0, agentsIntegration, false, works, null, guestAsked, false, "room", guestAsked ? "shared" : "owner");
    expect(integrations.agents?.env.OMB_READ_ONLY_TURN === "1").toBe(readOnly);
  });

  it("stops a typed turn's search short of its own ask when a second send folds in first", () => {
    const grant = nodes(ts.isExpressionStatement).find((node) => node.getText(source).startsWith("grantSearch(bot.id, threadId, integrations.agents"))!;
    const ask = { id: "ask", role: "user" };
    const grantSearch = vi.fn();
    new Function("grantSearch", "bot", "threadId", "integrations", "ownerSearchOpen", "notOwnerChats", "turnStartedByUser", "opts", "readOnly", "store", "userMessage", grant.getText(source))(
      grantSearch, { id: "b" }, "t", { agents: { env: { OMB_OWNER_CHATS: "1" } } }, () => true, () => new Set(), () => true, {}, false,
      { activePath: () => [ask, { id: "folded", role: "user" }] }, ask,
    );
    expect(grantSearch).toHaveBeenCalledWith("b", "t", true, "ask");
  });

  it.each([true, false])("passes on chat search only when the sender had it (%s)", (ownerChats) => {
    const grant = nodes(ts.isExpressionStatement).find((node) => node.getText(source).startsWith("grantSearch(bot.id, threadId, integrations.agents"))!;
    const grantSearch = vi.fn();
    new Function("grantSearch", "bot", "threadId", "integrations", "ownerSearchOpen", "notOwnerChats", "turnStartedByUser", "opts", "readOnly", "userMessage", grant.getText(source))(
      grantSearch, { id: "b" }, "t", { agents: { env: { OMB_OWNER_CHATS: "1" } } }, (_bot: unknown, _id: string, _skip: unknown, allowed: boolean) => allowed,
      () => new Set(), () => false, { commsDepth: 1, ownerChats }, false, { id: "ask" },
    );
    expect(grantSearch).toHaveBeenCalledWith("b", "t", ownerChats, "ask");
  });

  it("mounts no agents for web_read's borrowed reader", () => {
    const mount = nodes(ts.isIfStatement).find((node) => node.thenStatement.getText(source).includes("integrations.agents = agentsIntegration(bot.id, threadId, commsDepth"))!;
    const integrations: Record<string, unknown> = {};
    new Function("integrations", "instance", "bot", "threadId", "commsDepth", "readOnly", "importMemory", "agentsIntegration", "opts", "session", mount.getText(source))(
      integrations, { adapter: { capabilities: { agentsMcp: true } } }, { id: "reader" }, "reader-thread", 1, true, false, () => ({}), { webReader: true },
    );
    expect(integrations.agents).toBeUndefined();
  });

  it.each([0, 1])("keeps coordination limits with agents mounted on path %s", (index) => {
    const declarations = nodes(ts.isVariableDeclaration);
    const gate = declarations.filter((node) => node.name.getText(source) === "canMessage")[index];
    const coordination = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "chiefOfStaffSystemPrompt")[index]!;
    const evaluate = new Function("integrations", "commsDepth", "hop", "MAX_COMMS_DEPTH", "works", "readOnly", "role", "mayUseTool", `const canMessage = ${gate?.initializer?.getText(source) ?? "Boolean(integrations.agents)"}; return ${coordination.arguments[2]!.getText(source)};`);
    expect(evaluate({ agents: {} }, 0, 0, 4, true, false, "owner", mayUseTool)).toBe(true);
    expect(evaluate({ agents: {} }, 1, 1, 4, true, false, "owner", mayUseTool)).toBe(true);
    expect(evaluate({ agents: {} }, 4, 4, 4, true, false, "owner", mayUseTool)).toBe(false);
    expect(evaluate({ agents: {} }, 0, 0, 4, false, true, "readOnly", mayUseTool)).toBe(false);
  });

  // The proxy keeps the short tool list exactly when this is true, and the prompt drops the matching guidance.
  it("limits a 1:1 turn only when it answers another bot for a guest, a webhook, a read-only ask or an unknown asker", () => {
    const gate = nodes(ts.isVariableDeclaration).filter((node) => node.name.getText(source) === "peerLimited")[0]!;
    const limited = new Function("commsDepth", "readOnly", "webhook", "opts", `return ${gate.initializer!.getText(source)};`);
    expect(limited(1, false, false, { peerForum: { scope: "private" } })).toBe(false);
    expect(limited(1, false, false, { peerForum: { scope: "room" } })).toBe(false);
    for (const scope of ["guest", "closed", undefined]) expect(limited(1, false, false, { peerForum: { scope } })).toBe(true);
    expect(limited(1, false, false, {})).toBe(true);
    expect(limited(1, false, true, { peerForum: { scope: "private" } })).toBe(true);
    expect(limited(1, true, false, { peerForum: { scope: "private" } })).toBe(true);
    for (const flag of [false, true]) expect(limited(0, flag, flag, undefined)).toBe(false);
  });

  it("lets a bot answering another bot read the PC load in the owner's own chats only", () => {
    const refusal = nodes(ts.isIfStatement).find((node) => node.thenStatement.getText(source).includes("PC load is only available") && node.getText(source).startsWith("if (callerForumScope("))!;
    const refused = (scope: string, limited: boolean, chats: string[]) => new Function("callerForumScope", "turnRegistry", "ownerChats", "notOwnerChats", "bot", "botId", "threadId", `return ${refusal.expression.getText(source)};`)(
      () => scope, { current: () => ({ limited }) }, () => chats, () => new Set(), {}, "quill", "chat");
    expect(refused("private", false, ["chat"])).toBe(false);
    expect(refused("private", true, ["chat"])).toBe(true);
    expect(refused("private", false, [])).toBe(true);
    for (const scope of ["guest", "room", "closed"]) expect(refused(scope, false, ["chat"])).toBe(true);
  });

  it("gives a room turn that answers another bot its chain's Forum scope, unless it is limited", () => {
    const spread = nodes(ts.isSpreadAssignment).find((node) => node.getText(source).includes("chainForum("))!;
    const scope = (hop: number, peerLimited: boolean) => new Function("hop", "peerLimited", "chainForum", "spoken", "group", "threadId", "roomThreadId", `return { ${spread.getText(source)} };`)(
      hop, peerLimited, (_spoken: Set<string>, _hosted: boolean, id: string) => id, new Set(), {}, "slot", "group");
    expect(scope(1, false)).toEqual({ peerForum: "group" });
    expect(scope(1, true)).toEqual({});
    expect(scope(0, false)).toEqual({});
  });

  it("checks who started a hosted reply in the room thread", () => {
    const owner = nodes(ts.isPropertyAssignment).find(node => node.name.getText(source) === "asOwner" && node.getText(source).includes("dispatchedInstructionId"))!;
    expect(owner.getText(source)).toContain("store.row(roomThreadId, dispatchedInstructionId");
  });

  it("limits a room turn only when it answers another bot for a guest, a webhook or a read-only ask", () => {
    const gate = nodes(ts.isVariableDeclaration).filter((node) => node.name.getText(source) === "peerLimited")[1]!;
    const gated = new Function("group", "bot", "botShared", "hop", "works", "guestReadOnly", "webhook", "guestChain", "unshared", `return ${gate.initializer!.getText(source)};`);
    const limited = (...turn: unknown[]) => gated({ hosted: { roomId: "room" } }, { id: "quill" }, () => false, ...turn);
    const shared = (...turn: unknown[]) => gated({ hosted: { roomId: "room" } }, { id: "quill" }, (room: string, id: string) => room === "room" && id === "quill", ...turn);
    expect(limited(1, true, false, false, false)).toBe(false);
    expect(limited(2, true, false, false, false)).toBe(false);
    expect(limited(1, false, false, false, false)).toBe(true);
    expect(limited(1, true, true, false, false)).toBe(true);
    expect(limited(1, true, false, true, false)).toBe(true);
    expect(limited(1, true, false, false, true)).toBe(true);
    expect(limited(0, false, true, true, true)).toBe(false);
    // shared with everyone: a teammate's chain leaves it its tools, as that teammate's own line does
    expect(shared(1, true, false, false, true)).toBe(false);
    for (const turn of [[1, false, false, false, true], [1, true, true, false, true], [1, true, false, true, true], [1, true, false, false, true, true]]) expect(shared(...turn)).toBe(true);
  });

  it("reminds of finished helpers only in a turn the owner's side asked for", () => {
    const [own, room] = nodes(ts.isVariableDeclaration).filter((node) => node.name.getText(source) === "finishedPanes")
      .map((node) => new Function("scope", `with (scope) { return ${node.initializer!.getText(source)}; }`));
    const told = (turn: typeof own, scope: { webhook?: boolean; forGuests?: boolean; guestStartedTurn?: (botId: string, threadId: string) => boolean; integrations?: { terminal?: string }; commsDepth?: number; opts?: { peerForum: { scope?: string } } } = {}) => turn!({
      integrations: { terminal: "pane" }, terminalBridgeAccess: null, bot: { id: "bot" }, threadId: "chat", webhook: false, commsDepth: 0, opts: undefined,
      guestStartedTurn: () => false, finishedPanesNotice: () => "told", forGuests: false, ...scope,
    }) === "told";
    for (const turn of [own, room]) {
      expect(told(turn)).toBe(true);
      expect(told(turn, { webhook: true })).toBe(false);
      expect(told(turn, { forGuests: true })).toBe(false);
      expect(told(turn, { guestStartedTurn: (botId: string, threadId: string) => botId === "bot" && threadId === "chat" })).toBe(false);
      expect(told(turn, { integrations: {} })).toBe(false);
    }
    for (const [scope, reminds] of [["private", true], ["room", true], ["guest", false], ["closed", false], [undefined, false]] as const) {
      expect(told(own, { commsDepth: 1, opts: { peerForum: { scope } } }), String(scope)).toBe(reminds);
    }
  });

  it("dispatches without waiting for a workspace snapshot", async () => {
    const declarations = nodes(ts.isVariableDeclaration);
    const setupEnd = declarations.find((node) => node.name.getText(source) === "showImagePrompt")!;
    const dispatch = declarations.find((node) => node.name.getText(source) === "started" && node.initializer?.getText(source).startsWith("await dispatchAdapterTurn("))!;
    const prefix = source.text.slice(setupEnd.parent.parent.end, dispatch.parent.parent.getStart(source));
    const script = ts.transpileModule(`${prefix}\nawait dispatchAdapterTurn(threadId, async () => {});`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    const dispatchAdapterTurn = vi.fn(async () => true);
    const snapshot = vi.fn(() => new Promise(() => {}));
    const run = new Function("deps", `return (async () => { let watch, registration; const webhook = false, taskOnly = false; const { checkpoints, checkpointCwd, bot, threadId, checkPreparation, rewound, watchdog, turnRegistry, verifyDoc, text, commsDepth, rootId, dispatchAdapterTurn, turnStartedByUser, opts, integrations, importOpen, isUnattended, resumedLine } = deps; ${script} })();`);
    const pending = run({
      checkpoints: { snapshot }, checkpointCwd: "/project", bot: { id: "bot" }, threadId: "thread",
      checkPreparation: vi.fn(), rewound: false, watchdog: { watch: vi.fn() }, turnRegistry: { prepare: vi.fn() }, verifyDoc: { fixTurn: () => undefined }, text: "", commsDepth: 0, rootId: null, dispatchAdapterTurn, turnStartedByUser: () => true, opts: undefined, integrations: {}, importOpen: false, isUnattended: () => false, resumedLine: () => undefined,
    });
    await Promise.resolve();
    expect(snapshot).not.toHaveBeenCalled();
    expect(dispatchAdapterTurn).toHaveBeenCalledOnce();
    await pending;
  });

  it("starts the no-activity clock once a running AI update is over", async () => {
    const declarations = nodes(ts.isVariableDeclaration);
    const setupEnd = declarations.find((node) => node.name.getText(source) === "showImagePrompt")!;
    const dispatch = declarations.find((node) => node.name.getText(source) === "started" && node.initializer?.getText(source).startsWith("await dispatchAdapterTurn("))!;
    const prefix = source.text.slice(setupEnd.parent.parent.end, dispatch.parent.parent.getStart(source));
    const { statements } = nodes(ts.isBlock).find((node) => ts.isArrowFunction(node.parent) && node.parent.parent.parent === dispatch.initializer)!;
    const opening = statements.slice(0, statements.findIndex((node) => node.getText(source).startsWith("const live = "))).map((node) => node.getText(source)).join("\n");
    const script = ts.transpileModule(`${prefix}\nawait dispatchAdapterTurn(threadId, async () => { ${opening} });`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    let now = 0;
    const onStall = vi.fn();
    const watchdog = new TurnWatchdog({ stallMs: 20, checkMs: 60_000, onStall, onQuiet: vi.fn(), now: () => now });
    let updated!: () => void;
    const update = new Promise<void>((resolve) => { updated = resolve; });
    const run = new Function("scope", `return (async () => { with (scope) { ${script} } })();`);
    const turn = run({
      watch: undefined, registration: undefined, webhook: false, taskOnly: false, bot: { id: "bot" }, threadId: "thread", checkPreparation: vi.fn(), rewound: false, watchdog, turnRegistry: { prepare: vi.fn() },
      verifyDoc: { fixTurn: () => undefined }, text: "", commsDepth: 0, rootId: null, dispatchAdapterTurn: (_threadId: string, send: () => Promise<void>) => update.then(send),
      turnStartedByUser: () => true, opts: undefined, integrations: {}, importOpen: false, isUnattended: () => false, resumedLine: () => undefined,
    });
    now = 25;
    watchdog.sweep();
    expect(onStall).not.toHaveBeenCalled();
    updated();
    await turn;
    now += 19;
    watchdog.sweep();
    expect(onStall).not.toHaveBeenCalled();
    now += 1;
    watchdog.sweep();
    expect(onStall).toHaveBeenCalledOnce();
  });

  it.each([["direct", 0], ["room", 1]] as const)("loads old workspace skills in the %s bot prompt", (_, index) => {
    const workspace = workspaceDir(`prompt-${index}`);
    mkdirSync(join(workspace, "skills", "review"), { recursive: true });
    writeFileSync(join(workspace, "skills", "skills.json"), JSON.stringify({
      review: { description: "Review an existing project", enabled: true },
    }));
    writeFileSync(join(workspace, "skills", "review", "SKILL.md"), "Review the project carefully.");
    const calls = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "renderSkillInstructions");
    expect(calls).toHaveLength(2);
    const render = new Function("renderSkillInstructions", "selectedSkills", "worksInWorkspace", "opts", "privateWorkspace", "workspace", `return ${calls[index]!.getText(source)};`);
    const prompt = render(renderSkillInstructions, [], true, undefined, workspace, workspace);
    expect(prompt).toContain("- review: Review an existing project");
    expect(prompt).toContain(JSON.stringify(join(workspace, "skills")));
    expect(render(renderSkillInstructions, [], false, undefined, undefined, undefined)).toBe("");
  });
});
