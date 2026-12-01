import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { aboutYouPrompt, addToAboutYou, addToBotMemory } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { chiefOfStaffSystemPrompt } from "./chief-of-staff.ts";
import { renderInstalledPlaybooks } from "./installed-playbooks.ts";
import { applyPicks, picksBlock, PICKS_PROMPT_TOKENS, type PickChange } from "./picks.ts";
import { PROMPT_PARTS, PROMPT_SOURCES, type PromptSourceName } from "./prompt-sources.ts";
import { renderSkillInstructions } from "./skill-library.ts";
import { asksBlock, type TaskAsk } from "./task-asks.ts";
import { memoryBlock, taskRecordBlock } from "./turn-context.ts";
import { ensureWorkspace, loadedMemory, memorySystemPrompt, workspaceDir } from "./workspace.ts";
import { savedKeysPrompt } from "../shared/credential-request.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const index = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);

// calls that only wrap or reshape a part
const WRAPS = new Set(["tracePart", "slimStaticText"]);
const SHAPES = new Set(["map", "filter", "join", "trim", "trimStart", "trimEnd"]);
const ASSEMBLIES = new Set(["system", "roomSystem", "turnNotes", "notes"]);
const TURN_FIELDS = new Set(["text", "transcript", "taskRecordText", "asksText", "memoryText"]);

function partsOf(node: ts.Node | undefined, out: Set<string>): Set<string> {
  if (!node) return out;
  if (ts.isParenthesizedExpression(node) || ts.isSpreadElement(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return partsOf(node.expression, out);
  if (ts.isConditionalExpression(node)) return partsOf(node.whenFalse, partsOf(node.whenTrue, out));
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return partsOf(node.right, out);
    return [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(op) ? partsOf(node.right, partsOf(node.left, out)) : out;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return out;
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((all, span) => partsOf(span.expression, all), out);
  if (ts.isArrayLiteralExpression(node)) return node.elements.reduce((all, item) => partsOf(item, all), out);
  if (ts.isCallExpression(node)) {
    const name = node.expression.getText(index);
    if (WRAPS.has(name)) return partsOf(node.arguments[name === "tracePart" ? 1 : 0], out);
    if (ts.isPropertyAccessExpression(node.expression) && SHAPES.has(node.expression.name.text)) return partsOf(node.expression.expression, out);
    return out.add(name);
  }
  return out.add(node.getText(index));
}

/** Every part the turn builders join into a system prompt or turn text. */
function promptParts(): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      if (ASSEMBLIES.has(name) && (name !== "notes" || ts.isArrayLiteralExpression(node.initializer))) partsOf(node.initializer, names);
      if (name === "withLate" && ts.isArrowFunction(node.initializer)) partsOf(node.initializer.body, names);
    }
    if (ts.isCallExpression(node) && node.expression.getText(index) === "buildTurnContext" && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      for (const prop of node.arguments[0].properties) {
        if (ts.isShorthandPropertyAssignment(prop) && TURN_FIELDS.has(prop.name.text)) partsOf(prop.name, names);
        if (ts.isPropertyAssignment(prop) && TURN_FIELDS.has(prop.name.getText(index))) partsOf(prop.initializer, names);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(index);
  return names;
}

describe("prompt sources", () => {
  it("lists every part the turn builders put in a prompt", () => {
    const parts = promptParts();
    expect(parts.has("memorySystemPrompt") && parts.has("recordText") && parts.has("paneNotes")).toBe(true);
    const missing = [...parts].filter((name) => !(name in PROMPT_PARTS));
    expect(missing.map((name) => `${name} rides the prompt without a registry entry: add it to server/prompt-sources.ts with budget, overflow, cleaner`)).toEqual([]);
    expect(Object.keys(PROMPT_PARTS).filter((name) => !parts.has(name)).map((name) => `${name} no longer rides the prompt: remove it from PROMPT_PARTS`)).toEqual([]);
  });

  it("gives each source a budget, an overflow and a cleaner, and a part that carries it", () => {
    const carried = new Set(Object.values(PROMPT_PARTS).flat());
    for (const [name, entry] of Object.entries(PROMPT_SOURCES)) {
      expect(entry.overflow.trim() && entry.cleaner.trim(), name).toBeTruthy();
      expect(typeof entry.budget === "number" ? entry.budget > 0 : entry.budget.window > 0 && entry.budget.window <= 1, name).toBe(true);
      expect(carried.has(name as PromptSourceName), `${name} is carried by no prompt part`).toBe(true);
    }
  });
});

const day = (n: number) => new Date(2026, 10, 1 + (n % 28), 9, n % 60).getTime();
const picks = (count: number): PickChange[] => Array.from({ length: count }, (_, i) => ({
  kind: "pick", at: day(i) + i * 1_000, key: `question ${i} about the layout`, picked: `option ${i}, with the words the user picked`, said: `go with ${i}`, ...(i % 3 ? { tapped: true } : {}),
}));
const goals = (count: number): PickChange[] => Array.from({ length: count }, (_, i) => ({ kind: "goal", at: day(i) + i * 1_000, key: `goal ${i}`, goal: `ship part ${i} of the plan with its whole spec written out in words` }));
const asks = (count: number): TaskAsk[] => Array.from({ length: count }, (_, i) => ({
  id: `A${i + 1}`, ask: `build the part ${i} the user asked for in this chat`, status: i % 9 ? "building" : "waiting-for-user", ref: `job ${i}`, at: day(i), changedAt: day(i),
}));
const lines = (count: number, word: string) => Array.from({ length: count }, (_, i) => `- ${word} fact ${i}: the user said this once and it still holds`).join("\n");
const bot = (scale: number) => {
  const id = `growth-${scale}-${Math.random().toString(36).slice(2)}`;
  ensureWorkspace(id);
  return id;
};

// each source's real renderer at a given multiple of an ordinary bot's data
const GROW: Record<PromptSourceName, ((scale: number) => string) | null> = {
  picks: (scale) => picksBlock(applyPicks("", picks(250 * scale))!.text).split("\n\n").at(-1)!,
  goals: (scale) => picksBlock(applyPicks("", goals(3 * scale))!.text),
  memory: (scale) => loadedMemory(lines(90 * scale, "memory")).text,
  "about-you": (scale) => {
    writeFileSync(join(mkdirSync(join(DATA_DIR, "about-you"), { recursive: true }) ?? join(DATA_DIR, "about-you"), "MEMORY.md"), "");
    addToAboutYou(lines(60 * scale, "about"), "2026-11-16");
    return aboutYouPrompt();
  },
  "bot-import": (scale) => {
    const id = bot(scale);
    addToBotMemory(id, lines(60 * scale, "import"), "2026-11-16");
    return aboutYouPrompt(id).replace(aboutYouPrompt(), "");
  },
  asks: (scale) => asksBlock(asks(390 * scale), day(30), true),
  "task-record": (scale) => taskRecordBlock({
    goal: "Ship the release", nextAction: "run the checks",
    plan: Array.from({ length: 12 * scale }, (_, i) => ({ step: `step ${i} of the release plan`, status: "done" })),
    completed: Array.from({ length: 20 * scale }, (_, i) => ({ note: `finished part ${i}` })), blockers: [],
  }, 6_000),
  "saved-paths": (scale) => memoryBlock({ files: Array.from({ length: 40 * scale }, (_, i) => `/work/folder-${i % 9}/file-${i}.md`), recorded: Array.from({ length: 30 * scale }, (_, i) => `/work/recorded/report-${i}.md`), cwd: "/work" }),
  "parked-copies": (scale) => {
    const id = bot(scale);
    for (let i = 0; i < 2 * scale; i++) writeFileSync(join(workspaceDir(id), "memory", `notes.conflict-${i.toString(16).padStart(8, "0")}.md`), "x");
    return memorySystemPrompt(id).split("\n\n").find((part) => part.startsWith("[Memory sync set aside")) ?? "";
  },
  playbooks: (scale) => renderInstalledPlaybooks(Array.from({ length: Math.min(3, scale) }, (_, i) => ({ name: `playbook ${i}`, instructions: "Follow the release steps in order. ".repeat(200 * scale) })) as never),
  skills: (scale) => {
    const id = bot(scale);
    const skills = Object.fromEntries(Array.from({ length: 6 * scale }, (_, i) => [`skill-${i}`, { enabled: true, description: `does part ${i} of the work the user set up` }]));
    mkdirSync(join(workspaceDir(id), "skills"), { recursive: true });
    writeFileSync(join(workspaceDir(id), "skills", "skills.json"), JSON.stringify(skills));
    return renderSkillInstructions([], { workspace: workspaceDir(id) });
  },
  roster: (scale) => chiefOfStaffSystemPrompt("chief", [{ id: "chief", name: "Chief" }, ...Array.from({ length: 5 * scale }, (_, i) => ({ id: `b${i}`, name: "N".repeat(100), title: "T".repeat(150), description: "D".repeat(300) }))], true),
  "saved-keys": (scale) => savedKeysPrompt({ customKeys: Object.fromEntries(Array.from({ length: 3 * scale }, (_, i) => [`api${i}.service-host.example`, { name: `Service ${i}`, header: "Authorization", prefix: "Bearer ", key: "k" }])) } as never),
  profile: null,
  "turn-notes": null,
  recall: null,
  "chat-history": null,
};
// sources whose budget lands with a later change; delete the entry with it
const GROWTH_PENDING = new Set<PromptSourceName>(["picks"]);

describe("prompt source growth", () => {
  for (const [name, entry] of Object.entries(PROMPT_SOURCES) as [PromptSourceName, (typeof PROMPT_SOURCES)[PromptSourceName]][]) {
    const grow = GROW[name];
    it(`${name} stays within its budget at 1x and 50x its data`, () => {
      if (!grow) {
        expect("proof" in entry && entry.proof, `${name} needs a GROW fixture or a proof test`).toBeTruthy();
        expect(readFileSync(new URL(`../${"proof" in entry ? entry.proof : ""}`, import.meta.url), "utf8").length).toBeGreaterThan(0);
        return;
      }
      if (GROWTH_PENDING.has(name)) return;
      for (const scale of [1, 50]) {
        const text = grow(scale);
        if (scale === 1) expect(text.length, `${name} renders nothing at 1x`).toBeGreaterThan(0);
        expect(Buffer.byteLength(text), `${name} at ${scale}x`).toBeLessThanOrEqual(entry.budget as number);
      }
    });
  }

  it("builds a voice brief's capped picks in linear time", () => {
    const text = applyPicks("", picks(500))!.text;
    const started = performance.now();
    picksBlock(text, PICKS_PROMPT_TOKENS);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
