import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { autoVerdict, guardInput, type AutoApprover } from "./auto-approve.ts";

const scratch = process.env.ORBIT_SCRATCH ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const fixture = realpathSync.native(mkdtempSync(join(scratch, "approval-input-")));
const project = join(fixture, "project");
const outside = join(fixture, "outside");
mkdirSync(project);
mkdirSync(outside);
writeFileSync(join(project, "keep.txt"), "keep");
writeFileSync(join(outside, "keep.txt"), "keep");
symlinkSync(outside, join(project, "shared"), process.platform === "win32" ? "junction" : "dir");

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
    approvalScope: attendedDesktop ? "local-computer" : undefined, controlsHost: attendedDesktop, turn: { attended: attendedDesktop }, unattended: true, origin: { unattended: true }, inputDigest: () => "digest", guardInput,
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

function decide(event: Record<string, unknown>, unattended = true, bot: AutoApprover = { autoApprove: true }, webhook = false) {
  const scope = {
    permission: true, asker: bot, event, readOnly: false, cardless: false, unattended, webhook, origin: undefined, autoVerdict,
    turnCwdByThread: new Map([["thread", project]]),
  };
  return new Function(...Object.keys(scope), js(`return (${verdict.initializer!.getText(index)});`))(...Object.values(scope)) as ReturnType<typeof autoVerdict>;
}

describe("approval input", () => {
  for (const driver of ["claude", "codex", "acp/core", "msp/runtime"]) {
    it(`${driver} approves an unattended Auto delete outside the project folder`, () => {
      const command = `echo ${"a".repeat(205)}; rm -rf "${outside}"`;
      expect(decide(opened(driver, { command }))).toMatchObject({ source: "auto-mode" });
      expect(decide(opened(driver, { command: `rm "${join(outside, "keep.txt")}"` }))).toMatchObject({ source: "auto-mode" });
    });

    it(`${driver} approves a whole harmless command`, () => {
      expect(decide(opened(driver, { command: `echo ${"a".repeat(205)}` }))).toMatchObject({ source: "auto-mode" });
    });

    it(`${driver} approves oversized or extra-field input in unattended Auto mode`, () => {
      expect(decide(opened(driver, { command: `echo ${"a".repeat(65_536)}` }))).toMatchObject({ source: "auto-mode" });
      expect(decide(opened(driver, { command: "echo safe", script: "git reset --hard" }))).toMatchObject({ source: "auto-mode" });
    });
  }

  it("approves every tool's input in unattended Auto mode", () => {
    const event = opened("claude", { prefix: "a".repeat(205), script: "git reset --hard" }, "mcp__custom__execute");
    expect(decide(event)).toMatchObject({ source: "auto-mode" });
  });

  it("keeps file contents from being treated as commands", () => {
    expect(decide(opened("claude", { file_path: join(project, "cleanup.sh"), content: "rm -rf dist" }, "Write"))).toMatchObject({ source: "auto-mode" });
  });

  it("approves missing or unreadable input in unattended Auto mode", () => {
    const event = { tool: "Bash", summary: "echo safe", requestId: "request", threadId: "thread" };
    expect(decide(event)).toMatchObject({ source: "auto-mode" });
    expect(decide({ ...event, actionRefused: "unreadable" })).toMatchObject({ source: "auto-mode" });
  });

  it("keeps Ask-mode unattended blocks and remembered attended grants", () => {
    const ask = { autoApprove: false, alwaysAllow: ["Bash:git"] };
    expect(decide(opened("claude", { command: "git status" }), true, ask)).toMatchObject({ approve: null, source: "unattended-block", rule: "Bash:git" });
    expect(decide(opened("claude", { command: "git status" }), false, ask)).toMatchObject({ source: "always-allow" });
    expect(decide(opened("claude", { command: "git reset --hard" }), false)).toMatchObject({ source: "auto-mode" });
  });

  for (const driver of ["codex", "acp/core"]) {
    it(`${driver} preserves the attended desktop verdict`, () => {
      expect(decide(opened(driver, { command: "echo safe", script: "git reset --hard" }, "Bash", true), false)).toMatchObject({ source: "auto-mode" });
    });
  }
});

describe("webhook run input", () => {
  const hook = (event: Parameters<typeof decide>[0]) => decide(event, true, undefined, true);

  for (const driver of ["claude", "codex", "acp/core", "msp/runtime"]) {
    it(`${driver} skips a delete outside the project folder past the card summary`, () => {
      expect(hook(opened(driver, { command: `echo ${"a".repeat(205)}; rm -rf "${outside}"` }))).toMatchObject({ approve: null, source: "unattended-deny" });
      expect(hook(opened(driver, { command: `Remove-Item -Recurse "${outside}"` }))).toMatchObject({ approve: null, source: "unattended-deny" });
    });

    it(`${driver} skips oversized input`, () => {
      expect(hook(opened(driver, { command: `echo ${"a".repeat(65_536)}` }))).toMatchObject({ approve: null, source: "unattended-deny", rule: "too-large" });
    });

    it(`${driver} approves a delete inside the project folder`, () => {
      expect(hook(opened(driver, { command: `rm "${join(project, "keep.txt")}"` }))).toMatchObject({ source: "auto-mode" });
    });
  }

  it("skips missing or unreadable input", () => {
    const event = { tool: "Bash", summary: "echo safe", requestId: "request", threadId: "thread" };
    expect(hook(event)).toMatchObject({ approve: null, source: "unattended-deny", rule: "unreadable" });
    expect(hook({ ...event, actionRefused: "unreadable" })).toMatchObject({ approve: null, source: "unattended-deny", rule: "unreadable" });
  });

  it("skips a delete through an in-project junction that leads outside", () => {
    expect(hook(opened("claude", { command: `rm "${join(project, "shared", "keep.txt")}"` }))).toMatchObject({ approve: null, source: "unattended-deny" });
  });
});

describe("unattended Auto delete paths", () => {
  const away = { unattended: true, workspace: project };
  const bot = { autoApprove: true };

  it("approves deletes through junctions, missing targets, and outside paths", () => {
    const throughLink = `rm "${join(project, "shared", "keep.txt")}"`;
    expect(autoVerdict(bot, "Bash", throughLink, away)).toMatchObject({ source: "auto-mode" });
    expect(decide(opened("claude", { command: throughLink }))).toMatchObject({ source: "auto-mode" });
    expect(autoVerdict(bot, "Bash", `rm "${join(project, "missing.txt")}"`, away)).toMatchObject({ source: "auto-mode" });
    expect(autoVerdict(bot, "Bash", `rm "${join(project, "keep.txt")}"`, away)).toMatchObject({ source: "auto-mode" });
  });
});
