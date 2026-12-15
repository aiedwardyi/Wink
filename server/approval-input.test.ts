import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { autoVerdict, guardInput, type AutoApprover } from "./auto-approve.ts";

const source = (path: string) => ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const js = (text: string) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;

function find(root: ts.Node, matches: (node: ts.Node) => boolean): ts.Node {
  let found: ts.Node | undefined;
  const walk = (node: ts.Node) => {
    if (matches(node)) found = node;
    else ts.forEachChild(node, walk);
  };
  walk(root);
  if (!found) throw new Error("approval source missing");
  return found;
}

function opened(driver: string, input: Record<string, unknown>, tool = "Bash", attendedDesktop = false) {
  const file = source(`./drivers/${driver}.ts`);
  const event = find(file, (node) => ts.isCallExpression(node) && node.expression.getText(file) === "emit"
    && !!node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])
    && node.arguments[0].properties.some((prop) => ts.isPropertyAssignment(prop) && prop.name.getText(file) === "type" && prop.initializer.getText(file) === '"request.opened"')
    && !node.arguments[0].properties.some((prop) => ts.isPropertyAssignment(prop) && prop.name.getText(file) === "requestType" && prop.initializer.getText(file) === '"question"')) as ts.CallExpression;
  const helpers = driver === "claude" ? ["askArgs", "askSummary"].map((name) => find(file, (node) => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(file)).join("\n") : "";
  const scope = {
    base: () => ({ threadId: "thread" }), threadId: "thread", eventTurnId: "turn", turnId: "turn", requestId: "request",
    ask: { id: "request", kind: "permission", tool, input }, tool, summary: String(input.command ?? "tool").slice(0, 200),
    approvalScope: attendedDesktop ? "local-computer" : undefined, controlsHost: attendedDesktop, turn: { attended: attendedDesktop }, unattended: true, inputDigest: () => "digest", guardInput,
    params: driver === "msp/runtime" ? { ...input, rawArgs: input.command, toolName: tool } : input,
    toolCall: { rawInput: input }, args: String(input.command ?? "tool"), isQuestion: false, isMcpElicitation: false, choices: [],
  };
  if (driver !== "claude") {
    const summary = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === "summary" && !!node.initializer
      && (driver === "codex" ? node.initializer.getText(file).includes("isMcpElicitation") : driver === "msp/runtime" ? node.initializer.getText(file).includes("params?.rawArgs") : node.initializer.getText(file) === "args.slice(0, 200)")) as ts.VariableDeclaration;
    scope.summary = new Function(...Object.keys(scope), js(`return (${summary.initializer!.getText(file)});`))(...Object.values(scope));
  }
  return new Function(...Object.keys(scope), js(`${helpers}\nreturn (${event.arguments[0].getText(file)});`))(...Object.values(scope));
}

const index = source("./index.ts");
const verdict = find(index, (node) => ts.isVariableDeclaration(node) && node.name.getText(index) === "verdict"
  && !!node.initializer && node.initializer.getText(index).includes("autoVerdict(asker")) as ts.VariableDeclaration;

function decide(event: Record<string, unknown>, unattended = true, bot: AutoApprover = { autoApprove: true }) {
  const scope = {
    permission: true, asker: bot, event, readOnly: false, cardless: false, unattended, autoVerdict, turnCwdByThread: new Map(),
  };
  return new Function(...Object.keys(scope), js(`return (${verdict.initializer!.getText(index)});`))(...Object.values(scope)) as ReturnType<typeof autoVerdict>;
}

describe("approval input", () => {
  for (const driver of ["claude", "codex", "acp/core", "msp/runtime"]) {
    it(`${driver} gives scheduled Auto commands the same answer as typed commands`, () => {
      for (const command of ["git status", "git reset --hard", "a".repeat(65_536)]) {
        const event = opened(driver, { command });
        expect(decide(event)).toEqual(decide(event, false));
      }
    });
  }

  it.each(["unreadable", "too-large"])("uses the desktop approval mode when input is %s", (actionRefused) => {
    const event = { requestId: "request", tool: "computer", summary: "type", approvalScope: "local-computer", actionRefused };
    for (const unattended of [true, false]) {
      expect(decide(event, unattended).source).toBe("auto-mode");
      expect(decide(event, unattended, { autoApprove: false }).approve).toBeNull();
    }
  });

  it("keeps attended Auto and remembered command grants", () => {
    const event = opened("claude", { command: "git reset --hard" });
    expect(decide(event, false)).toMatchObject({ source: "auto-mode" });
    expect(decide(opened("claude", { command: "git status" }), false, { autoApprove: false, alwaysAllow: ["Bash:git"] })).toMatchObject({ source: "always-allow" });
  });

  for (const driver of ["codex", "acp/core"]) {
    it(`${driver} preserves the attended desktop verdict`, () => {
      expect(decide(opened(driver, { command: "echo safe", script: "git reset --hard" }, "Bash", true), false)).toMatchObject({ source: "auto-mode" });
    });
  }
});
