// Behind-the-scenes Forum use: error detection, outcome logging/ranking for SIM,
// mid-turn error recall delivery, and automatic fix posting after error -> recovery.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import type { ToolDetail } from "../shared/tool-detail.ts";
import { writeFileAtomic } from "./atomic.ts";
import {
  BOARD_USER,
  boardExcerpt,
  boardPostContentRevision,
  errorSig,
  fromRoom,
  isSystemError,
  type Board,
  type BoardPost,
  type VotelessBoard,
} from "./board.ts";
import { writeBoardPost } from "./board-routes.ts";
import { solvedFix } from "./forum-hold.ts";
import { reportsSuccess } from "./forum-search.ts";
import type { createForumVotes, ForumReading, VoteStep } from "./forum-vote.ts";
import { redactSecretsInText } from "./redact.ts";
import { appendRotatingLog } from "./rotating-log.ts";

/** The log keeps signatures and public proof, never private command arguments or output. */
export const FORUM_OUTCOMES_FILE = "forum-outcomes.ndjson";
/** Small local store of unfinished recall windows so restarts continue or expire them cleanly (ids/hashes only). */
const FORUM_OUTCOMES_ACTIVE_FILE = "forum-outcomes-active.json";
const OUTCOME_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** That turn + the next two turns without the same error returning end the watch unscored. */
const OUTCOME_CLEAN_TURNS = 3;
const ACTIVE_RECALL_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ACTIVE_PER_THREAD = 16;
const MAX_PENDING_TOOLS = 64;
const MIN_FIX_CHARS = 30;
const MAX_TITLE_CHARS = 160;
const MAX_ERROR_CHARS = 300;
const MAX_FIX_CHARS = 400;

const ERROR_WORD =
  /\b(?:err(?:or)?s?|fail(?:ed|s|ing|ure)?|exception|crash(?:ed|es|ing)?|panic(?:ked)?|fatal|segfault|traceback|stack\s*trace|timeout|timed?\s*out|refused|denied|unhandled|reject(?:ed|ion)?|corrupt(?:ed)?|invalid|unexpected|missing|not\s+found|cannot|can't|unable\s+to|abort(?:ed)?|locked|busy|mismatch|overflow)\b/i;
const ERROR_CODE =
  /\b(?:E[A-Z]{3,}[A-Z0-9_]*|ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|WinError\s+\d+|(?:TS|CS)\d{4,5}|[A-Z][a-zA-Z]*Error)\b/;
const ERROR_STATUS =
  /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?[1-9]\d*|(?:http|status)\s+[45]\d{2})\b/i;
/** Safe underscore-delimited retry and tool-failure categories from drivers. */
const SAFE_ERROR_CATEGORY =
  /\b(?:server_error|edge_error|connection_reset|rate_limited|service_unavailable|overloaded|invalid_request|unknown_model|not_found|tool_error(?::[A-Za-z0-9_-]{1,40})?|command_failed|exit_code_[1-9]\d*|rpc_error|spawn_error|terminal_exit)\b/i;

/** User-only problems (sign-in, billing, approvals, provider throttling) never belong on the Forum. */
const USER_ONLY_ERROR =
  /\b(?:log ?in|sign(?:ed)? ?(?:in|out)|re-?auth(?:enticat)?|password|api ?key|credential|payment ?due|billing|plan ?spent|usage ?limit|rate ?limit|overloaded|approval|auto mode couldn't|skipped while you were away|waiting on you)\b/i;

/** Replies or remedies indicating the bot did not actually solve the problem or is still in progress. */
const UNRESOLVED_REPLY =
  /\b(?:still fail(?:s|ing|ed)?|still broken|no solution|could(?:n't| not) (?:fix|resolve|run|complete)|unable to (?:fix|resolve|run|complete)|blocked (?:on|by)|waiting on (?:you|your)|need(?:s)? your (?:approval|input|login|key)|please (?:log ?in|sign ?in|approve|run)|i can do that|let me (?:check|try|look)|working on (?:it|this)|if you want me to)\b/i;

const META_TOOL = /(?:^|__)(?:no_reply_needed|ask_user|board_search|board_post|update_task_state)$/;
const SEARCH_TOOL = /^(?:grep|glob|search|find|find_by_name|grep_search|ripgrep|list_dir)$/i;
const INSPECT_TOOL = /^(?:read|read_file|view_file|grep|glob|search|find|find_by_name|grep_search|ripgrep|list_dir|ls)$/i;
const SHELL_TOOL = /^(?:bash|shell|sh|zsh|powershell|pwsh|cmd|run_command|execute|terminal)$/i;
const SEARCH_CMD = /^(?:rg|grep|egrep|fgrep|find|findstr|select-string|ag|ack|fd|ls|dir)\b/i;
const STATUS_WORD = /^(?:failed|passed|ok|error|exited|succeeded|done)$/i;
const EMPTY_SEARCH_OUTPUT = /\b(?:no matches|not found|0 matches|exited?\s+(?:with\s+)?(?:code\s+)?1)\b/i;
const HARD_ERROR_IN_SEARCH = /\b(?:EPERM|EACCES|ENOENT|ENOMEM|SIGSEGV|segfault|panic|syntax\s*error|fatal|permission\s+denied)\b/i;
const AUTO_POST_COOLDOWN_MS = 60 * 60_000;
const PATH_LIKE = /(?:[a-zA-Z]:[\\/]|(?:^|[\s(])\/[\w.-]+\/[\w.-]+)/;
const URL_LIKE = /https?:\/\/\S+/i;
const PIN_OR_LONG_NUM = /(?<![A-Za-z0-9_])\d{4,}(?![A-Za-z0-9_])/;
const APPROVED_ERROR_TOKEN =
  /\b(?:E[A-Z]{3,}[A-Z0-9_]*|ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|WinError\s+\d+|(?:TS|CS)\d{4,5}|[A-Z][a-zA-Z]*Error|(?:HTTP|status)\s+[45]\d{2}|exit(?:ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?[1-9]\d*|server_error|edge_error|connection_reset|timeout|tool_error|command_failed)\b/i;

/** True when text describes a concrete error rather than general chat. Ported from feat/forum-peer-1213. */
export function isRealErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !errorSig(trimmed)) return false;
  return ERROR_CODE.test(trimmed) || ERROR_STATUS.test(trimmed) || SAFE_ERROR_CATEGORY.test(trimmed) || ERROR_WORD.test(trimmed);
}

const TYPED_CODE = /\b(?:ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|WinError\s+\d+|(?:TS|CS)\d{4,5}|[A-Z][a-zA-Z]*(?:Error|Exception))\b/;
const PASTED_ERROR = /^\s*(?:traceback \(most recent call last\)|(?:[\w.-]+:\s*)*(?:error|fatal|panic)(?:\s*\[[^\]\n]*\])?:\s*\S|p?npm (?:err!|error)\s|at \S+ \(.+:\d+:\d+\))/im;

/** True when a typed message holds an error itself: pasted output, a code or an exception. A sentence that says "failed" does not. */
export function holdsRealError(text: string): boolean {
  if (!errorSig(text)) return false;
  return TYPED_CODE.test(text) || ERROR_STATUS.test(text) || PASTED_ERROR.test(text) || (text.match(/\bE[A-Z0-9]{3,}\b/g) ?? []).some(isSystemError);
}

/** Transient network/provider hiccups that can clear on their own without proving a recalled fix worked. */
const TRANSIENT_ERROR =
  /\b(?:timeout|timed?\s*out|etimedout|econnreset|econnrefused|connection_reset|server_error|edge_error|overloaded|rate_limited|rate\s*limit|service_unavailable|temporar(?:y|ily)|(?:http|status)\s*[:/]?\s*(?:429|502|503|504))\b/i;

export function isTransientErrorText(text: string): boolean {
  return TRANSIENT_ERROR.test(text);
}

/** Private Forum recall eligibility, independent of file memory; keeps Cloud VM excluded unless private context is allowed there. */
export function supportsPrivateForumRecall(driverKind: string): boolean {
  return driverKind !== "boxAgent";
}

const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,40}$/;

/** Extracts a safe, non-private failure code or tool category from any driver's failed tool event. */
export function safeToolErrorCode(input: {
  toolName?: string;
  exitCode?: number | null;
  status?: string;
  text?: string;
}): string | undefined {
  const text = (input.text ?? "").slice(0, 1_500);
  if (text && !isUserOnlyError(text)) {
    const code = ERROR_CODE.exec(text)?.[0] ?? ERROR_STATUS.exec(text)?.[0] ?? SAFE_ERROR_CATEGORY.exec(text)?.[0];
    if (code) return code.replace(/\s+/g, " ").trim();
  }
  if (typeof input.exitCode === "number" && Number.isInteger(input.exitCode) && input.exitCode !== 0) {
    return `exit code ${input.exitCode}`;
  }
  const cleanStatus = (input.status ?? "").trim().replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 32);
  if (cleanStatus && cleanStatus !== "failed" && cleanStatus !== "error" && cleanStatus !== "completed") {
    return `tool_error:${cleanStatus}`;
  }
  const rawName = (input.toolName ?? "").trim().split(/[\\/:.\s]+/).pop() ?? "";
  const safeName = rawName.replace(/[^A-Za-z0-9_-]+/g, "").toLowerCase().slice(0, 40);
  if (safeName && SAFE_TOOL_NAME.test(safeName)) return `tool_error:${safeName}`;
  return "command_failed";
}

function isUserOnlyError(text: string): boolean {
  return USER_ONLY_ERROR.test(text) || redactSecretsInText(text) !== text;
}

function sanitizeLine(text: string): string {
  return redactSecretsInText(text)
    .replace(/<([a-zA-Z][\w-]*)>/g, "‹$1›")
    .replace(/<\/?[a-zA-Z!][^<>]*>/g, " ")
    .replace(/\[\s*\/?\s*Wink\b[^\]]*\]?/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const proofSchema = z.object({ failed: z.string(), step: z.string(), passed: z.string(), first: z.literal(true).optional() });
type Proof = z.infer<typeof proofSchema>;
export type ForumProof = Proof & { botId: string; at: number };

export interface ForumOutcomeRow {
  at: number;
  /** Old "helped" rows have no proof and never count as votes. */
  kind: "recall" | "helped" | "missed" | "expired";
  id: string;
  botId: string;
  postIds: string[];
  errorSig: string;
  postRevs?: Record<string, string>;
  proof?: Proof;
}

export interface ForumOutcomesDeps {
  dir: string;
  board: Pick<Board, "get">;
  changed?: () => void;
  now?: () => number;
  on?: () => boolean;
}

interface ActiveRecall {
  id: string;
  botId: string;
  threadId: string;
  postIds: string[];
  errorSig: string;
  postRevs: Record<string, string>;
  cleanTurnsLeft: number;
  fromError: boolean;
  transient: boolean;
  ambiguous: boolean;
  triedPostIds: Set<string>;
  /** In-memory failing commands and words from the triggering error (never persisted to disk). */
  failingCommands: Set<string>;
  failingTokens: Set<string>;
  at: number;
}

const outcomeRowSchema = z.object({
  at: z.number(),
  kind: z.enum(["recall", "helped", "missed", "expired"]),
  id: z.string(),
  botId: z.string(),
  postIds: z.array(z.string()),
  errorSig: z.string(),
  postRevs: z.record(z.string(), z.string()).optional(),
  proof: proofSchema.optional(),
});

const savedActiveRecallSchema = z.object({
  id: z.string(),
  botId: z.string(),
  threadId: z.string(),
  postIds: z.array(z.string()),
  errorSig: z.string(),
  postRevs: z.record(z.string(), z.string()),
  cleanTurnsLeft: z.number().int().positive(),
  fromError: z.boolean(),
  transient: z.boolean(),
  ambiguous: z.boolean(),
  triedPostIds: z.array(z.string()),
  at: z.number(),
});

const savedActiveListSchema = z.array(savedActiveRecallSchema);

const CLI_RUNNERS = new Set([
  "pnpm", "npm", "npx", "yarn", "bun", "bunx", "corepack",
  "git", "gh", "node", "deno", "python", "python3", "pip", "pip3", "uv", "poetry", "pytest",
  "cargo", "rustup", "go", "dotnet", "mvn", "gradle", "docker", "kubectl", "helm",
  "make", "cmake", "ninja", "tsc", "vite", "vitest", "jest", "esbuild", "webpack", "rollup",
  "eslint", "oxlint", "prettier", "biome", "wrangler", "electron", "sqlite3", "psql",
  "curl", "wget", "ssh", "scp", "rsync", "tar", "unzip", "chmod", "chown", "ln", "mkdir", "rm", "rmdir", "mv", "cp",
  "kill", "pkill", "taskkill", "stop-process", "set-content", "get-content",
]);
const PKG_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const CMD_CLAUSE_STOP = new Set(
  "a an the and or but not in on at to for of by from with into onto over under before after while during until then when where if else is are was were be been being have has had do does did will can could would should may might must again once first next last instead still fails failed fail failing failure error errors passed pass ok exited exit status code".split(
    " ",
  ),
);
const REMEDY_STOP = new Set(
  (
    "the and for are but not you your with this that from have has had was were will can could would should into onto about when then than there their they them our out off its been being which what who how why all any some just also only very more most need needs must may might make makes made use using used get set add put let try tried retry retrying again once first second next last after before while during until without instead still same other another new old current local global default custom clean cleanly properly directly manually back over under through around here now both each every sure confirm verify check checked " +
    "run running ran exec execute tool tools bash shell sh zsh cmd powershell pwsh terminal command commands script scripts read edit write grep glob find search list view open save create delete remove update change move copy paste patch apply call calls invoke start stop restart restarting clear " +
    "error errors err fail failed fails failure failing fix fixed fixes issue issues problem broken bug warn warning exit exited code status ok pass passed passing success succeeded done complete completed result results output stdout stderr log logs message line lines text string value type name data item entry step steps task work working turn " +
    "pnpm npm npx yarn bun bunx git node deno python python3 pip pip3 cargo go dotnet make tsc vitest jest pytest curl wget rm rmdir cp mv mkdir ls cat echo " +
    "install build test tests testing lint format typecheck watch serve deploy publish push pull fetch merge diff commit checkout branch clone reset upgrade help info show " +
    "repo repository root workspace workspaces package packages module modules file files folder folders dir directory path paths project projects app src dist dev server client host port url http https api config configuration option options setting settings env version cache lock index main json yaml toml txt md ts tsx js jsx mjs cjs"
  ).split(" "),
);

function extractRemedyText(fix: string): string {
  const trimmed = fix.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/^[\s\S]*?\bFix\b[^:\n]{0,20}:\s*/i, "").trim();
  return stripped || trimmed;
}

function cleanCmdPart(raw: string): { text: string; endsClause: boolean } {
  const trimmed = raw.trim();
  const endsClause = /[.,;:!?]$/.test(trimmed) || /^(?:&&|\|\||\|)$/.test(trimmed);
  const stripped = trimmed.replace(/^[`"'([{]+|[`"'.,;:!?)}\]]+$/g, "").toLowerCase();
  return { text: stripped, endsClause };
}

function extractCommands(text: string): Set<string> {
  const cmds = new Set<string>();
  const rawParts = text.normalize("NFKC").split(/\s+/).filter(Boolean);
  for (let i = 0; i < rawParts.length; i++) {
    const head = cleanCmdPart(rawParts[i]!);
    if (!head.text || !CLI_RUNNERS.has(head.text) || head.endsClause) continue;
    const runner = head.text;
    let sub = "";
    let scanned = 0;
    for (let j = i + 1; j < rawParts.length && scanned < 6; j++) {
      const part = cleanCmdPart(rawParts[j]!);
      if (!part.text) {
        if (part.endsClause) break;
        continue;
      }
      if (CMD_CLAUSE_STOP.has(part.text) || CLI_RUNNERS.has(part.text)) break;
      scanned++;
      if (PKG_MANAGERS.has(runner) && part.text === "run" && !sub) {
        if (part.endsClause) break;
        continue;
      }
      const norm = PKG_MANAGERS.has(runner) && part.text === "i" && !sub ? "install" : part.text;
      if (norm.startsWith("--")) {
        if (norm.length >= 4) {
          cmds.add(`${runner} ${norm}`);
          if (sub) cmds.add(`${runner} ${sub} ${norm}`);
        }
      } else if (norm.startsWith("-")) {
        // Skip bare short flags like `-rf` so only concrete target args or long flags match.
      } else if (!sub) {
        sub = norm;
        cmds.add(`${runner} ${sub}`);
      } else {
        cmds.add(`${runner} ${sub} ${norm}`);
        if (norm.startsWith(".") || norm.startsWith("@") || norm.includes("/") || norm.includes("_")) {
          cmds.add(`${runner} ${norm}`);
        }
      }
      if (part.endsClause) break;
    }
  }
  return cmds;
}

function extractRawWords(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase().normalize("NFKC");
  for (const word of lower.split(/[^\p{L}\p{N}_]+/u)) {
    if (word.length >= 3) out.add(word);
  }
  for (const part of lower.split(/\s+/)) {
    const cleaned = part.replace(/^[`"'([{]+|[`"'.,;:!?)}\]]+$/g, "");
    if (!cleaned) continue;
    if (/^--[a-z0-9][a-z0-9_-]{2,}$/.test(cleaned)) out.add(cleaned);
    else if (/^\.[a-z0-9][a-z0-9_-]{1,}$/.test(cleaned)) out.add(cleaned);
    else if (/^[a-z0-9_]+(?:[.-][a-z0-9_]+)+$/.test(cleaned) && cleaned.length >= 4) out.add(cleaned);
  }
  return out;
}

function extractWorkEvidence(text: string): Set<string> {
  const out = new Set<string>();
  for (const cmd of extractCommands(text)) out.add(`cmd:${cmd}`);
  for (const tok of extractRawWords(text)) {
    if (!REMEDY_STOP.has(tok)) out.add(tok);
  }
  return out;
}

/** Distinctive commands and tokens from a post's fix text only, excluding title/failing-command words. */
function extractRemedyEvidence(
  post: Pick<BoardPost, "title" | "fix">,
  failingCommands: ReadonlySet<string>,
  failingTokens: ReadonlySet<string>,
): Set<string> {
  const remedyText = extractRemedyText(post.fix);
  if (!remedyText) return new Set();
  const titleCommands = extractCommands(post.title);
  const titleWords = extractRawWords(post.title);
  const out = new Set<string>();
  for (const cmd of extractCommands(remedyText)) {
    if (!titleCommands.has(cmd) && !failingCommands.has(cmd)) out.add(`cmd:${cmd}`);
  }
  for (const tok of extractRawWords(remedyText)) {
    if (!REMEDY_STOP.has(tok) && !titleWords.has(tok) && !failingTokens.has(tok)) out.add(tok);
  }
  return out;
}

const statKey = (postId: string, rev: string) => `${postId}\n${rev}`;

function parseOutcomeLine(line: string): ForumOutcomeRow | null {
  if (!line.trim()) return null;
  try {
    const parsed = outcomeRowSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Read-only loader for forum-outcomes.ndjson (and rotated .1 if present). Accepts a data dir or file path. */
export function readForumOutcomeRows(dirOrFile: string): ForumOutcomeRow[] {
  let file = dirOrFile;
  try {
    if (statSync(dirOrFile).isDirectory()) file = join(dirOrFile, FORUM_OUTCOMES_FILE);
  } catch {
    if (!dirOrFile.endsWith(".ndjson")) file = join(dirOrFile, FORUM_OUTCOMES_FILE);
  }
  const rows: ForumOutcomeRow[] = [];
  for (const path of [`${file}.1`, file]) {
    if (!existsSync(path)) continue;
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const row = parseOutcomeLine(line);
      if (row) rows.push(row);
    }
  }
  return rows;
}

interface ForumPostSummary {
  postId: string;
  recalls: number;
  helped: number;
  missed: number;
  net: number;
  title?: string;
}

export interface ForumOutcomeSummary {
  recalls: number;
  helped: number;
  missed: number;
  expired: number;
  pending: number;
  unmatched: { helped: number; missed: number; expired: number };
  topPosts: ForumPostSummary[];
}

export function summarizeForumOutcomes(
  rows: readonly ForumOutcomeRow[],
  opts?: { sinceMs?: number; top?: number; titles?: ReadonlyMap<string, string> },
): ForumOutcomeSummary {
  const since = opts?.sinceMs ?? 0;
  const top = opts?.top ?? 10;
  const selectedRecalls = new Map<string, ForumOutcomeRow>();
  const perPost = new Map<string, { recalls: number; helped: number; missed: number }>();
  const bucket = (postId: string) => {
    let entry = perPost.get(postId);
    if (!entry) {
      entry = { recalls: 0, helped: 0, missed: 0 };
      perPost.set(postId, entry);
    }
    return entry;
  };

  // Pass 1: select recalls within the requested window first so outcomes never exceed recalls.
  for (const row of rows) {
    if (row.kind !== "recall") continue;
    if (since && row.at < since) continue;
    if (selectedRecalls.has(row.id)) continue;
    selectedRecalls.set(row.id, row);
    for (const postId of new Set(row.postIds)) bucket(postId).recalls++;
  }

  // Pass 2: join terminal outcomes by recall ID; report orphaned/out-of-window outcomes separately.
  const resolvedIds = new Set<string>();
  let helped = 0;
  let missed = 0;
  let expired = 0;
  const unmatched = { helped: 0, missed: 0, expired: 0 };
  for (const row of rows) {
    if (row.kind === "recall") continue;
    const recall = selectedRecalls.get(row.id);
    if (!recall) {
      if (!since || row.at >= since) unmatched[row.kind]++;
      continue;
    }
    if (resolvedIds.has(row.id)) continue;
    resolvedIds.add(row.id);
    if (row.kind === "helped") {
      helped++;
      const valid = new Set(recall.postIds);
      for (const postId of new Set(row.postIds)) if (valid.has(postId)) bucket(postId).helped++;
    } else if (row.kind === "missed") {
      missed++;
      const valid = new Set(recall.postIds);
      for (const postId of new Set(row.postIds)) if (valid.has(postId)) bucket(postId).missed++;
    } else {
      expired++;
    }
  }

  const recalls = selectedRecalls.size;
  const pending = Math.max(0, recalls - resolvedIds.size);
  const topPosts: ForumPostSummary[] = [...perPost.entries()]
    .map(([postId, counts]) => {
      const item: ForumPostSummary = { postId, ...counts, net: counts.helped - counts.missed };
      const title = opts?.titles?.get(postId);
      if (title) item.title = title;
      return item;
    })
    .sort((a, b) => b.helped - a.helped || b.net - a.net || b.recalls - a.recalls || a.postId.localeCompare(b.postId))
    .slice(0, top);
  return { recalls, helped, missed, expired, pending, unmatched, topPosts };
}

function unfinishedLine(file: string) {
  if (!existsSync(file)) return false;
  const size = statSync(file).size;
  if (!size) return false;
  const fd = openSync(file, "r");
  try {
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

export function createForumOutcomes(deps: ForumOutcomesDeps) {
  const now = deps.now ?? Date.now;
  const enabled = deps.on ?? (() => true);
  const file = join(deps.dir, FORUM_OUTCOMES_FILE);
  const activeFile = join(deps.dir, FORUM_OUTCOMES_ACTIVE_FILE);
  const active = new Map<string, ActiveRecall[]>();
  const misses = new Map<string, number>();
  const proven = new Map<string, ForumOutcomeRow>();
  const recorded = (id: string) => {
    for (const row of proven.values()) if (row.id === id) return true;
    return false;
  };
  const remember = (row: ForumOutcomeRow) => {
    if (row.kind === "helped" && row.proof && row.postIds.length === 1) proven.set(statKey(row.botId, row.postIds[0]!), row);
  };
  /** Recall IDs already counted in-memory before background hydration finishes, so hydration never double-counts them. */
  const liveResolvedIds = new Set<string>();
  let hydrated = false;

  // Coalesced async write queue so hot send/completion paths never wait on synchronous disk I/O or file locks.
  let pendingLogLines: string[] = [];
  let firstAppend = true;
  let activeSnapshot: string | null = null;
  let flushHandle: NodeJS.Immediate | null = null;
  let flushWaiters: Array<(written: boolean) => void> = [];

  const drainWrites = () => {
    flushHandle = null;
    const lines = pendingLogLines;
    pendingLogLines = [];
    const snapshot = activeSnapshot;
    activeSnapshot = null;
    const waiters = flushWaiters;
    flushWaiters = [];
    let written = true;
    if (lines.length) {
      try {
        mkdirSync(deps.dir, { recursive: true });
        if (firstAppend && unfinishedLine(file)) lines.unshift("\n");
        appendRotatingLog(file, lines.join(""), OUTCOME_LOG_MAX_BYTES);
        firstAppend = false;
      } catch (cause) {
        written = false;
        console.warn(`forum outcomes: ${cause}`);
      }
    }
    if (snapshot !== null) {
      try {
        mkdirSync(deps.dir, { recursive: true });
        writeFileAtomic(activeFile, snapshot);
      } catch (cause) {
        console.warn(`forum outcomes active save: ${cause}`);
      }
    }
    for (const resolveWaiter of waiters) resolveWaiter(written);
  };

  const scheduleWrite = () => {
    if (!flushHandle) flushHandle = setImmediate(drainWrites);
  };

  // Build historical scores asynchronously in chunks so the first send after restart stays < 20 ms.
  const hydratePromise = (async () => {
    const hydratedMisses = new Map<string, number>();
    const recallRevs = new Map<string, Record<string, string>>();
    const CHUNK_LINES = 2_000;
    for (const path of [`${file}.1`, file]) {
      let text = "";
      try {
        text = await readFile(path, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const row = parseOutcomeLine(lines[i]!);
        if (row) {
          remember(row);
          if (row.kind === "recall") {
            if (row.postRevs) recallRevs.set(row.id, row.postRevs);
          } else if (row.kind === "missed" && !liveResolvedIds.has(row.id)) {
            const revs = row.postRevs ?? recallRevs.get(row.id);
            for (const postId of row.postIds) {
              const rev = revs?.[postId];
              if (!rev) continue;
              const key = statKey(postId, rev);
              hydratedMisses.set(key, (hydratedMisses.get(key) ?? 0) + 1);
            }
          }
        }
        if ((i + 1) % CHUNK_LINES === 0) {
          await new Promise<void>((resolveTick) => setImmediate(resolveTick));
        }
      }
    }
    for (const [key, hist] of hydratedMisses) misses.set(key, (misses.get(key) ?? 0) + hist);
    hydrated = true;
    liveResolvedIds.clear();
  })();

  const append = (row: ForumOutcomeRow) => {
    pendingLogLines.push(`${JSON.stringify(row)}\n`);
    scheduleWrite();
  };

  const saveActive = () => {
    const serialized = [...active.values()].flatMap((list) =>
      list.map((item) => ({
        id: item.id,
        botId: item.botId,
        threadId: item.threadId,
        postIds: item.postIds,
        errorSig: item.errorSig,
        postRevs: item.postRevs,
        cleanTurnsLeft: item.cleanTurnsLeft,
        fromError: item.fromError,
        transient: item.transient,
        ambiguous: item.ambiguous,
        triedPostIds: [...item.triedPostIds],
        at: item.at,
      })),
    );
    activeSnapshot = `${JSON.stringify(serialized)}\n`;
    scheduleWrite();
  };

  const countMiss = (postIds: readonly string[], postRevs: Record<string, string>) => {
    for (const postId of postIds) {
      const post = deps.board.get(postId);
      const rev = postRevs[postId] ?? (post ? boardPostContentRevision(post) : "");
      if (!rev) continue;
      const key = statKey(postId, rev);
      misses.set(key, (misses.get(key) ?? 0) + 1);
    }
  };

  const subsetRevs = (postIds: readonly string[], all: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const id of postIds) {
      const rev = all[id];
      if (rev) out[id] = rev;
    }
    return out;
  };

  const resolve = (item: ActiveRecall, outcome: "missed" | "expired", targetPostIds: readonly string[] = item.postIds) => {
    const ids = [...new Set(targetPostIds)];
    const revs = subsetRevs(ids, item.postRevs);
    if (outcome === "missed") {
      if (!hydrated) liveResolvedIds.add(item.id);
      countMiss(ids, revs);
    }
    append({
      at: now(),
      kind: outcome,
      id: item.id,
      botId: item.botId,
      postIds: ids,
      errorSig: item.errorSig,
      ...(Object.keys(revs).length ? { postRevs: revs } : {}),
    });
  };

  // Restore unfinished active windows across restart (or explicitly expire stale ones).
  if (existsSync(activeFile)) {
    try {
      const parsed = savedActiveListSchema.safeParse(JSON.parse(readFileSync(activeFile, "utf8")));
      if (parsed.success) {
        const current = now();
        let mutated = false;
        for (const saved of parsed.data) {
          const item: ActiveRecall = {
            ...saved,
            triedPostIds: new Set(saved.triedPostIds),
            failingCommands: new Set(),
            failingTokens: new Set(),
          };
          if (current - item.at > ACTIVE_RECALL_MAX_AGE_MS) {
            resolve(item, "expired");
            mutated = true;
            continue;
          }
          const list = active.get(item.threadId) ?? [];
          list.push(item);
          active.set(item.threadId, list);
        }
        if (mutated) saveActive();
      }
    } catch {
      // ignore corrupt local active state
    }
  }

  return {
    /** Resolves once background score hydration from forum-outcomes.ndjson(.1) completes. */
    ready(): Promise<void> {
      return hydratePromise;
    },
    proofs(post: BoardPost): ForumProof[] {
      const revision = boardPostContentRevision(post);
      return [...proven.values()].flatMap(({ botId, at, proof, postIds, postRevs }) =>
        proof && botId !== post.author_bot_id && postIds[0] === post.id && postRevs?.[post.id] === revision ? [{ botId, at, ...proof }] : []);
    },
    recorded,
    async recordUse(botId: string, source: BoardPost, problem: string, proof: Proof, passed: boolean, caseId?: string) {
      if (!hydrated) await hydratePromise;
      if (caseId && recorded(caseId)) return;
      const post = deps.board.get(source.id);
      if (!enabled() || !post || post.author_bot_id === botId || post.author_bot_id !== source.author_bot_id || fromRoom(post)) return;
      const revision = boardPostContentRevision(post);
      if (revision !== boardPostContentRevision(source) || proven.has(statKey(botId, post.id))) return;
      const row = { id: caseId ?? "r" + randomBytes(6).toString("hex"), at: now(), botId, postIds: [post.id], postRevs: { [post.id]: revision }, errorSig: problem };
      append({ ...row, kind: "recall" });
      if (!passed) {
        countMiss(row.postIds, row.postRevs);
        append({ ...row, kind: "missed" });
        return;
      }
      const result: ForumOutcomeRow = { ...row, kind: "helped", proof };
      remember(result);
      append(result);
      const written = !caseId || await new Promise<boolean>((resolve) => flushWaiters.push(resolve));
      if (!written) {
        proven.delete(statKey(botId, post.id));
        return false;
      }
      deps.changed?.();
    },
    /** Resolves once all queued outcome log and active-state writes have landed. */
    async flush(): Promise<void> {
      if (!hydrated) await hydratePromise;
      if (!flushHandle && !pendingLogLines.length && activeSnapshot === null) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveWaiter) => {
        flushWaiters.push(() => resolveWaiter());
        scheduleWrite();
      });
    },
    clearPending(): void {
      if (!active.size) return;
      for (const list of active.values()) {
        for (const item of list) resolve(item, "expired");
      }
      active.clear();
      saveActive();
    },
    recordRecall(input: {
      botId: string;
      threadId: string;
      postIds: readonly string[];
      errorSig: string;
      postErrorSigs?: readonly string[];
      fromError?: boolean;
      transient?: boolean;
      triedPostIds?: readonly string[];
      queryText?: string;
    }): string {
      if (!enabled() || !input.postIds.length) return "";
      const id = `r${randomBytes(6).toString("hex")}`;
      const postIds = [...new Set(input.postIds)];
      const postRevs: Record<string, string> = {};
      for (const postId of postIds) {
        const post = deps.board.get(postId);
        if (post) postRevs[postId] = boardPostContentRevision(post);
      }
      const ts = now();
      const list = active.get(input.threadId) ?? [];
      list.push({
        id,
        botId: input.botId,
        threadId: input.threadId,
        postIds,
        errorSig: input.errorSig,
        postRevs,
        cleanTurnsLeft: OUTCOME_CLEAN_TURNS,
        fromError: input.fromError ?? true,
        transient: input.transient ?? false,
        ambiguous: false,
        triedPostIds: new Set((input.triedPostIds ?? []).filter((pid) => postIds.includes(pid))),
        failingCommands: input.queryText ? extractCommands(input.queryText.slice(0, 2_000)) : new Set(),
        failingTokens: input.queryText ? extractRawWords(input.queryText.slice(0, 2_000)) : new Set(),
        at: ts,
      });
      while (list.length > MAX_ACTIVE_PER_THREAD) {
        const displaced = list.shift()!;
        resolve(displaced, "expired");
      }
      active.set(input.threadId, list);
      append({
        at: ts,
        kind: "recall",
        id,
        botId: input.botId,
        postIds,
        errorSig: input.errorSig,
        ...(Object.keys(postRevs).length ? { postRevs } : {}),
      });
      saveActive();
      return id;
    },
    /** Explicitly record evidence that specific recalled post(s) were tried on this thread. */
    markTried(threadId: string, postIds: readonly string[]): void {
      if (!enabled() || !postIds.length) return;
      const list = active.get(threadId);
      if (!list?.length) return;
      const wanted = new Set(postIds);
      let changed = false;
      for (const item of list) {
        const hits = item.postIds.filter((id) => wanted.has(id));
        if (!hits.length) continue;
        for (const id of hits) item.triedPostIds.add(id);
        item.ambiguous = false;
        changed = true;
      }
      if (changed) saveActive();
    },
    /** Match successful tool work in memory against active recall remedies to identify which fix(es) were actually tried. */
    observeToolWork(botId: string, threadId: string, workText: string): void {
      if (!enabled() || !workText.trim()) return;
      const list = active.get(threadId);
      if (!list?.length) return;
      const workEvidence = extractWorkEvidence(workText.slice(0, 2_000));
      if (!workEvidence.size) return;
      let changed = false;
      for (const item of list) {
        if (item.botId !== botId || !item.fromError) continue;
        if (item.postIds.length === 1) {
          const postId = item.postIds[0]!;
          const post = deps.board.get(postId);
          if (!post) continue;
          const remedyEvidence = extractRemedyEvidence(post, item.failingCommands, item.failingTokens);
          for (const ev of workEvidence) {
            if (remedyEvidence.has(ev)) {
              if (!item.triedPostIds.has(postId)) {
                item.triedPostIds.add(postId);
                changed = true;
              }
              break;
            }
          }
          continue;
        }
        // Multiple suggestions: credit only a fix uniquely distinguished by the executed tool work.
        const postEvidenceMap = new Map<string, Set<string>>();
        const docFreq = new Map<string, number>();
        for (const postId of item.postIds) {
          const post = deps.board.get(postId);
          const set = post ? extractRemedyEvidence(post, item.failingCommands, item.failingTokens) : new Set<string>();
          postEvidenceMap.set(postId, set);
          for (const ev of set) docFreq.set(ev, (docFreq.get(ev) ?? 0) + 1);
        }
        let bestId = "";
        let bestUnique = 0;
        let tiedUnique = false;
        let anyOverlapCount = 0;
        for (const postId of item.postIds) {
          const set = postEvidenceMap.get(postId)!;
          let uniqueHits = 0;
          let totalHits = 0;
          for (const ev of workEvidence) {
            if (!set.has(ev)) continue;
            totalHits++;
            if (docFreq.get(ev) === 1) uniqueHits++;
          }
          if (totalHits > 0) anyOverlapCount++;
          if (uniqueHits > bestUnique) {
            bestUnique = uniqueHits;
            bestId = postId;
            tiedUnique = false;
          } else if (uniqueHits > 0 && uniqueHits === bestUnique) {
            tiedUnique = true;
          }
        }
        if (bestUnique > 0 && !tiedUnique && bestId) {
          if (!item.triedPostIds.has(bestId) || item.ambiguous) {
            item.triedPostIds.add(bestId);
            item.ambiguous = false;
            changed = true;
          }
        } else if ((tiedUnique || anyOverlapCount > 1) && item.triedPostIds.size === 0 && !item.ambiguous) {
          item.ambiguous = true;
          changed = true;
        }
      }
      if (changed) saveActive();
    },
    observeError(botId: string, threadId: string, errSig: string, _matchedPostIds: readonly string[] = [], failingWorkText?: string): void {
      if (!enabled() || !errSig) return;
      const list = active.get(threadId);
      if (!list?.length) return;
      const failingCmds = failingWorkText ? extractCommands(failingWorkText.slice(0, 2_000)) : undefined;
      const kept: ActiveRecall[] = [];
      let changed = false;
      for (const item of list) {
        // Match only the exact error signature for this recall; never cascade across distinct errors via shared post IDs.
        if (item.botId === botId && item.errorSig === errSig) {
          changed = true;
          if (item.transient) {
            resolve(item, "expired");
          } else if (item.postIds.length === 1) {
            resolve(item, "missed", item.postIds);
          } else if (item.triedPostIds.size > 0 && !item.ambiguous) {
            resolve(item, "missed", [...item.triedPostIds]);
          } else {
            resolve(item, "expired");
          }
        } else {
          if (failingCmds?.size && item.botId === botId) {
            for (const cmd of failingCmds) item.failingCommands.add(cmd);
          }
          kept.push(item);
        }
      }
      if (!changed) return;
      if (kept.length) active.set(threadId, kept);
      else active.delete(threadId);
      saveActive();
    },
    /** Confirmed recurrence from a held-call blocker matching a prior recall offer: resolve only the newest matching recall and its matched post subset. */
    observeMissed(botId: string, threadId: string, postIds: readonly string[]): void {
      if (!enabled() || !postIds.length) return;
      const list = active.get(threadId);
      if (!list?.length) return;
      const wanted = new Set(postIds);
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i]!;
        if (item.botId !== botId) continue;
        const subset = item.postIds.filter((id) => wanted.has(id));
        if (!subset.length) continue;
        list.splice(i, 1);
        if (item.transient) resolve(item, "expired");
        else resolve(item, "missed", subset);
        if (list.length) active.set(threadId, list);
        else active.delete(threadId);
        saveActive();
        return;
      }
    },
    turnEnded(threadId: string, ok: boolean): void {
      const list = active.get(threadId);
      if (!list?.length) return;
      if (!enabled()) {
        for (const item of list) resolve(item, "expired");
        active.delete(threadId);
        saveActive();
        return;
      }
      if (!ok) {
        // Failed, stopped, or abandoned turns expire active recalls unscored rather than crediting them after later unrelated turns.
        for (const item of list) resolve(item, "expired");
        active.delete(threadId);
        saveActive();
        return;
      }
      const kept: ActiveRecall[] = [];
      for (const item of list) {
        item.cleanTurnsLeft--;
        if (item.cleanTurnsLeft <= 0) resolve(item, "expired");
        else kept.push(item);
      }
      if (kept.length) active.set(threadId, kept);
      else active.delete(threadId);
      saveActive();
    },
    score(post: BoardPost, search = false): number {
      if (!enabled() || !search && !solvedFix(post) || fromRoom(post)) return 0;
      return 0 - (misses.get(statKey(post.id, boardPostContentRevision(post))) ?? 0);
    },
  };
}

export type ForumOutcomes = ReturnType<typeof createForumOutcomes>;

export interface RecallForErrorResult {
  text: string;
  postIds: string[];
  errorSig: string;
  postErrorSigs: string[];
  transient?: boolean;
  queryText?: string;
}

interface ForumRecallBridge {
  isEnabled?(): boolean;
  takeForError(botId: string, threadId: string, errorText: string, session?: string): RecallForErrorResult | null;
  acceptMidTurn(botId: string, threadId: string, offer: RecallForErrorResult, session?: string): void;
  rejectMidTurn?(botId: string, threadId: string, offer: RecallForErrorResult): void;
  rememberUnresolvedError(botId: string, threadId: string, errorText: string, session?: string): void;
  clearUnresolvedError(botId: string, threadId: string): void;
  turnEnded?(botId: string, threadId: string): void;
}

export interface ShareableAutoFix {
  /** Approved safe error label (no paths, commands, URLs, or private text). */
  errorLabel: string;
  /** Explicitly supplied shareable remedy tied to the recovered operation. */
  remedy: string;
  /** Optional operation identifier when multiple distinct operations recovered. */
  operation?: string;
}

export interface ForumTurnWatcherDeps {
  board: VotelessBoard;
  trustedOrigin?(pcId: string): boolean;
  forumHistory?(threadId: string): string;
  night?: typeof createForumVotes;
  recall: ForumRecallBridge;
  outcomes: ForumOutcomes;
  projectOf(threadId: string): string;
  room(threadId: string): boolean;
  on?: () => boolean;
  /** False for events from a stopped, disowned, settled, or replaced turn. */
  isCurrentTurn?(threadId: string, turnId: string | undefined): boolean;
  /** Optional inline background attachment alongside a tool result (never a separate user message). */
  attachToolHint?(botId: string, threadId: string, text: string, onTaken: (ok: boolean) => void): Promise<boolean> | boolean;
  now?: () => number;
  autoPostCooldownMs?: number;
}

interface TurnErrorEntry {
  text: string;
  sig: string;
  tool: string;
  operationKey: string;
  recovered: boolean;
}

interface TurnErrorState {
  botId: string;
  checks?: VoteStep[];
  review?: ForumReading | null;
  attempts?: ForumAttempt[];
  lastFailure?: Check;
  query?: string;
  failed?: Check;
  reading?: TipRead;
  work?: string[];
  turnId?: string;
  pendingTools: Map<string, { name: string; summary?: string; operationKey: string }>;
  errors: TurnErrorEntry[];
  manualFixPosted: boolean;
}

function clipChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1).replace(/\s+\S*$/, "").trim();
  return `${cut || text.slice(0, max - 1)}…`;
}

function normalizeOperationKey(toolName: string, summary?: string, input?: string): string {
  const baseTool = toolName.trim().toLowerCase() || "tool";
  const rawCmd = (input || (summary && summary !== toolName ? summary : "")).trim();
  if (!rawCmd || (!SHELL_TOOL.test(baseTool) && !/^(?:pnpm|npm|yarn|bun|git|node|python|pytest|cargo|go|tsc|vitest|rg|grep|curl)\b/i.test(rawCmd))) {
    return baseTool;
  }
  const tokens = rawCmd
    .replace(/(["'])(?:\\.|[^"'\\])*\1/g, " ")
    .split(/\s+/)
    .filter((tok) => tok && !tok.startsWith("-") && !PATH_LIKE.test(tok) && !URL_LIKE.test(tok));
  if (!tokens.length) return baseTool;
  const head = tokens[0]!.toLowerCase();
  const sub = tokens[1] && /^[a-z][\w-]{1,24}$/i.test(tokens[1]) && !STATUS_WORD.test(tokens[1]) ? ` ${tokens[1].toLowerCase()}` : "";
  return `cmd:${head}${sub}`;
}

function isRoutineEmptySearch(toolName: string, summary?: string, detail?: ToolDetail): boolean {
  const cmd = (detail?.input || (summary && summary !== toolName ? summary : "")).trim();
  const isSearch = SEARCH_TOOL.test(toolName.trim()) || SEARCH_CMD.test(cmd);
  if (!isSearch) return false;
  const output = (detail?.output ?? []).join(" ").trim();
  const combined = `${summary ?? ""} ${output}`.trim();
  if (HARD_ERROR_IN_SEARCH.test(combined)) return false;
  return !output || EMPTY_SEARCH_OUTPUT.test(combined);
}

function extractToolErrorText(toolName: string, summary?: string, detail?: ToolDetail, errorCode?: string): string {
  const output = (detail?.output ?? []).map((line) => line.trim()).filter(Boolean).slice(0, 2).join(" ");
  const head = summary && summary !== toolName ? summary.trim() : detail?.input?.trim() || "";
  const parts: string[] = [];
  if (head && (!output || !output.toLowerCase().includes(head.toLowerCase()))) parts.push(head);
  if (output) parts.push(output);
  const cleanCode = errorCode?.trim() || "";
  if (cleanCode && !parts.some((p) => p.toLowerCase().includes(cleanCode.toLowerCase()))) parts.push(cleanCode);
  if (!parts.length && toolName && toolName !== "tool") parts.push(toolName);
  const raw = parts.join(": ").replace(/\s+/g, " ").trim();
  return clipChars(sanitizeLine(raw), MAX_ERROR_CHARS);
}

/** Validates an explicitly supplied error label before automatic publication. */
export function isApprovedErrorLabel(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed.length < 3 || trimmed.length > MAX_TITLE_CHARS || /[\r\n]/.test(trimmed)) return false;
  if (PATH_LIKE.test(trimmed) || URL_LIKE.test(trimmed) || /["'`]/.test(trimmed)) return false;
  if (isUserOnlyError(trimmed) || sanitizeLine(trimmed) !== trimmed) return false;
  const withoutKnownCodes = trimmed
    .replace(/\b(?:TS|CS)\d{4,5}\b/gi, "")
    .replace(/\bWinError\s+\d+\b/gi, "")
    .replace(/\b(?:HTTP|status)\s+[45]\d{2}\b/gi, "")
    .replace(/\bexit(?:ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?[1-9]\d*\b/gi, "");
  if (PIN_OR_LONG_NUM.test(withoutKnownCodes)) return false;
  return APPROVED_ERROR_TOKEN.test(trimmed) && Boolean(errorSig(trimmed));
}

function validateShareableRemedy(remedy: string): string {
  const trimmed = remedy.trim();
  if (!trimmed || trimmed.endsWith("?") || UNRESOLVED_REPLY.test(trimmed) || isUserOnlyError(trimmed)) return "";
  if (PATH_LIKE.test(trimmed) || /https?:\/\/[^\s/@]+@/i.test(trimmed)) return "";
  const clean = clipChars(sanitizeLine(trimmed), MAX_FIX_CHARS);
  if (clean.length < MIN_FIX_CHARS || clean.endsWith("?") || UNRESOLVED_REPLY.test(clean) || isUserOnlyError(clean)) return "";
  return clean;
}

function isAmbiguousOrUnfinishedReply(reply: string | undefined): boolean {
  if (!reply) return false;
  const trimmed = reply.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith("?") || UNRESOLVED_REPLY.test(trimmed)) return true;
  const paras = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return paras.length > 0 && paras.every((p) => p.endsWith("?") || UNRESOLVED_REPLY.test(p));
}

function remedyWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize("NFKC")
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length >= 3),
  );
}

function sameRemedy(left: string, right: string): boolean {
  const a = sanitizeLine(left).toLowerCase();
  const b = sanitizeLine(right).toLowerCase();
  if (a === b) return true;
  const wa = remedyWords(a);
  const wb = remedyWords(b);
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  const minSize = Math.min(wa.size, wb.size);
  return shared >= 4 && shared / minSize >= 0.7;
}

function hasNearIdenticalFix(board: VotelessBoard, sig: string, title: string, fix: string): boolean {
  const solvedPrivate = board.list().filter((post) => solvedFix(post) && !fromRoom(post));
  for (const post of solvedPrivate) {
    if (sig && post.error_sig === sig && sameRemedy(post.fix, fix)) return true;
  }
  const titleMatches = board
    .search({
      query: title,
      solvedOnly: true,
      withoutRoom: true,
      minShare: 0.7,
      minHits: 3,
      limit: 5,
    })
    .filter(solvedFix);
  return titleMatches.some((post) => sameRemedy(post.fix, fix));
}

interface Check {
  tool: string;
  run: string;
  ok: boolean;
  out: string;
  hidden?: boolean;
}

interface ForumAttempt {
  posts: BoardPost[];
  excerpt?: boolean;
  query: string;
  opened?: string;
  known: string;
  before?: Check;
  actions: Check[];
}

const refusal = /\b(?:access denied|permission (?:required|denied)|refused|not allowed|forbidden|blocked|rejected|read.only|approval required|waiting for approval|denied|not permitted|disabled)\b|거부|금지|권한 없음|차단|승인 (?:필요|대기|요청)/i;
const cleanup = /\b(?:clean.?up|delete|remove|junction|unlink)\b|정리|삭제/i;
const invalidResult = (out: string) => failedOutput.test(out.replace(/\b(?:no|0) (?:errors?|failed|failures?)\b|오류 없음/gi, "")) || refusal.test(out) || /\b(?:unsuccessful|not found|exit(?:ed)?(?: with)?(?: code)?[ :=]+-?[1-9]\d*|0 of [1-9]\d*|could not|did not (?:work|pass|succeed)|preview only|only a preview|would have|would delete|what if)\b|되지 않/i.test(out);
const filesIn = (text: string): string[] => text.toLowerCase().match(/[\w-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]{0,5}\b/g) ?? [];

function remedyAction(post: BoardPost, run: string, known: string, retried: boolean) {
  const fix = extractRemedyText(post.fix && !post.body.includes(post.fix) ? post.body + "\n" + post.fix : post.body);
  const literal = fix.indexOf(run);
  if (/^(?:echo|printf|cat|write-output|write-host|read|get-content)\b|\s(?:#|-whatif\b)/i.test(run)) return;
  const forbidden = (step: string) => fix.split(/(?<=[.!?。,])\s+/u).some((line) =>
    line.includes(step) && /\b(?:never|not|avoid|instead of|don't|failed)\b|금지|하지 마/i.test(line));
  const match = (step: string, seen: RegExp, exact = literal >= 0) => {
    if (seen.test(known)) return;
    if (forbidden(step.split("…")[0]!.trim())) return;
    return { post, step, exact };
  };
  const deletion = /\*{3} Delete File:/i;
  if (/^(?:apply_patch\s+)?\*{3} Delete File:/i.test(run) && deletion.test(fix)) return match("Delete File", /\*{3} Delete File:|apply_patch[^\n.]*\bdelet(?:e|ed|ing)\b/i);
  const direct = /\bRemove-Item\s+-LiteralPath\s+(?:'[^'\n]+'|"[^"\n]+"|[^\s;]+)\s+-ErrorAction\s+Stop\b/i;
  if (/^Remove-Item\b/i.test(run) && !compound.test(run) && direct.test(run) && direct.test(fix)) {
    if (/\b(?:empty director|empty folder)/i.test(fix) && filesIn(run).length) return;
    return match("Remove-Item -LiteralPath … -ErrorAction Stop", direct);
  }
  const directory = /\[(?:System\.)?IO\.Directory\]::Delete\([^,\n]+,\s*["']*\$false\)/i;
  if (run.startsWith("[") && directory.test(run) && directory.test(fix) && !forbidden("::Delete")) return match("Directory.Delete(…, $false)", directory);
  const edit = /^(?:patch|edit|write)\s+([^:]+):\s*(.+)$/i.exec(run);
  if (retried && edit) {
    const detail = edit[2]!;
    const words = detail.match(/[\w./-]+|[가-힣]+/g) ?? [];
    const hits = words.filter((w) => w.length > 2 && fix.includes(w) && !/^(?:use|the|set|and|for|from|file|change)$/.test(w));
    if (hits.length < 2 || !hits.some((w) => /[._/가-힣]/.test(w) || w.length > 4)) return;
    if (filesIn(fix).length && !filesIn(fix).some((file) => edit[1]!.toLowerCase().endsWith(file))) return;
    if (hits.every((word) => known.includes(word))) return;
    return { post, step: "patch " + hits.join(" "), exact: false };
  }
  if (compound.test(run) || !run.includes(" ") && !run.includes("(")) return;
  const call = /^([\w.]+)\(.*?(\w+\s*=\s*[\w.]+)\s*\)$/.exec(run);
  if (call && fix.includes(call[1] + "(") && fix.includes(call[2]!)) {
    if (!forbidden(call[1]!) && !known.replace(/\s*=\s*/g, "=").includes(call[2]!.replace(/\s/g, ""))) return { post, step: call[1] + "(…, " + call[2] + ")", exact: literal >= 0 };
    return;
  }
  const flags = run.match(/(?:^|\s)--?[a-zA-Z][\w-]*(?:=[\w.-]+)?/g)?.map((f) => f.trim()) ?? [];
  if (flags.some((flag) => target.test(flag))) return;
  const flag = flags.length === 1 && flags[0]!;
  if (literal >= 0 && !/[\w./-]/.test(fix[literal - 1] ?? "") && !/^[\w-]|\.\w/.test(fix.slice(literal + run.length))) {
    if (/^ (?:--?|\w+=)/.test(fix.slice(literal + run.length))) return;
    if (!retried && flags.length && flags.every((f) => {
      const argument = run.split(f + " ")[1]?.split(" ")[0];
      return mentions(known, argument && (valueOption.test(f) || f === "--out") ? f + " " + argument : f);
    })) return;
    const escaped = run.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
    return match(run, new RegExp(escaped, "i"), true);
  }
  if (flag && !retried && run.endsWith(" " + flag) && proofStep(post, flag, known)) {
    const prefix = fix.slice(0, fix.indexOf(flag)).trim().split(/\s+/).slice(-2);
    if (prefix.length === 2 && CLI_RUNNERS.has(prefix[0]!) && !run.startsWith(prefix.join(" ") + " ")) return;
    return { post, step: flag, exact: false };
  }
}

const cleanPath = (s: string) => s.trim().replace(/^["']|["']$/g, "").replace(/\\+/g, "/").replace(/^\.\//, "").replace(/\/$/, "").toLowerCase();
const literalPath = (run: string) => cleanPath(/^(?:Remove-Item|Test-Path)\s+(?:-(?:Literal)?Path\s+)?("[^"]+"|'[^']+'|[^\s;]+)/i.exec(run)?.[1] ?? "");

function sameGoal(query: string, before: Check | undefined, run: string) {
  const normalizedRun = cleanPath(run);
  const paths = (s: string): string[] => cleanPath(s).match(/(?:[a-z]:\/|\/)?(?:[\w.-]+\/)+[\w.-]+/g) ?? [];
  const expected = [...paths(query), ...paths(before?.run.replace(/\s--out\s+\S+/g, "") ?? "")];
  if (expected.some((path) => !paths(run).some((p) => p === path || p.endsWith("/" + path)))) return false;
  const names = filesIn(query);
  if (!names.length && before) names.push(...filesIn(before.run));
  if (names.some((name) => !filesIn(run).includes(name))) return false;
  const target = /\b(?:directory|folder|profile|project|account)\s+['"]?([\w.-]+)['"]?(?:\s+(?:in|with|for)\b|$)/i.exec(query)?.[1]
    ?? /\bempty\s+['"]?([\w.-]+)['"]?\s+(?:directory|folder)\b/i.exec(query)?.[1]
    ?? before?.run.match(/\b(?:export|import|remove|delete)\s+(\w[\w-]*)$/i)?.[1];
  if (target && !mentions(normalizedRun, target.toLowerCase())) return false;
  const verb = query.match(/\b(?:export|import)\b/i)?.[0];
  if (verb && /\b(?:export|import|delete|remove|rm)\b/i.test(run) && !mentions(normalizedRun, verb.toLowerCase())) return false;
  return Boolean(before || names.length || cleanup.test(query) || query.toLowerCase().split(/\W+/).some((term) => term.length > 3 && normalizedRun.includes(term)));
}

function confirmedRemoval(change: Check, later: Check[]) {
  const edit = change.tool === "edit";
  const patch = /^(?:apply_patch\s+)?\*{3} Delete File:\s*([^,\n]+)/i.exec(change.run);
  const dir = /^\[(?:System\.)?IO\.Directory\]::Delete\(([^,\n]+),/i.exec(change.run);
  const file = cleanPath(patch?.[1] ?? dir?.[1] ?? literalPath(change.run));
  const parent = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
  const checks = later.filter((a) => a.ok && !a.hidden && /^Test-Path\b/i.test(a.run));
  const parentGone = parent && later.find((a) => {
    if (!a.ok || a.hidden || invalidResult(a.out) || /\s-(?:Recurse|WhatIf)\b/i.test(a.run)) return false;
    if (/^Remove-Item\s+-LiteralPath\b/i.test(a.run)) return literalPath(a.run) === parent;
    const conditional = /^if\b.*\{\s*(Remove-Item\s+-LiteralPath\b[^}]+)\}/i.exec(a.run);
    return conditional && literalPath(conditional[1]!) === parent && checks.some((c) => later.indexOf(c) > later.indexOf(a)
      && literalPath(c.run) === parent && /^false\b/i.test(c.out.trim()));
  });
  if (checks.some((a) => /^true\b/i.test(a.out.trim()) && (literalPath(a.run) === file
    || parentGone && later.indexOf(a) > later.indexOf(parentGone) && literalPath(a.run) === parent))) return false;
  if (later.some((a) => /^(?:write|edit)$/.test(a.tool) && cleanPath(a.run) === file
    || /^(?:New-Item|Copy-Item|Move-Item)\b/i.test(a.run) && cleanPath(a.run).includes(file))) return false;
  // A clipped diff of removed lines is only conclusive if the empty parent was removed too.
  if (edit) return !!parentGone;
  return !!change.out.trim() || checks.some((a) => /^false\b/i.test(a.out.trim())
    && (literalPath(a.run) === file || parentGone && later.indexOf(a) > later.indexOf(parentGone) && literalPath(a.run) === parent));
}

function usedRemedy(attempt: ForumAttempt) {
  const { query, before, actions, known, opened } = attempt;
  const posts = attempt.excerpt ? attempt.posts.map((p) => boardExcerpt(p)) : attempt.posts;
  if (!query || !actions.length) return;
  const retry = before && actions.find((check) => before.tool === check.tool && commandText(check.run) === commandText(before.run));
  const retried = Boolean(retry);
  if (before && !retry && !refusal.test(before.out + " " + query)) return;
  const housekeeping = !retried && cleanup.test(query);
  const work = actions.filter((a) => a !== retry && (housekeeping
    ? /\*{3} Delete File:|\bRemove-Item\b|IO\.Directory\]::Delete\(|^(?:rm|unlink|rmdir|git worktree remove)\s/i.test(a.run)
    : /[;&|\r\n]/.test(a.run) || !/^(?:ls|dir|pwd|test-path|get-(?:item|childitem|filehash|content)|git (?:status|diff|log|show)|npm cache ls|node --check)\b/i.test(a.run)));
  if (!work.length || retry && (work.length !== 1 || actions.indexOf(work[0]!) > actions.indexOf(retry))) return;
  const change = work[0]!;
  if (!change.ok || change.hidden || invalidResult(change.out) || retry && (retry.hidden || !retry.ok || invalidResult(retry.out))) return;
  if (actions.some((a) => (!a.ok || refusal.test(a.out)) && (a.run === change.run || a.run === before?.run || work.includes(a)
    || before && cleanPath(a.run).replaceAll(" ./", " ") === cleanPath(before.run).replaceAll(" ./", " ")))) return;
  if (work.length > 1 && !housekeeping) return;
  if (!retry && !sameGoal(query, before, change.run)) return;
  if (!retried && !change.out.trim() && !housekeeping) return;
  if (housekeeping) {
    if (actions.some((a) => /^(?:git (?:restore|checkout)|(?:npm|pnpm|pip|yarn) (?:add|install)|(?:set|add|clear)-content|mv|cp)\b/i.test(a.run))) return;
    if (work.length > 1 && work.some((a) => /^(?:rm|unlink|rmdir)\s/i.test(a.run))) return;
    if (!change.run.startsWith("*** Delete File:") && work.some((a) => a.run.startsWith("*** Delete File:"))) return;
    if (!confirmedRemoval(change, actions.slice(actions.indexOf(change) + 1))) return;
  }
  const followed = (post: BoardPost) => query.match(/-[a-zA-Z][\w-]+/g)?.some((option) =>
    post.body.includes(option) && work.some((a) => a.ok && a.run.includes(option))) ?? false;
  const matches = posts.flatMap((post) => {
    const found = remedyAction(post, change.run, known, retried);
    return found ? [found] : [];
  });
  matches.sort((a, b) => Number(b.post.id === opened) - Number(a.post.id === opened) || Number(b.exact) - Number(a.exact)
    || Number(followed(b.post)) - Number(followed(a.post))
    || a.post.created_at - b.post.created_at || a.post.id.localeCompare(b.post.id));
  const best = matches[0];
  if (!best || retry && matches.length > 1 && !opened) return;
  if (!opened && matches.some(({ post }) => post.id !== best.post.id && post.body === best.post.body && post.fix === best.post.fix)) return;
  const { post, step } = best;
  const original = before?.run.split(" ")[0] ?? "";
  const label = CLI_RUNNERS.has(original) ? original : "check";
  const proof = retry ? { failed: label, step, passed: label } : { first: true as const, failed: "", step, passed: "ok" };
  return { post: attempt.posts[posts.indexOf(post)]!, proof, problem: errorSig(retry && before ? before.run + "\n" + before.out : query) };
}

interface TipRead {
  failed: Check;
  posts: BoardPost[];
  known: string;
  change?: Check;
}

const commandText = (text: string) => text.trim().replace(/\s+/g, " ");
const normalized = (text: string) => commandText(text.normalize("NFKC").toLowerCase().replace(/["'\x60\\]/g, "").replaceAll("=", " "));
const compound = /[;&|\r\n]|\s(?:--(?:help|version|dry-run|list|collect-only|skip-tests|no-test)|-[h?])\b|^(?:restart|reboot|retry|sleep|echo|cat|grep|rg|print|read|show|list|ls|Get-Content|Write-Host|git status)\b/i;
const target = /^--?(?:file|path|input|target|project|test|filter|exclude|include(?=$|=|-(?:tests?|files?|paths?|only|pattern)\b)|ignore|skip|deselect|cwd|directory|dir|only|grep|k|C)(?:[-=]|$)/i;
const valueOption = /^--(?:mode|encoding|palette|color|format|workers|max-workers|timeout|locale)$/;
const failedOutput = /\b(?:failed|failures?|fatal|errors?|no tests|skipped|dry run|usage)\b|실패|오류|통과하지 못/i;
const transient = /\b(?:ebusy|flaky|try again|try later|retry|still starting|in progress|timed out)\b|잠시 후|재시도/i;

function singleChange(before: string, after: string) {
  const left = before.split(" ");
  const right = after.split(" ");
  let i = 0;
  while (i < left.length && left[i] === right[i]) i++;
  if (!i || i === right.length) return "";
  while (left.length > i && right.length > i && left.at(-1) === right.at(-1)) {
    left.pop();
    right.pop();
  }
  const removed = left.slice(i);
  const added = right.slice(i);
  if (!added.length || removed.length > 1) return "";
  if (removed.length) {
    if (!added[0]!.startsWith("-") && valueOption.test(left[i - 1]!)) added.unshift(left[i - 1]!);
    else if (!added[0]!.includes("=") || added[0]!.split("=")[0] !== removed[0]!.split("=")[0]) return "";
    if (/^--config(?:=|$)/.test(added[0]!)) return "";
  }
  if (added.length > 2 || target.test(added[0]!) || !/^(?:-|[\w.-]+=)/.test(added[0]!)) return "";
  if (added.length > 1 && (added[1]!.startsWith("-") || added[0]!.includes("="))) return "";
  return added.join(" ");
}

function separateChange(run: string) {
  const assignment = /^(?:set|export|\$env:)\s*([\w.-]+=\S+)$/i.exec(run);
  if (assignment) return assignment[1]!;
  const file = /^(?:edit|write|update|patch|touch)\s+([\w./-]+\.\w+)$/i.exec(run);
  if (file) return file[1]!;
  const [runner = "", action = ""] = run.toLowerCase().split(" ");
  if (!CLI_RUNNERS.has(runner) || /\S+=\S+ .*?\S+=/.test(run)) return "";
  if (PKG_MANAGERS.has(runner)) return /^(?:add|i|install|ci|rebuild|run|generate[-:\w]*)$/.test(action) || /^\w+ cache clean\b/.test(run) ? run : "";
  if (runner === "git") return /^git (?:config (?:--(?:local|global) )?[\w.-]+\.[\w.-]+ \S+|(?:restore|apply|checkout|add|update-index|submodule update) .+)$/.test(run) ? run : "";
  if (/^(?:node|python3?|deno)$/.test(runner)) return /^[\w./-]+\.(?:[cm]?js|ts|py)$/.test(action) ? run : "";
  if (/^(?:pip3?|uv|poetry|cargo|dotnet|go)$/.test(runner)) return /^(?:install|add|restore|generate|sync|build)$/.test(action) ? run : "";
  return /^(?:set-content|mkdir|cp|mv|rm|ln|chmod|chown|unzip)$/.test(runner) ? run : "";
}

function mentions(text: string, step: string) {
  const literal = normalized(step).replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return new RegExp("(?:^|[^\\w-])" + literal + "(?![\\w-]|\\.\\w)").test(normalized(text));
}

function proofStep(post: BoardPost, step: string, known: string) {
  const fix = extractRemedyText(post.fix || post.body);
  const index = fix.indexOf(step);
  if (index < 0 || mentions(known, step)) return;
  const rest = fix.slice(index + step.length);
  if (/[\w-]/.test(fix[index - 1] ?? "") || /^(?:[\w=-]|\.\w)/.test(rest)) return;
  if (valueOption.test(step)) return;
  if (/^--?[\w-]+$/.test(step) && /^ (?!(?:to|for|before|when|if|on|and|with|in|while|only|instead|during|showed|worked|fixed|resolved|passed|succeeded)(?![\w-]))[\w./]/i.test(rest)) return;
  const negative = /\b(?:not|never|avoid|without|instead of|don['’]t|remove|disable|fails?|failed|mustn['’]t)\b|금지|말고|하지 마|쓰지 마|안 됩|안 돼|실패/i;
  const clauses = [post.title, post.body, post.fix].flatMap((part) => part.split(/(?<=[.!?。,])\s+|\s+(?:only )?(?:if|when)\s+|(?:실패하면|실패할 때)\s*/iu));
  if (clauses.some((clause) => clause.includes(step) && negative.test(clause))) return;
  const evidence = extractRemedyEvidence({ title: "", fix }, extractCommands(known), extractRawWords(known));
  if (![...extractWorkEvidence(step)].some((token) => evidence.has(token))) return;
  return step;
}

function verifiedStep(read: TipRead, next: Check) {
  const before = commandText(read.failed.run);
  const after = commandText(next.run);
  if (next.tool !== read.failed.tool || !before || !after || compound.test(read.failed.run) || compound.test(next.run)) return;
  const step = read.change ? separateChange(commandText(read.change.run)) : singleChange(before, after);
  if (!step || read.change && (!read.change.ok || compound.test(read.change.run) || before !== after)) return;
  const known = [read.known, before, read.failed.out].join("\n");
  const matches = read.posts.filter((post) => mentions([post.title, post.body, post.fix].join("\n"), step));
  if (matches.length !== 1) return;
  const post = matches[0]!;
  const evidence = proofStep(post, step, known);
  if (!evidence) return;
  const [name = "", sub = ""] = before.split(" ");
  const runner = CLI_RUNNERS.has(name.toLowerCase()) || /^(?:Get-Item|Test-Path|Get-ChildItem|Select-String)$/i.test(name) ? name : "check";
  const operation = /^(?:build|run|test|lint|export|import|install|typecheck|check|verify|validate|ls-files|ls-tree|hash-object)$/.test(sub) ? runner + " " + sub : runner;
  const problem = errorSig(before + "\n" + read.failed.out);
  return { post, problem, proof: { failed: operation, step: evidence, passed: operation } };
}

export function createForumTurnWatcher(deps: ForumTurnWatcherDeps) {
  const now = deps.now ?? Date.now;
  const cooldownMs = deps.autoPostCooldownMs ?? AUTO_POST_COOLDOWN_MS;
  const enabled = () => (deps.on?.() ?? true) && (deps.recall.isEnabled?.() ?? true);
  const votes = deps.night?.(deps, enabled);
  let cleared = 0;
  const turns = new Map<string, TurnErrorState>();
  const staleItems = new Map<string, Set<string>>();
  const lastAutoPosted = new Map<string, number>();

  const retirePendingTools = (threadId: string, state: TurnErrorState | undefined) => {
    if (!state?.pendingTools.size) return;
    let dropped = staleItems.get(threadId);
    if (!dropped) {
      dropped = new Set();
      staleItems.set(threadId, dropped);
    }
    for (const id of state.pendingTools.keys()) dropped.add(id);
    while (dropped.size > MAX_PENDING_TOOLS) {
      const oldest = dropped.values().next().value;
      if (oldest === undefined) break;
      dropped.delete(oldest);
    }
  };

  const isStaleEvent = (threadId: string, turnId?: string): boolean => {
    if (deps.isCurrentTurn && !deps.isCurrentTurn(threadId, turnId)) return true;
    const state = turns.get(threadId);
    if (turnId && state?.turnId && state.turnId !== turnId) return true;
    return false;
  };

  const stateOf = (botId: string, threadId: string, turnId?: string): TurnErrorState => {
    let state = turns.get(threadId);
    if (!state) {
      state = {
        botId,
        turnId,
        pendingTools: new Map(),
        errors: [],
        manualFixPosted: false,
      };
      turns.set(threadId, state);
    }
    return state;
  };

  const deliverMidTurnRecall = async (
    botId: string,
    threadId: string,
    errorText: string,
    session = "",
    activeState?: TurnErrorState,
    turnId?: string,
  ): Promise<void> => {
    if (!enabled() || isStaleEvent(threadId, turnId)) return;
    if (activeState && turns.get(threadId) !== activeState) return;
    // Never send a separate user message; attach inline alongside a tool result only if supported, else carry to the next relevant retry.
    if (!deps.attachToolHint) {
      deps.recall.rememberUnresolvedError(botId, threadId, errorText, session);
      return;
    }
    const offer = deps.recall.takeForError(botId, threadId, errorText, session);
    if (!offer) {
      deps.recall.rememberUnresolvedError(botId, threadId, errorText, session);
      return;
    }
    let settled = false;
    const onTaken = (ok: boolean) => {
      if (settled) return;
      settled = true;
      const stillLive = enabled() && !isStaleEvent(threadId, turnId) && (!activeState || turns.get(threadId) === activeState);
      if (!stillLive) {
        deps.recall.rejectMidTurn?.(botId, threadId, offer);
        return;
      }
      if (ok) deps.recall.acceptMidTurn(botId, threadId, offer, session);
      else {
        deps.recall.rejectMidTurn?.(botId, threadId, offer);
        deps.recall.rememberUnresolvedError(botId, threadId, errorText, session);
      }
    };
    try {
      const written = await deps.attachToolHint(botId, threadId, offer.text, onTaken);
      if (!written) onTaken(false);
    } catch {
      onTaken(false);
    }
  };

  return {
    night: (botId: string, date: string) => votes?.night(botId, date),
    reviewed: (botId: string, through: string) => votes?.reviewed(botId, through),
    forgetThread: (threadId: string) => votes?.clear(threadId),
    clearPending(): void {
      cleared++;
      votes?.clear();
      turns.clear();
      staleItems.clear();
    },
    turnStopped(threadId: string, turnId?: string): void {
      const state = turns.get(threadId);
      if (!state) return;
      if (turnId && state.turnId && state.turnId !== turnId) return;
      retirePendingTools(threadId, state);
      turns.delete(threadId);
      deps.recall.turnEnded?.(state.botId, threadId);
      deps.outcomes.turnEnded(threadId, false);
    },
    turnStarted(botId: string, threadId: string, turnId?: string): void {
      const previous = turns.get(threadId);
      if (previous) retirePendingTools(threadId, previous);
      if (!enabled() || deps.room(threadId) || (deps.isCurrentTurn && !deps.isCurrentTurn(threadId, turnId))) {
        turns.delete(threadId);
        return;
      }
      turns.set(threadId, {
        botId,
        turnId,
        pendingTools: new Map(),
        errors: [],
        manualFixPosted: false,
      });
    },
    forumShown(botId: string, threadId: string, posts: BoardPost[], query = "", numbers?: number[]) {
      const state = turns.get(threadId);
      if (!state || !deps.forumHistory || !enabled() || deps.room(threadId) || state.botId !== botId || isStaleEvent(threadId, state.turnId)) return;
      if ([...state.pendingTools.values()].some(({ name }) => !META_TOOL.test(name))) return;
      const opening = /^#\d+$/.test(query);
      if (!opening) state.query = query;
      (state.work ??= []).push(query);
      if (!posts.length) return;
      const known = [deps.forumHistory(threadId), ...state.work].join("\n");
      const excerpt = !!deps.night && !numbers;
      if (deps.night && state.review !== null) {
        const review = state.review ??= { tips: [], query: state.query ?? "", before: state.checks ?? [], after: [] };
        if (review.tips.length && !opening) review.query += "\n" + query;
        for (const [i, post] of posts.entries()) {
          if (review.tips.some((p) => p.post.id === post.id)) continue;
          review.tips.push({ post: { ...post }, no: numbers ? numbers[i]! : review.tips.length + 1, at: review.after.length, known, excerpt });
        }
      }
      const previous = state.attempts?.at(-1);
      if (opening && previous && !previous.actions.length) {
        previous.posts.push(...posts.filter((p) => !previous.posts.some((old) => old.id === p.id)));
        previous.opened = posts[0]?.id;
      } else {
        const attempts = state.attempts ??= [];
        if (previous && !previous.actions.length) attempts.pop();
        attempts.push({ query: state.query ?? "", posts: posts.slice(), excerpt, known, before: state.lastFailure, actions: [] });
      }
      if (!state.failed) return;
      const prior = state.reading;
      if (prior?.change) {
        state.reading = undefined;
        state.failed = undefined;
        return;
      }
      const shown = prior?.posts.slice() ?? [];
      for (const post of posts) {
        if (!shown.some((same) => same.id === post.id && boardPostContentRevision(same) === boardPostContentRevision(post))) shown.push(post);
      }
      state.reading = { posts: shown, failed: state.failed, known };
    },
    toolStarted(threadId: string, itemId: string, title?: string, summary?: string, turnId?: string): void {
      if (!enabled() || deps.room(threadId) || isStaleEvent(threadId, turnId)) return;
      const state = turns.get(threadId);
      if (!state) return;
      staleItems.get(threadId)?.delete(itemId);
      if (state.pendingTools.size >= MAX_PENDING_TOOLS) {
        const oldest = state.pendingTools.keys().next().value;
        if (oldest !== undefined) state.pendingTools.delete(oldest);
      }
      const name = title ?? "tool";
      if (deps.forumHistory && !META_TOOL.test(name) && [...state.pendingTools.values()].some((tool) => !META_TOOL.test(tool.name))) {
        if (deps.night) state.review = null;
        state.reading = undefined;
        state.attempts = undefined;
        state.failed = undefined;
      }
      state.pendingTools.set(itemId, { name, summary, operationKey: normalizeOperationKey(name, summary) });
    },
    async toolCompleted(
      botId: string,
      threadId: string,
      itemId: string,
      ok: boolean,
      summary?: string,
      detail?: ToolDetail,
      _writes?: readonly string[],
      session = "",
      meta?: { turnId?: string; errorCode?: string },
    ): Promise<void> {
      const turnId = meta?.turnId;
      if (!enabled()) {
        turns.delete(threadId);
        return;
      }
      if (deps.room(threadId) || isStaleEvent(threadId, turnId)) return;
      if (staleItems.get(threadId)?.delete(itemId)) return;
      const state = stateOf(botId, threadId, turnId);
      const pending = state.pendingTools.get(itemId);
      state.pendingTools.delete(itemId);
      const toolName = pending?.name ?? "tool";
      const opKey = normalizeOperationKey(toolName, pending?.summary ?? summary, detail?.input);
      if (deps.forumHistory && !META_TOOL.test(toolName)) {
        const reading = state.reading;
        state.reading = undefined;
        state.failed = undefined;
        const input = detail?.input || pending?.summary || summary || "";
        const run = input && toolName.startsWith(input) ? toolName : input;
        const out = detail?.output?.join("\n") ?? meta?.errorCode ?? "";
        (state.work ??= []).push(run, out);
        const tool = toolName === run ? "shell" : toolName.toLowerCase();
        const check = { run, out, ok, tool };
        if (deps.night && state.review !== null) {
          const hidden = !pending || state.botId !== botId || !!detail?.outputHidden;
          const step = { run: input, ok, out, hidden };
          if (state.review) state.review.after.push({ ...step, hidden: hidden || (_writes?.length ?? 0) > 1 });
          else (state.checks ??= []).push(step);
        }
        state.lastFailure = ok ? undefined : check;
        const execution = SHELL_TOOL.test(tool) || /^(?:exec_command|execute_command|terminal_exec|apply_patch|edit|write)$/.test(tool);
        if (state.attempts && pending && state.botId === botId && execution) {
          const diff = detail?.diff;
          const deletion = tool === "edit" && diff?.length && diff.every((line) => line.startsWith("-"));
          const command = run.replace(/^"[^"]*\\(?:powershell|pwsh)\.exe"\s+.*?-Command\s+(['"])([\s\S]*)\1$/i, "$2");
          const action = { ...check, hidden: !!detail?.outputHidden, run: deletion ? "*** Delete File: " + run : command };
          const current = state.attempts.at(-1);
          const files = filesIn(action.run);
          for (const attempt of state.attempts) {
            if (current && current !== attempt && filesIn(current.query).some((name) => files.includes(name))) {
              const previous = filesIn(attempt.query);
              if (previous.length && previous.every((name) => !files.includes(name))) continue;
            }
            attempt.actions.push(action);
          }
        }
        const contradicted = ok && failedOutput.test(out.replace(/\b(?:no|0) (?:errors?|failed|failures?)\b/gi, ""));
        if (pending && state.botId === botId && execution && run && !contradicted && !detail?.outputHidden && (_writes?.length ?? 0) <= 1) {
          if (reading) {
            const result = verifiedStep(reading, check);
            if (result) {
              state.attempts = undefined;
              const { post, problem, proof } = result;
              if ((!ok || !deps.night) && post.author_bot_id !== BOARD_USER && post.author_bot_id !== botId && deps.board.isTrustedForRecall(post, deps.trustedOrigin)) {
                await deps.outcomes.recordUse(botId, post, problem, proof, ok);
              }
            } else if (ok && !reading.change && !compound.test(run) && run !== reading.failed.run) {
              reading.change = check;
              state.reading = reading;
            }
          }
          if (!ok && out && !transient.test(out) && !isTransientErrorText(out) && !isUserOnlyError(out)) state.failed = check;
        }
      }
      if (ok) {
        if (toolName.includes("board_post")) state.manualFixPosted = true;
        if (!META_TOOL.test(toolName) && !INSPECT_TOOL.test(toolName.trim())) {
          const startSummary = pending?.summary && pending.summary !== toolName ? pending.summary : "";
          const endSummary = summary && summary !== toolName ? summary : "";
          const workText = [startSummary, endSummary, detail?.input]
            .filter(Boolean)
            .join(" ");
          if (workText) deps.outcomes.observeToolWork(botId, threadId, workText);
        }
        if (state.errors.length > 0 && !META_TOOL.test(toolName)) {
          for (const entry of state.errors) {
            if (!entry.recovered && entry.operationKey === opKey) entry.recovered = true;
          }
          // Clear carried unresolved error once all failed operations in this turn pass on retry.
          if (state.errors.every((entry) => entry.recovered)) {
            deps.recall.clearUnresolvedError(botId, threadId);
          }
        }
        return;
      }
      if (isRoutineEmptySearch(toolName, summary ?? pending?.summary, detail)) return;
      const errorText = extractToolErrorText(toolName, summary ?? pending?.summary, detail, meta?.errorCode);
      if (!errorText || isUserOnlyError(errorText)) return;
      const sig = errorSig(errorText);
      if (!sig || (!isRealErrorText(errorText) && !meta?.errorCode && errorText.length < 12)) return;

      const failingWork = [
        pending?.summary && pending.summary !== toolName ? pending.summary : "",
        summary && summary !== toolName ? summary : "",
        detail?.input,
      ]
        .filter(Boolean)
        .join(" ");
      deps.outcomes.observeError(botId, threadId, sig, undefined, failingWork);

      const existing = state.errors.find((entry) => entry.operationKey === opKey && entry.sig === sig);
      if (existing) {
        existing.recovered = false;
      } else {
        state.errors.push({ text: errorText, sig, tool: toolName, operationKey: opKey, recovered: false });
      }

      await deliverMidTurnRecall(botId, threadId, errorText, session, state, turnId);
    },
    async retrySeen(botId: string, threadId: string, reason: string, session = "", turnId?: string): Promise<void> {
      if (!enabled() || deps.room(threadId) || isStaleEvent(threadId, turnId)) return;
      const errorText = clipChars(sanitizeLine(reason), MAX_ERROR_CHARS);
      if (!errorText || isUserOnlyError(errorText) || !isRealErrorText(errorText)) return;
      const sig = errorSig(errorText);
      if (!sig) return;
      deps.outcomes.observeError(botId, threadId, sig, undefined, errorText);
      await deliverMidTurnRecall(botId, threadId, errorText, session, turns.get(threadId), turnId);
    },
    manualFixPosted(threadId: string): void {
      const state = turns.get(threadId);
      if (state) state.manualFixPosted = true;
    },
    /** Detach turn state synchronously so the bot can be released immediately, returning a thunk for any post/outcome writes. */
    detachTurnCompleted(
      botId: string,
      threadId: string,
      ok: boolean,
      reply?: string,
      shareableFix?: ShareableAutoFix,
      turnId?: string,
    ): () => BoardPost | null {
      const state = turns.get(threadId);
      if (turnId && state?.turnId && state.turnId !== turnId) return () => null;
      if (deps.night && state && state.pendingTools.size) state.review = null;
      const generation = cleared;
      retirePendingTools(threadId, state);
      turns.delete(threadId);
      deps.recall.turnEnded?.(botId, threadId);
      if (!enabled()) {
        deps.recall.clearUnresolvedError(botId, threadId);
        return () => null;
      }
      // Only clear unresolved error on verified recovery; an ok reply saying "could not finish" keeps it for a relevant retry.
      if (ok && state && state.errors.length > 0 && state.errors.every((entry) => entry.recovered)) {
        deps.recall.clearUnresolvedError(botId, threadId);
      }
      return () => {
        deps.outcomes.turnEnded(threadId, ok);
        if (ok && generation === cleared && state?.review && state.botId === botId) votes?.collect(botId, threadId, state.review, reply);
        if (ok && generation === cleared && state?.attempts && state.review !== null && state.botId === botId && !deps.room(threadId)) {
          for (const attempt of state.attempts) {
            if (deps.night && (attempt.before || attempt.actions.some(action => !action.ok)
              || reply && !reportsSuccess(reply) && invalidResult(reply))) continue;
            const used = usedRemedy(attempt);
            if (used && used.post.author_bot_id !== BOARD_USER && used.post.author_bot_id !== botId && deps.board.isTrustedForRecall(used.post, deps.trustedOrigin)) {
              void deps.outcomes.recordUse(botId, used.post, used.problem, used.proof, true);
            }
          }
        }
        if (!ok || !state || deps.room(threadId) || state.manualFixPosted) return null;
        // Never copy private replies or raw tool text: require a deliberately supplied shareable fix and approved label.
        if (!shareableFix || !isApprovedErrorLabel(shareableFix.errorLabel)) return null;
        if (isAmbiguousOrUnfinishedReply(reply)) return null;
        const fix = validateShareableRemedy(shareableFix.remedy);
        if (!fix) return null;
        // Require the failed operation itself to have passed on retry, with no unrecovered errors left in the turn.
        if (!state.errors.length || state.errors.some((entry) => !entry.recovered)) return null;
        const targetOp = shareableFix.operation ? normalizeOperationKey("bash", shareableFix.operation, shareableFix.operation) : undefined;
        const candidates = targetOp ? state.errors.filter((entry) => entry.operationKey === targetOp) : state.errors;
        if (candidates.length !== 1) return null;

        const title = clipChars(sanitizeLine(shareableFix.errorLabel), MAX_TITLE_CHARS);
        const labelSig = errorSig(title);
        if (!labelSig) return null;
        if (hasNearIdenticalFix(deps.board, labelSig, title, fix)) return null;

        const rateKey = `${botId}\n${labelSig}`;
        const ts = now();
        const prev = lastAutoPosted.get(rateKey);
        if (prev !== undefined && ts - prev < cooldownMs) return null;
        lastAutoPosted.set(rateKey, ts);

        return writeBoardPost(deps.board, {
          authorBotId: botId,
          threadId,
          kind: "fix",
          title,
          body: `Error: ${title}\nFix: ${fix}`,
          fix,
          projectId: deps.projectOf(threadId),
          errorSig: labelSig,
          prefix: "auto:",
        });
      };
    },
    turnCompleted(
      botId: string,
      threadId: string,
      ok: boolean,
      reply?: string,
      shareableFix?: ShareableAutoFix,
      turnId?: string,
    ): BoardPost | null {
      return this.detachTurnCompleted(botId, threadId, ok, reply, shareableFix, turnId)();
    },
  };
}
