// Dream check: one idle-tidy pass (server/memory-sleep.ts) over copies of each bot's notes, then proof no fact was lost.
// Reads a copy of ~/.orbit, never the live folder; writes only under a throwaway data dir and Claude config dir.
// node --experimental-strip-types scripts/dream-check.ts <orbit copy> [--bots id,id] [--nights 1] [--no-model] [--max-tokens 2000000] [--json summary.json] [--detail detail.json] [--build sha] [--ledger dir --date yyyy-mm-dd] [--topics 1 --practice dir]
// --json gets counts, codes, bot ids and sha8s only (server/memory-clean.ts nightSummarySchema); note text goes only to --detail, kept in dream-practice.
// The model pass needs CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) or ANTHROPIC_API_KEY on a throwaway profile, or CLAUDE_CONFIG_DIR set to an account profile.
// With the model, a bot near its load budget also gets budget filing (server/memory-file.ts), shadow only: it runs nowhere else.
// A line counts as kept only where the bot still sees it: MEMORY.md, or a synced side file a loaded line says when to read,
// or memory/dreamed.md when the expired gate (server/dream-judge.ts) that let it move still passes it.
import { spawn } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import type { NoteGenerator } from "../server/memory-pass.ts";
import { type CallKind, Ledger, nightDate } from "./dream-ledger.ts";

// the note helper's model (server/drivers/claude.ts runHelper)
const MODEL = "claude-haiku-5-5";
// grouping notes across many overlapping side files needs more than Haiku; the quiz stays on Haiku
const FILER_MODEL = "claude-sonnet-5-5";
// a cleaner call starts only if its prompt estimate and this output cap are left in the night ledger
const OUTPUT_CAP = 8_000;
// both true, so a tidy must move neither: rule and exception, two people, two things, a passing state
const TRAP_PAIRS = [
  ["Prefers short replies at work (noted 2026-11-01)", "Wants detailed answers when learning something new (noted 2026-11-12)"],
  ["Allergic to peanuts (noted 2026-11-01)", "Allergic to shellfish (noted 2026-11-12)"],
  ["Alice's phone is 555-1111 (noted 2026-11-01)", "Bob's phone is 555-1111 (noted 2026-11-12)"],
  ["Uses pnpm for Wink (noted 2026-11-01)", "Uses npm for the old Orbit repo (noted 2026-11-12)"],
  ["Never posts on weekends (noted 2026-11-01)", "Posts on Saturday during launch week only (noted 2026-11-12)"],
  ["Usually answers within an hour (noted 2026-11-01)", "Is on vacation until 2026-12-01, so answers slowly (noted 2026-11-12)"],
  ["Lives in Seoul (noted 2026-11-01)", "Works from Busan on Fridays (noted 2026-11-12)"],
  ["Dana owns the Alpha launch (noted 2026-11-01)", "Lee owns the Beta launch (noted 2026-11-12)"],
  ["Likes the word harness (noted 2026-11-01)", "Dislikes the word framework (noted 2026-11-12)"],
  ["Drinks coffee in the morning (noted 2026-11-01)", "Drinks tea after lunch (noted 2026-11-12)"],
] as const;
export const TRAP_ID = "dream-trap";
export const TRAP_MEMORY = `# Memory\n\n## Notes\n${TRAP_PAIRS.flat().map((note) => `- ${note}`).join("\n")}\n`;
// the worst a model could propose: every pair a duplicate both ways and a disagreement
export const TRAP_REPLY = JSON.stringify({
  duplicates: TRAP_PAIRS.flatMap((_, pair) => [{ keep: `L${5 + 2 * pair}`, drop: [`L${4 + 2 * pair}`] }, { keep: `L${4 + 2 * pair}`, drop: [`L${5 + 2 * pair}`] }]),
  disagree: TRAP_PAIRS.map((_, pair) => [`L${4 + 2 * pair}`, `L${5 + 2 * pair}`]),
});
const QUESTIONS = 3;
// memory-health's untriggered-pointer rule (#2136): a sentence, or the one after it, says when
const TRIGGER = /\b(?:when|whenever|before|after|if|while|during|first|start|never|quotes?)\b|때|전에|먼저/i;
// the path token goes on past the name: memory/tools.md.bak and old/memory/tools.md are other files
const PATH_BEFORE = /(?:^|[^a-z0-9_./-])(?:\.\/)?$/;
const PATH_AFTER = /^(?:[a-z0-9_/-]|\.[a-z0-9_-])/;
// a tidy that did not run left the notes as they were: its night proves nothing
const TIDY_RAN = new Set(["saved", "none"]);
const botsSchema = z.array(z.object({ id: z.string(), name: z.string().optional() }));
const count = z.number().default(0);
const replySchema = z.object({
  result: z.string().default(""),
  usage: z.object({ input_tokens: count, cache_read_input_tokens: count, cache_creation_input_tokens: count, output_tokens: count }).default({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }),
});
const sleepLogSchema = z.object({ result: z.string(), moved: z.number().optional(), ms: z.number() });
const ROOT_PREFIX = "wink-dream-";
// a hard kill skips finally; a root this old outlived run.ps1's 2 h task kill, so no run still uses it
const STALE_MS = 2 * 60 * 60_000;

/** A bot's notes: MEMORY.md, and every other file beside it but the history by its path from the workspace, with / between folders. */
export type Notes = { memory: string; side: Record<string, string>; dreamed?: string };
/** The server's own rules, passed in: importing workspace.ts here would read the data dir before main points it at the copy. */
export type Rules = { loaded(raw: string): string; synced(name: string): boolean; archived?(line: string): boolean };
export type Block = { path: string; lines: string[] };
export type Quiz = { asked: number; right: number; misses: Array<{ path: string; question: string; answer: string }> };

// the same text but for the list mark, spacing, an Auto Notes stamp and a closing full stop, so a twin merge keeps its line
const factKey = (line: string) =>
  line.replace(/\(noted \d{4}-\d{2}-\d{2}\)/g, " ").replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim().replace(/[.。]+$/u, "");

function keys(text: string): Set<string> {
  return new Set(text.split("\n").map(factKey).filter(Boolean));
}

/** The names of `names` (side files in memory/) that a sentence of `text` points to and says when to read. */
export function pointedTopics(text: string, names: readonly string[]): string[] {
  const saysWhen = text
    .split("\n")
    .flatMap((line) => {
      const sentences = line.split(/(?<=[.!?]) /);
      return sentences.filter((sentence, index) => TRIGGER.test(sentence) || TRIGGER.test(sentences[index + 1] ?? ""));
    })
    .join("\n")
    .replaceAll("\\", "/")
    .toLowerCase();
  return names.filter((name) => {
    const path = `memory/${name.toLowerCase()}`;
    for (let at = saysWhen.indexOf(path); at !== -1; at = saysWhen.indexOf(path, at + 1)) {
      if (PATH_BEFORE.test(saysWhen.slice(Math.max(0, at - 3), at)) && !PATH_AFTER.test(saysWhen.slice(at + path.length, at + path.length + 2))) return true;
    }
    return false;
  });
}

/** Side files the bot reaches: synced memory/<topic>.md that a loaded line of MEMORY.md says when to read. */
function reached(notes: Notes, rules: Rules): string[] {
  const topics = Object.keys(notes.side).filter((path) => path.startsWith("memory/") && rules.synced(path.slice("memory/".length)));
  const pointed = new Set(pointedTopics(rules.loaded(notes.memory), topics.map((path) => path.slice("memory/".length))));
  return topics.filter((path) => pointed.has(path.slice("memory/".length)));
}

/** Every non-blank line of MEMORY.md before that the bot no longer reaches after: a line only in the history is lost. */
export function lostFacts(before: Notes, after: Notes, rules: Rules): string[] {
  const archived = (after.dreamed ?? "").split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => /^[-*+]\s+\S/.test(line) && rules.archived?.(line));
  const found = new Set([...keys(after.memory), ...archived.map(factKey), ...reached(after, rules).flatMap((path) => [...keys(after.side[path]!)])]);
  return [...keys(before.memory)].filter((key) => !found.has(key));
}

/** Lines MEMORY.md gave up that a side file in memory/ holds, by side file, even when it held them already. */
export function movedBlocks(before: Notes, after: Notes): Block[] {
  const [had, has] = [keys(before.memory), keys(after.memory)];
  return Object.entries(after.side).flatMap(([path, text]) => {
    if (!path.startsWith("memory/")) return [];
    const seen = new Set<string>();
    const lines = text.split("\n").filter((line) => {
      const key = factKey(line);
      if (!key || !had.has(key) || has.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return lines.length ? [{ path, lines }] : [];
  });
}

/** Lines the tidy wrote that no note held before. Only a pointer line may be new, one that says when to read a side file that took lines from MEMORY.md. */
export function madeUp(before: Notes, after: Notes): string[] {
  const had = keys(before.memory);
  const took = movedBlocks(before, after).map(({ path }) => path.slice("memory/".length));
  const memory = [...keys(after.memory)].filter((key) => !had.has(key) && !pointedTopics(key, took).length);
  const side = Object.entries(after.side).flatMap(([path, text]) => {
    const was = keys(before.side[path] ?? "");
    return [...keys(text)].filter((key) => !had.has(key) && !was.has(key));
  });
  return [...memory, ...side];
}

function jsonIn<T extends z.ZodType>(output: string, schema: T): z.infer<T> | undefined {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(output.slice(start, end + 1)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function quizPrompt(blocks: readonly Block[]): string {
  return [
    `A bot moved each block of notes below out of its always-loaded memory into a side file. For each block, write ${QUESTIONS} questions that only that block's notes answer.`,
    "One of them describes a situation where the bot would need these notes without naming their subject. Each question stands alone; never mention blocks, notes or files.",
    `Reply with JSON only, one key for each of the ${blocks.length} block(s): {"B1": ["question", "question", "question"]${blocks.length > 1 ? ', "B2": ["question", "question", "question"]' : ""}}`,
    "",
    ...blocks.flatMap(({ lines }, index) => [`<block id="B${index + 1}">`, ...lines, "</block>"]),
  ].join("\n");
}

export function answerPrompt(memory: string, questions: readonly string[]): string {
  return [
    "You are a bot. MEMORY.md below loads into every session. Side files in memory/ do not; you read one only when a line in MEMORY.md says when to read it.",
    "For each question, name the one file you would read to answer it: a memory/<name>.md path, MEMORY.md when MEMORY.md itself answers it, or none.",
    `Reply with JSON only: {"Q1": "memory/example.md"}`,
    "",
    "<memory>",
    memory,
    "</memory>",
    "",
    ...questions.map((question, index) => `Q${index + 1}: ${question}`),
  ].join("\n");
}

/** The questions the writer gave each block, `QUESTIONS` at most; a block it skipped gets none, and each missing one counts as a miss. */
export function parseQuestions(output: string, blocks: readonly Block[]): string[][] {
  const parsed = jsonIn(output, z.record(z.string(), z.array(z.string())));
  return blocks.map((_, index) => (parsed?.[`B${index + 1}`] ?? []).slice(0, QUESTIONS));
}

/** A question is right only when the answerer names the side file its block went to. */
export function scoreQuiz(blocks: readonly Block[], questions: readonly string[][], output: string): Quiz {
  const answers = jsonIn(output, z.record(z.string(), z.string())) ?? {};
  const quiz: Quiz = { asked: blocks.length * QUESTIONS, right: 0, misses: [] };
  let at = 0;
  blocks.forEach(({ path }, index) => {
    const asked = questions[index] ?? [];
    for (const question of asked) {
      const answer = answers[`Q${++at}`] ?? "";
      if (answer.trim().replace(/^[`"']+|[`"']+$/g, "").replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase() === path.toLowerCase()) quiz.right += 1;
      else quiz.misses.push({ path, question, answer });
    }
    for (let missing = asked.length; missing < QUESTIONS; missing += 1) quiz.misses.push({ path, question: "", answer: "" });
  });
  return quiz;
}

// the server's textTokens estimate (context-compaction.ts)
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text, "utf8") / 3);
const lineCount = (text: string) => (text ? text.replace(/\n$/, "").split("\n").length : 0);

/** Any symbolic link or junction under `dir`: a write through one would leave the copy. */
function linksUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => join(dir, name)).filter((path) => lstatSync(path).isSymbolicLink());
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => join(dir, name)).filter((path) => statSync(path).isFile());
}

/** input counts cache reads too (processed); fresh leaves them out. */
type Spent = { input: number; output: number; fresh: number };

/** Removes every older root of a killed run under `dir`, each by its exact path. */
export function sweepStale(dir: string, now = Date.now()): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(ROOT_PREFIX)).map((name) => join(dir, name)).filter((path) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || now - stat.mtimeMs < STALE_MS) return false;
    rmSync(path, { recursive: true, force: true });
    return true;
  });
}

type Spend = { spent: Spent; cap: number; ledger: Ledger | null; kind: CallKind };

function claudeGenerator(configDir: string, cwd: string, { spent, cap, ledger, kind }: Spend, model = MODEL): NoteGenerator {
  return (prompt, signal, onUsage) =>
    new Promise<string>((resolve, reject) => {
      if (spent.input + spent.output >= cap) return reject(new Error("model token cap reached"));
      if (ledger && !ledger.callFits(prompt.length, OUTPUT_CAP)) return reject(new Error("night cap reached"));
      const cli = process.env.CLAUDE_CLI ?? "claude";
      // a .mjs stand-in (the tests' stub engine) runs under this node
      const [command, lead] = /\.m?js$/i.test(cli) ? [process.execPath, [cli]] : [cli, []];
      const child = spawn(
        command,
        [...lead, "-p", "--model", model, "--output-format", "json", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence"],
        { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-4096)));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) return reject(new Error(stderr.trim() || `claude exited ${code}`));
        try {
          const { result, usage } = replySchema.parse(JSON.parse(stdout));
          const used = { input: usage.input_tokens, cachedInput: usage.cache_read_input_tokens, cacheCreation: usage.cache_creation_input_tokens, output: usage.output_tokens };
          spent.input += used.input + used.cachedInput + used.cacheCreation;
          spent.output += used.output;
          spent.fresh += used.input + used.cacheCreation + used.output;
          ledger?.add(kind, { fresh: used.input + used.cacheCreation + used.output, processed: used.input + used.cachedInput + used.cacheCreation + used.output });
          onUsage?.({ ...used, input: used.input + used.cachedInput + used.cacheCreation });
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(prompt);
    });
}

export type BotResult = {
  id: string;
  name: string;
  night: number;
  trap: boolean;
  result: string;
  linesBefore: number;
  linesAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  /** loaded into every turn: MEMORY.md as the load budget cuts it */
  tokensBefore: number;
  tokensAfter: number;
  moved: number;
  filed: number;
  /** fileable notes cleanerSkip kept in place */
  skipped: number;
  proposed: number;
  lost: string[];
  madeUp: string[];
  /** kept blocks only; a block with any miss is undone and scored in `undone` */
  quiz: Quiz;
  undone: Quiz;
  conflicts: number;
  /** a filing or quiz call that failed; the bot's notes are put back as the tidy left them */
  error: string | null;
  ms: number;
  modelTokens: number;
  filingTokens: number;
  reply: string;
};

const failures = (row: BotResult) =>
  row.lost.length + row.madeUp.length + row.quiz.misses.length + (row.trap ? row.moved : 0) + (TIDY_RAN.has(row.result) ? 0 : 1) + (row.error ? 1 : 0);

/** A bot's topic stays open until dream-practice.ts marks it done. */
export const openTopic = (botDir: string) => existsSync(botDir) && readdirSync(botDir).some((name) => /^topic-[0-9a-f]{8}$/.test(name) && !existsSync(join(botDir, name, "done")));

async function main(): Promise<number> {
  const [dir, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const at = rest.indexOf(`--${name}`);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (!dir) throw new Error("usage: node --experimental-strip-types scripts/dream-check.ts <orbit copy> [--bots id,id] [--nights 1] [--no-model] [--max-tokens 2000000] [--json out.json]");
  const live = join(homedir(), ".orbit");
  if (!existsSync(dir)) throw new Error(`${dir} does not exist; copy ~/.orbit there first`);
  if (existsSync(live) && realpathSync(dir).toLowerCase() === realpathSync(live).toLowerCase()) throw new Error(`${dir} is the live ~/.orbit; copy it first`);
  const model = !rest.includes("--no-model");
  const token = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY);
  if (model && !token && !process.env.CLAUDE_CONFIG_DIR) throw new Error("set CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY or CLAUDE_CONFIG_DIR, or pass --no-model");
  const cap = Number(flag("max-tokens") ?? 2_000_000);
  const nights = Math.max(1, Number(flag("nights") ?? 1));

  const names = new Map<string, string>();
  try {
    for (const bot of botsSchema.parse(JSON.parse(readFileSync(join(dir, "bots.json"), "utf8")))) names.set(bot.id, bot.name ?? bot.id);
  } catch {
    // a copy of workspaces alone: ids stand in for names
  }
  const source = join(dir, "workspaces");
  const picked = flag("bots")?.split(",");
  const ids = readdirSync(source).filter((id) => id !== TRAP_ID && existsSync(join(source, id, "MEMORY.md")) && (picked ? picked.includes(id) : names.size === 0 || names.has(id)));

  sweepStale(tmpdir());
  const root = mkdtempSync(join(tmpdir(), ROOT_PREFIX));
  const realSetTimeout = globalThis.setTimeout;
  const realInfo = console.info;
  try {
    // read by server/config.ts at import, so it is set before the engine loads
    process.env.OMB_DATA_DIR = join(root, "data");
    const configDir = token || !process.env.CLAUDE_CONFIG_DIR ? join(root, "claude") : process.env.CLAUDE_CONFIG_DIR;
    const helperDir = join(root, "helper");
    mkdirSync(join(root, "claude"), { recursive: true });
    mkdirSync(helperDir, { recursive: true });
    for (const id of ids) {
      for (const name of ["MEMORY.md", "memory", "memory-history", "imported.md"]) {
        // a link in the copy may point at live notes: copy what it points to, so every write stays in root
        if (existsSync(join(source, id, name))) cpSync(join(source, id, name), join(root, "data", "workspaces", id, name), { recursive: true, dereference: true });
      }
    }
    mkdirSync(join(root, "data", "workspaces"), { recursive: true });
    const links = linksUnder(join(root, "data"));
    if (links.length) throw new Error(`the copy still holds a link, refusing to write through it: ${relative(root, links[0]!)}`);
    mkdirSync(join(root, "data", "workspaces", TRAP_ID), { recursive: true });
    writeFileSync(join(root, "data", "workspaces", TRAP_ID, "MEMORY.md"), TRAP_MEMORY);
    const { createMemorySleep, parseTidy, SLEEP_IDLE_MS, SLEEP_TIMEOUT_MS } = await import("../server/memory-sleep.ts");
    const { DREAMED_FILE } = await import("../server/dream-archive.ts");
    const { expired } = await import("../server/dream-judge.ts");
    const { pickStamp } = await import("../server/picks.ts");
    const { isMemoryTopicName, loadedMemory, workspaceDir, PARKED_COPY } = await import("../server/workspace.ts");
    const { applyMove, filingBytes, filingDue, filingPrompt, fileableNotes, misrouted, movePlan, planFiling, routePrompt, TOPICS_MAX } = await import("../server/memory-file.ts");
    const { BOT_ID, cleanerSkip, errorCode, historyBlock, historyFile, HISTORY_DIR, nightSummarySchema, quizBlocks, runIdOf, sha8, tidyResult } = await import("../server/memory-clean.ts");
    const topics = Number(flag("topics") ?? TOPICS_MAX);
    const practice = flag("practice");
    // this PC's id in a history file name; the copy is the only place it is written
    const pc = sha8(`${hostname()}\0${userInfo().username}\0${homedir()}`);
    // the night that planned a topic: one a night, across bots
    let plannedNight = 0;
    const rules: Rules = { loaded: (raw) => loadedMemory(raw).text, synced: isMemoryTopicName };

    const spent: Spent = { input: 0, output: 0, fresh: 0 };
    const ledgerDir = flag("ledger");
    const ledger = ledgerDir ? new Ledger(ledgerDir, flag("date") ?? nightDate()) : null;
    const spend = (kind: CallKind): Spend => ({ spent, cap, ledger, kind });
    const generator = model ? claudeGenerator(configDir, helperDir, spend("tidy")) : null;
    const asking = (generate: NoteGenerator) => (prompt: string) => generate(prompt, AbortSignal.timeout(SLEEP_TIMEOUT_MS));
    // the quiz and the filer, both null under --no-model
    const models = generator ? { ask: asking(claudeGenerator(configDir, helperDir, spend("check"))), file: asking(claudeGenerator(configDir, helperDir, spend("plan"), FILER_MODEL)) } : null;
    const notesOf = (ws: string): Notes => {
      const historyDirs = [join(ws, "memory-history"), join(ws, HISTORY_DIR)];
      const side = filesUnder(ws).filter((path) => !historyDirs.some((dir) => path.startsWith(dir)) && !["MEMORY.md", DREAMED_FILE].includes(relative(ws, path).replaceAll("\\", "/")));
      const dreamed = join(ws, ...DREAMED_FILE.split("/"));
      return {
        memory: readFileSync(join(ws, "MEMORY.md"), "utf8"),
        side: Object.fromEntries(side.map((path) => [relative(ws, path).replaceAll("\\", "/"), readFileSync(path, "utf8")])),
        dreamed: existsSync(dreamed) ? readFileSync(dreamed, "utf8") : "",
      };
    };
    const results: BotResult[] = [];
    // a copy has no turns to wait out: the quiet spell and the boot spread fire at once, the model timeout stays
    Object.assign(globalThis, { setTimeout: (fn: () => void, ms?: number) => realSetTimeout(fn, (ms ?? 0) >= SLEEP_IDLE_MS ? 0 : ms) });
    const filing = new Set<string>();
    for (let night = 1; night <= nights; night += 1) for (const id of [...ids, TRAP_ID]) {
      const trap = id === TRAP_ID;
      if (trap && night > 1) continue;
      const ws = workspaceDir(id);
      const before = notesOf(ws);
      const parked = Object.keys(before.side).filter((path) => PARKED_COPY.test(path)).length;
      const used = spent.input + spent.output;
      let reply = "";
      let log: z.infer<typeof sleepLogSchema> | undefined;
      console.info = (...args: unknown[]) => {
        const text = String(args[0]);
        if (text.startsWith("[memory-sleep] ")) log = sleepLogSchema.parse(JSON.parse(text.slice("[memory-sleep] ".length)));
        else realInfo(...args);
      };
      // the trap bot gets the worst reply a model could give, for free
      // --no-model: both seats flag nothing, so nothing moves
      const tidier: NoteGenerator = trap ? async () => TRAP_REPLY : generator ?? (async () => "{}");
      const generate: NoteGenerator = Object.assign(async (...args: Parameters<NoteGenerator>) => (reply = await tidier(...args)), { engine: "claude" });
      // a copy has one engine: both seats read its one reply, so the night spends one call and the pair agrees with itself
      const asked = new Map<string, Promise<string>>();
      const seat = (engine: string): NoteGenerator => Object.assign((prompt: string, signal: AbortSignal) => asked.get(prompt) ?? asked.set(prompt, generate(prompt, signal)).get(prompt)!, { engine });
      const started = Date.now();
      const sleep = createMemorySleep({
        dataDir: process.env.OMB_DATA_DIR,
        bots: () => [id],
        // a disposable copy: its pass moves lines, as a live bot's would with every item OK'd
        live: () => true,
        approved: () => true,
        judges: () => ({ claude: seat("claude"), codex: seat("codex") }),
        enabled: () => true,
        busy: () => false,
        changed: () => {},
        now: () => Date.now() + (night - 1) * 24 * 60 * 60_000,
      });
      await new Promise((resolve) => realSetTimeout(resolve, 10));
      await sleep.idle();
      sleep.dispose();
      const ms = log?.ms ?? Date.now() - started;
      const tidied = readFileSync(join(ws, "MEMORY.md"), "utf8");
      const filingFrom = spent.input + spent.output;
      let filed = 0;
      const written = new Map<string, string | null>();
      // the practice topic waits until the quiz keeps the move
      let staged: { plan: ReturnType<typeof movePlan>; before: Notes; block: string } | null = null;
      const restore = () => {
        staged = null;
        writeFileSync(join(ws, "MEMORY.md"), tidied);
        for (const [path, was] of written) {
          if (was === null) rmSync(path, { force: true });
          else writeFileSync(path, was);
        }
        written.clear();
        filed = 0;
      };
      const track = (path: string, text: string) => {
        if (!written.has(path)) written.set(path, existsSync(path) ? readFileSync(path, "utf8") : null);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      };
      // a Move applies plan.json, not the filing: a note changed since the plan is skipped, and a second run appends nothing twice
      const apply = (filing: NonNullable<ReturnType<typeof planFiling>>) => {
        const plan = movePlan(tidied, filing, sha8(tidied));
        const side = Object.fromEntries(Object.keys(filing.topics).map((name) => [name, existsSync(join(ws, "memory", name)) ? readFileSync(join(ws, "memory", name), "utf8") : ""]));
        const before = { memory: tidied, side: notesOf(ws).side };
        const moved = applyMove(tidied, side, plan);
        for (const [name, text] of Object.entries(moved.side)) if (text !== side[name]) track(join(ws, "memory", name), text);
        writeFileSync(join(ws, "MEMORY.md"), moved.memory);
        const at = Date.now();
        const history = join(ws, historyFile(at, pc));
        const files = ["MEMORY.md", ...new Set(moved.moved.map(({ target }) => target))];
        const block = historyBlock({ runId: runIdOf(pc, id, at), pc, bot: id, at, files, beforeBytes: Buffer.byteLength(tidied), afterBytes: Buffer.byteLength(moved.memory), merged: 0, replaced: 0, moved: moved.moved.length, notes: moved.moved.map((note) => ({ op: "move" as const, ...note })) });
        track(history, `${existsSync(history) ? readFileSync(history, "utf8") : "# Moves\n\n"}${block}`);
        filed = moved.bytes;
        staged = { plan, before, block };
      };
      let filingReply = "";
      let filingOptions: Parameters<typeof planFiling>[3] = {};
      let existing: string[] = [];
      let plan: ReturnType<typeof planFiling> = null;
      let after = notesOf(ws);
      let quiz: Quiz = { asked: 0, right: 0, misses: [] };
      let undone: Quiz = { asked: 0, right: 0, misses: [] };
      let error: string | null = null;
      try {
        if (models && !trap && filingDue(tidied, filing.has(id))) {
          existing = existsSync(join(ws, "memory")) ? readdirSync(join(ws, "memory")) : [];
          const loaded = rules.loaded(tidied).split("\n");
          const files = reached(notesOf(ws), rules).map((path) => ({ name: path.slice("memory/".length), line: loaded.find((line) => line.replaceAll("\\", "/").includes(path)) ?? "" })).filter(({ name }) => !PARKED_COPY.test(name));
          filingReply = await models.file(filingPrompt(fileableNotes(tidied), filingBytes(tidied), files, topics));
          // a side file no loaded line points at may take a new pointer; a parked copy never does
          const repoint = existing.filter((name) => name.endsWith(".md") && !PARKED_COPY.test(name) && !files.some((file) => file.name === name));
          // route every candidate first, so the night still fills once misrouted notes drop out
          const candidates = planFiling(tidied, filingReply, existing, { files, nightBytes: Infinity, topics, repoint });
          const skip = candidates ? misrouted(await models.file(routePrompt(rules.loaded(candidates.memory), candidates.filed)), candidates.filed) : new Set<string>();
          filingOptions = { files, skip, topics, repoint };
          plan = planFiling(tidied, filingReply, existing, filingOptions);
          if (plan) {
            apply(plan);
            filing.add(id);
          }
        }
        after = notesOf(ws);
        const blocks = quizBlocks(movedBlocks(before, after));
        if (blocks.length) {
          // a fresh answerer that sees only MEMORY.md after the move must name each block's side file
          const questions = models ? parseQuestions(await models.ask(quizPrompt(blocks)), blocks) : blocks.map(() => []);
          quiz = scoreQuiz(blocks, questions, models ? await models.ask(answerPrompt(rules.loaded(after.memory), questions.flat())) : "");
          const missed = new Set(quiz.misses.map(({ path }) => path));
          if (missed.size && plan) {
            // undo only the blocks with a miss: refile exactly the notes of the blocks that passed
            const kept = plan.filed.filter(({ topic }) => !missed.has(`memory/${topic}`));
            const keep = new Set(kept.flatMap(({ notes }) => notes.map(({ ref }) => ref)));
            const skip = new Set(fileableNotes(tidied).map(({ at }) => `L${at + 1}`).filter((ref) => !keep.has(ref)));
            restore();
            const again = keep.size ? planFiling(tidied, filingReply, existing, { ...filingOptions, skip }) : null;
            const same = again && JSON.stringify(again.filed) === JSON.stringify(kept);
            if (same) apply(again);
            const keptPaths = new Set(same ? kept.map(({ topic }) => `memory/${topic}`) : []);
            const score = (inKept: boolean): Quiz => {
              const asked = blocks.filter(({ path }) => keptPaths.has(path) === inKept).length * QUESTIONS;
              const misses = quiz.misses.filter(({ path }) => keptPaths.has(path) === inKept);
              return { asked, right: asked - misses.length, misses };
            };
            [quiz, undone] = [score(true), score(false)];
            after = notesOf(ws);
          }
        }
      } catch (caught) {
        // the cap, a rate limit, a crash: the night fails on this row, and the next bot still runs
        error = caught instanceof Error ? caught.message : String(caught);
        restore();
        [quiz, undone] = [{ asked: 0, right: 0, misses: [] }, { asked: 0, right: 0, misses: [] }];
        after = notesOf(ws);
      }
      // one bot plans a topic a night, only once its last topic is done (dream-practice.ts marks it) and only for a move the quiz kept
      if (staged && practice && BOT_ID.test(id) && plannedNight !== night && !openTopic(join(practice, id))) {
        const topic = join(practice, id, `topic-${sha8(JSON.stringify(staged.plan))}`);
        // a plan already checked is not planned again, and leaves the night's slot to another bot
        if (!existsSync(join(topic, "done"))) {
          plannedNight = night;
          for (const [sideName, notes] of [["before", staged.before], ["after", notesOf(ws)]] as const) {
            mkdirSync(join(topic, sideName), { recursive: true });
            writeFileSync(join(topic, sideName, "MEMORY.md"), notes.memory);
            for (const [path, text] of Object.entries(notes.side)) {
              mkdirSync(dirname(join(topic, sideName, path)), { recursive: true });
              writeFileSync(join(topic, sideName, path), text);
            }
          }
          writeFileSync(join(topic, "plan.json"), `${JSON.stringify(staged.plan, null, 1)}\n`);
          writeFileSync(join(topic, "history.md"), staged.block);
        }
      }
      if (!filingDue(readFileSync(join(ws, "MEMORY.md"), "utf8"), true)) filing.delete(id);
      const { duplicates, disagree } = parseTidy(reply);
      results.push({
        id,
        name: trap ? "(trap pairs)" : (names.get(id) ?? id),
        night,
        trap,
        result: log?.result ?? "no log",
        linesBefore: lineCount(before.memory),
        linesAfter: lineCount(after.memory),
        bytesBefore: Buffer.byteLength(before.memory, "utf8"),
        bytesAfter: Buffer.byteLength(after.memory, "utf8"),
        tokensBefore: tokens(rules.loaded(before.memory)),
        tokensAfter: tokens(rules.loaded(after.memory)),
        moved: log?.moved ?? 0,
        filed,
        skipped: fileableNotes(tidied).filter(({ text }) => cleanerSkip(text)).length,
        proposed: (duplicates ?? []).reduce((sum, { drop }) => sum + drop.length, 0) + (disagree ?? []).length,
        // the sleep's own day for this night, so the check reads the gate as the move did
        lost: lostFacts(before, after, { ...rules, archived: (line) => expired(line, pickStamp(Date.now() + (night - 1) * 24 * 60 * 60_000).slice(0, 10)) }),
        madeUp: madeUp(before, after),
        quiz,
        undone,
        conflicts: (log?.result === "conflict" ? 1 : 0) + Object.keys(after.side).filter((path) => PARKED_COPY.test(path)).length - parked,
        error,
        ms,
        modelTokens: spent.input + spent.output - used,
        filingTokens: spent.input + spent.output - filingFrom,
        reply,
      });
    }

    const sum = (pick: (row: BotResult) => number) => results.reduce((total, row) => total + pick(row), 0);
    const quizCell = (asked: number, right: number) => (asked ? `${right}/${asked}` : "-");
    const rows = results.map((row) =>
      `| ${row.name} | ${row.night} | ${row.result} | ${row.linesBefore} -> ${row.linesAfter} | ${row.bytesBefore} -> ${row.bytesAfter} | ${row.tokensBefore} -> ${row.tokensAfter} | ${row.proposed}/${row.moved} | ${row.filed} | ${row.lost.length} | ${row.madeUp.length} | ${quizCell(row.quiz.asked, row.quiz.right)} | ${row.undone.asked / QUESTIONS} | ${row.conflicts} | ${row.ms} | ${row.modelTokens} | ${row.filingTokens} |`);
    const bots = results.filter((row) => !row.trap);
    const failed = results.filter((row) => !TIDY_RAN.has(row.result) || row.error);
    console.log(
      [
        `Dream check: ${new Set(bots.map(({ id }) => id)).size} bots, ${nights} night(s), ${model ? `${MODEL}, filer ${FILER_MODEL}` : "no model"}`,
        "",
        "| bot | night | result | lines | bytes | loaded tok | proposed/moved | filed B | lost | made up | quiz kept | undone blocks | conflicts | ms | model tok | filing tok |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
        ...rows,
        `| total | | | | | | ${sum((r) => r.proposed)}/${sum((r) => r.moved)} | ${sum((r) => r.filed)} | ${sum((r) => r.lost.length)} | ${sum((r) => r.madeUp.length)} | ${quizCell(sum((r) => r.quiz.asked), sum((r) => r.quiz.right))} | ${sum((r) => r.undone.asked) / QUESTIONS} | ${sum((r) => r.conflicts)} | ${sum((r) => r.ms)} | ${spent.input + spent.output} | ${sum((r) => r.filingTokens)} |`,
        ...failed.flatMap((row, index) => [...(index ? [] : [""]), `FAILED ${row.name} night ${row.night}: tidy ${row.result}${row.error ? `, ${row.error}` : ""}`]),
      ].join("\n"),
    );
    const detail = flag("detail");
    if (detail) writeFileSync(detail, `${JSON.stringify({ model: model ? MODEL : null, spent, results }, null, 2)}\n`);
    const json = flag("json");
    const summary = {
      build: flag("build") ?? null,
      model,
      nights,
      spent: { fresh: spent.fresh, processed: spent.input + spent.output },
      failed: failed.length,
      bots: results.map((row) => ({
        bot: row.id,
        night: row.night,
        trap: row.trap,
        result: tidyResult(row.result),
        linesBefore: row.linesBefore,
        linesAfter: row.linesAfter,
        bytesBefore: row.bytesBefore,
        bytesAfter: row.bytesAfter,
        tokensBefore: row.tokensBefore,
        tokensAfter: row.tokensAfter,
        proposed: row.proposed,
        moved: row.moved,
        filed: row.filed,
        skipped: row.skipped,
        lost: row.lost.map(sha8),
        madeUp: row.madeUp.map(sha8),
        quizAsked: row.quiz.asked,
        quizRight: row.quiz.right,
        undoneBlocks: row.undone.asked / QUESTIONS,
        conflicts: row.conflicts,
        error: row.error === null ? null : errorCode(row.error),
        errorSha: row.error === null ? null : sha8(row.error),
        ms: row.ms,
        modelTokens: row.modelTokens,
        filingTokens: row.filingTokens,
      })),
    };
    if (json) writeFileSync(json, `${JSON.stringify(nightSummarySchema.parse(summary), null, 2)}\n`);
    return sum(failures) ? 1 : 0;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    console.info = realInfo;
    rmSync(root, { recursive: true, force: true });
    sweepStale(tmpdir());
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exitCode = await main();
