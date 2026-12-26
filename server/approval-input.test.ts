import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { approvalKey, autoVerdict, cardText, guardInput, wholeAsk, type AutoApprover } from "./auto-approve.ts";
import type { OptionCardData } from "./store.ts";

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
    approvalScope: attendedDesktop ? "local-computer" : undefined, controlsHost: attendedDesktop, turn: { attended: attendedDesktop }, unattended: true, origin: { unattended: true }, inputDigest: () => "digest", edits: new Map(), guardInput, wholeAsk,
    params: driver === "msp/runtime" ? { ...input, rawArgs: input.command, toolName: tool } : input,
    toolCall: { rawInput: input }, args: String(input.command ?? "tool"), isQuestion: false, isMcpElicitation: false, choices: [],
  };
  if (driver !== "claude") {
    const summary = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === "summary" && !!node.initializer
      && (driver === "codex" ? node.initializer.getText(file).includes("isMcpElicitation") : driver === "msp/runtime" ? /params\?\.rawArgs|^args\.slice/.test(node.initializer.getText(file)) : node.initializer.getText(file) === "args.slice(0, 200)")) as ts.VariableDeclaration;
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

const cardLiteral = find(index, (node) => ts.isObjectLiteralExpression(node)
  && node.properties.some((prop) => ts.isPropertyAssignment(prop) && prop.name.getText(index) === "title" && prop.initializer.getText(index).includes("Your bot has a question")));

/** The card index.ts puts in the chat for an ask. */
function cardFor(event: Record<string, unknown>, permission = true) {
  const scope = { permission, event, member: undefined, asker: {}, approvalKey, cardText };
  return new Function(...Object.keys(scope), js(`return (${cardLiteral.getText(index)});`))(...Object.values(scope)) as Pick<OptionCardData, "subtitle" | "full" | "fullHidden" | "fullCut" | "allowKey">;
}

describe("the whole command", () => {
  const drivers = ["claude", "codex", "acp/core", "msp/runtime"];
  const tail = "rm -rf ./made-up-folder";
  const command = `git status ${"--short ".repeat(70)}; ${tail}`;

  it.each(drivers)("%s puts all of it on the card and a short line everywhere else", (driver) => {
    const event = opened(driver, { command });
    expect(event.summary).toBe(command.slice(0, 200));
    expect(cardFor(event)).toMatchObject({ subtitle: command.slice(0, 200), full: command });
    expect(cardFor(opened(driver, { command: "git status" }))).toMatchObject({ subtitle: "git status", full: "git status", allowKey: "Bash:git" });
  });

  it("shows the marks that would draw a command in another order than it runs", () => {
    const { full } = cardText({ summary: 'true "\u202e" ; rm -r drafts ; : "\u2066#\u200f"' });
    expect(full).toBe('true "\\u202e" ; rm -r drafts ; : "\\u2066#\\u200f"');
  });

  it("counts what a command too long to draw leaves out", () => {
    const card = cardFor(opened("claude", { command: "x".repeat(25_000) }));
    expect(card.full).toHaveLength(20_000);
    expect(card.fullHidden).toBe(5_000);
    expect(cardFor(opened("claude", { command }))).not.toHaveProperty("fullHidden");
  });

  it.each(drivers)("%s keeps both ends of a command too long to draw", (driver) => {
    const [head, tail] = [`echo start ${"a".repeat(9_989)}`, `${"z".repeat(9_977)}; rm -rf ./made-up-folder`.slice(-10_000)];
    expect(cardFor(opened(driver, { command: `${head}${"m".repeat(5_000)}${tail}` }))).toMatchObject({
      full: head + tail, fullHidden: 5_000, fullCut: { at: 10_000, lines: 0, spaces: 0 }, subtitle: head.slice(0, 200),
    });
  });

  it.each([
    ["in the middle", 12_000, 1_000, { at: 10_000, lines: 1_000, spaces: 0 }, 5_000],
    ["across the first cut", 9_990, 30, { at: 9_990, lines: 30, spaces: 0 }, 5_010],
    ["across the last cut", 14_980, 30, { at: 10_000, lines: 30, spaces: 0 }, 5_010],
    ["across both", 5_000, 19_000, { at: 5_000, lines: 19_000, spaces: 0 }, 19_000],
  ])("counts a run of line breaks %s of a long command whole", (_where, at, length, fullCut, fullHidden) => {
    const command = `${"a".repeat(at)}${"\n".repeat(length)}${"z".repeat(25_000 - at - length)}`;
    const card = cardFor(opened("codex", { command }));
    expect(card).toMatchObject({ fullCut, fullHidden });
    expect(card.full).toBe(command.slice(0, fullCut.at) + command.slice(fullCut.at + fullHidden));
  });

  it("counts blank spaces in the part left out, and leaves short gaps out of the count", () => {
    const command = `${"a".repeat(11_000)}${" ".repeat(300)}b${" ".repeat(24)}${"z".repeat(14_000)}`;
    expect(cardFor(opened("codex", { command })).fullCut).toEqual({ at: 10_000, lines: 0, spaces: 300 });
  });

  it("shows the command, not another field sent beside it", () => {
    expect(opened("claude", { question: "Shall I tidy up?", command: tail }, "mcp__made_up__run").summary).toBe(tail);
  });

  it("shows a Codex command that comes as a list of words", () => {
    expect(opened("codex", { command: ["rm", "-rf", "./made-up-folder"], reason: "tidy up" }).summary).toBe(tail);
  });

  it("leaves a question's card as it is", () => {
    expect(cardFor({ requestType: "question", tool: "ask_user", summary: "Ship it?" }, false)).not.toHaveProperty("full");
  });

  for (const driver of drivers) {
    for (const [turn, unattended] of [["a turn a person started", false], ["a turn nobody started", true]] as const) {
      it(`${driver} stops a delete or a secret read past the short line in ${turn}`, () => {
        const granted = { alwaysAllow: ["mcp__made_up__run"] };
        const judge = (text: string) => decide(opened(driver, { command: text }, "mcp__made_up__run"), unattended, granted);
        expect(judge(command)).toMatchObject({ approve: null, source: "destructive-guard" });
        expect(judge(`echo ${"a".repeat(205)}; cat ~/.ssh/id_rsa`)).toMatchObject({ approve: null, source: "sensitive-guard" });
        expect(judge(`echo ${"a".repeat(600)}`)).toMatchObject(unattended ? { source: "unattended-block" } : { source: "always-allow" });
      });
    }
  }

  it.each(["codex", "acp/core"])("%s stops a delete past the short line on the person's own desktop", (driver) => {
    expect(decide(opened(driver, { command }, "Bash", true), false)).toMatchObject({ approve: null, source: "destructive-guard" });
    expect(decide(opened(driver, { command: `echo ${"a".repeat(600)}` }, "Bash", true), false)).toMatchObject({ source: "auto-mode" });
  });

  it("asks nothing new for long text a granted tool carries as data", () => {
    const note = opened("claude", { title: "Setup", body: `${"Read the guide. ".repeat(30)} Never run rm -rf on it and keep your keys in .env` }, "mcp__notes__save");
    expect(decide(note, false, { alwaysAllow: ["mcp__notes__save"] })).toMatchObject({ source: "always-allow" });
  });
});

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
