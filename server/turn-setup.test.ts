import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { ownerSearchOpen } from "./one-mind.ts";
import { autoOwnerTurn, turnStartedByUser } from "./turn-context.ts";
import { renderSkillInstructions } from "./skill-library.ts";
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
    ["direct", 0, 0, true], ["peer", 0, 1, true], ["room", 1, 0, true], ["peer room", 1, 1, true],
    ["unsupported", 0, 0, false], ["unsupported room", 1, 1, false],
  ] as const)("mounts agents by capability for %s turns", (_, index, depth, capable) => {
    const mounts = nodes(ts.isIfStatement).filter((node) => node.thenStatement.getText(source).includes("integrations.agents = agentsIntegration("));
    expect(mounts).toHaveLength(2);
    const integration = nodes(ts.isFunctionDeclaration).find((node) => node.name?.text === "agentsIntegration")!;
    const script = ts.transpileModule(integration.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const agentsIntegration = new Function("process", "agentsProxyPath", "AGENTS_NODE_FLAG", "PORT", "commsCallers", "teamReports", `${script}; return agentsIntegration;`)(
      process, "/agents-proxy.ts", { ELECTRON_RUN_AS_NODE: "1" }, 8799,
      { token: () => "fixture-token" }, { member: () => true },
    );
    const integrations: Record<string, { env: Record<string, string> }> = {};
    const run = new Function("integrations", "instance", "bot", "threadId", "commsDepth", "hop", "MAX_COMMS_DEPTH", "agentsIntegration", "searchable", "works", "readOnly", "handoff", "importMemory", "opts", "guestReadOnly", "ownerSearchListed", "notOwnerChats", mounts[index]!.getText(source));
    run(integrations, { adapter: { capabilities: { agentsMcp: capable } } }, { id: "peer" }, "peer-thread", depth, depth, 1, agentsIntegration, false, true, false, null, { tool: false }, {}, false, () => false, () => new Set());
    if (capable) expect(integrations.agents?.env).toMatchObject({
      OMB_BOT_ID: "peer", OMB_THREAD_ID: "peer-thread", OMB_COMMS_TOKEN: "fixture-token", OMB_TURN_DEPTH: String(depth),
      OMB_TEAM_REPORTS: "1",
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
    new Function("integrations", "instance", "bot", "threadId", "hop", "agentsIntegration", "searchable", "works", "handoff", "guestAsked",
      `const guestReadOnly = ${guest.initializer!.getText(source)}; ${room.getText(source)}`)(
      integrations, { adapter: { capabilities: { agentsMcp: true } } }, { id: "b", autoApprove }, "t", 0, agentsIntegration, false, works, null, guestAsked);
    expect(integrations.agents?.env.OMB_READ_ONLY_TURN === "1").toBe(readOnly);
  });

  it.each([
    ["wake", true, { automationSource: "wake" }, true],
    ["routine", true, { automationSource: "schedule" }, true],
    ["helper report", true, { cardContinuation: true }, true],
    ["Ask wake", false, { automationSource: "wake" }, false],
    ["guest wake", true, { automationSource: "wake", guest: {} }, false],
    ["peer", true, { commsDepth: 1 }, false],
    ["peer whose asker could search", false, { commsDepth: 1, ownerChats: true }, true],
  ] as const)("grants chat search for a %s according to the current turn", (_, autoApprove, opts, open) => {
    const grant = nodes(ts.isExpressionStatement).find((node) => node.getText(source).startsWith("grantSearch(bot.id, threadId, integrations.agents"))!;
    const grantSearch = vi.fn();
    new Function("grantSearch", "bot", "threadId", "integrations", "ownerSearchOpen", "notOwnerChats", "turnStartedByUser", "opts", "readOnly", "userMessage", "autoOwnerTurn", grant.getText(source))(
      grantSearch, { id: "b", threadId: "t", autoApprove }, "t", { agents: { env: { OMB_OWNER_CHATS: "1" } } }, ownerSearchOpen, () => new Set(), turnStartedByUser, opts, false, { id: "ask" }, autoOwnerTurn,
    );
    expect(grantSearch).toHaveBeenCalledWith("b", "t", open, "ask");
  });

  it("stops a typed turn's search short of its own ask when a second send folds in first", () => {
    const grant = nodes(ts.isExpressionStatement).find((node) => node.getText(source).startsWith("grantSearch(bot.id, threadId, integrations.agents"))!;
    const ask = { id: "ask", role: "user" };
    const grantSearch = vi.fn();
    new Function("grantSearch", "bot", "threadId", "integrations", "ownerSearchOpen", "notOwnerChats", "turnStartedByUser", "opts", "readOnly", "store", "userMessage", "autoOwnerTurn", grant.getText(source))(
      grantSearch, { id: "b" }, "t", { agents: { env: { OMB_OWNER_CHATS: "1" } } }, () => true, () => new Set(), () => true, {}, false,
      { activePath: () => [ask, { id: "folded", role: "user" }] }, ask, autoOwnerTurn,
    );
    expect(grantSearch).toHaveBeenCalledWith("b", "t", true, "ask");
  });

  it("mounts no agents for web_read's borrowed reader", () => {
    const mount = nodes(ts.isIfStatement).find((node) => node.thenStatement.getText(source).includes("integrations.agents = agentsIntegration(bot.id, threadId, commsDepth"))!;
    const integrations: Record<string, unknown> = {};
    new Function("integrations", "instance", "bot", "threadId", "commsDepth", "readOnly", "importMemory", "agentsIntegration", "opts", mount.getText(source))(
      integrations, { adapter: { capabilities: { agentsMcp: true } } }, { id: "reader" }, "reader-thread", 1, true, false, () => ({}), { webReader: true },
    );
    expect(integrations.agents).toBeUndefined();
  });

  it.each([0, 1])("enables peer coordination with agents mounted on path %s", (index) => {
    const declarations = nodes(ts.isVariableDeclaration);
    const gate = declarations.filter((node) => node.name.getText(source) === "canMessage")[index];
    const coordination = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "chiefOfStaffSystemPrompt")[index]!;
    const evaluate = new Function("integrations", "commsDepth", "hop", "MAX_COMMS_DEPTH", "works", "readOnly", `const canMessage = ${gate?.initializer?.getText(source) ?? "Boolean(integrations.agents)"}; return ${coordination.arguments[2]!.getText(source)};`);
    expect(evaluate({ agents: {} }, 0, 0, 1, true, false)).toBe(true);
    expect(evaluate({ agents: {} }, 1, 1, 1, true, false)).toBe(true);
    expect(evaluate({ agents: {} }, 0, 0, 1, false, true)).toBe(false);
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
    const run = new Function("deps", `return (async () => { let watch, registration; const { checkpoints, checkpointCwd, bot, threadId, checkPreparation, rewound, watchdog, turnRegistry, verifyDoc, text, commsDepth, rootId, dispatchAdapterTurn, turnStartedByUser, opts, integrations, importOpen } = deps; ${script} })();`);
    const pending = run({
      checkpoints: { snapshot }, checkpointCwd: "/project", bot: { id: "bot" }, threadId: "thread",
      checkPreparation: vi.fn(), rewound: false, watchdog: { watch: vi.fn() }, turnRegistry: { prepare: vi.fn() }, verifyDoc: { fixTurn: () => undefined }, text: "", commsDepth: 0, rootId: null, dispatchAdapterTurn, turnStartedByUser: () => true, opts: undefined, integrations: {}, importOpen: false,
    });
    await Promise.resolve();
    expect(snapshot).not.toHaveBeenCalled();
    expect(dispatchAdapterTurn).toHaveBeenCalledOnce();
    await pending;
  });

  it.each([["direct", 0], ["room", 1]] as const)("loads old workspace skills in the %s bot prompt", (_, index) => {
    const workspace = workspaceDir(`prompt-${index}`);
    mkdirSync(join(workspace, "skills", "review"), { recursive: true });
    writeFileSync(join(workspace, "skills", "skills.json"), JSON.stringify({
      review: { description: "Review an existing project", enabled: true },
    }));
    writeFileSync(join(workspace, "skills", "review", "SKILL.md"), "Review the project carefully.");
    const calls = nodes(ts.isCallExpression).filter((node) =>
      node.expression.getText(source) === "renderSkillInstructions" && node.arguments[0]?.getText(source) === "selectedSkills");
    expect(calls).toHaveLength(2);
    const render = new Function("renderSkillInstructions", "selectedSkills", "worksInWorkspace", "opts", "privateWorkspace", "workspace", `return ${calls[index]!.getText(source)};`);
    const prompt = render(renderSkillInstructions, [], true, undefined, workspace, workspace);
    expect(prompt).toContain("- review: Review an existing project");
    expect(prompt).toContain(JSON.stringify(join(workspace, "skills")));
    expect(render(renderSkillInstructions, [], false, undefined, undefined, undefined)).toBe("");
  });
});
