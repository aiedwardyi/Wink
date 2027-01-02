import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { previewPane } from "./guest-project.mjs";
import { maskMailboxGrants, postPaneNote, terminalPaneEnv } from "./terminal-mailbox.mjs";
import { spawnTerminalPty } from "./terminal-pty.mjs";
import { hostRefusal, remoteSlot, startingPanes } from "./terminal-remote.mjs";
import { answers, BRACKETED_PASTE_MODE, claudeState, lineReceipt, sameWords, standing, typeLine } from "./terminal-line.mjs";
import { createTerminalScreen } from "./terminal-screen.mjs";
import { managedWorkerCommand, unroutedWorkerCommand } from "./terminal-worker.mjs";
import { createWorkerSession, captureWorkerSession, engineStatusLine } from "./worker-session.mjs";
import { CARD_NEXT, CODEX_REFERENCE, hasAccountSelectorAssignment, readWorkerCommand, workerEngine } from "./worker-selector.mjs";
import { activityUnchanged, firstToolCall, turnOpen, workerActivity, workerModelEvent } from "./worker-activity.mjs";
import { workerHookLaunch } from "./worker-hook-peer.mjs";
import { blockedQuestion } from "./pane-runs.mjs";
import { workerResumeStatus } from "./worker-resume.mjs";
import { createWorkerMoves, takeOver } from "./worker-move.mjs";
import { watchCodexPromo } from "./codex-promo.mjs";
import { nudgeApiBlip } from "./pane-blip.mjs";
import { mapBase } from "./map-base.mjs";
import { paneTagged } from "./pane-reap.mjs";
import { createMapEvents } from "./map-events.mjs";
import { withClaudePaneEnv } from "../shared/claude-launch-env.mjs";
import { withKnownWindowsDirs } from "../shared/windows-path.mjs";

const require = createRequire(import.meta.url);
const OUTPUT_LIMIT = 256 * 1024;
// History is kept in full blocks; one string per progress line costs more than the text itself.
const OUTPUT_BLOCK = 2 * 1024;
const OUTPUT_TAIL_PIECES = 32;
// Own copies: a slice would keep the whole write alive until its last piece ages out.
const own = (text) => Buffer.from(text, "utf16le").toString("utf16le");
export function createOutputHistory() {
  let blocks = [];
  let first = 0;
  let length = 0;
  let tail = [];
  let tailLength = 0;
  let written = 0;
  let sizes = [];
  const seal = () => {
    blocks.push(tail.length === 1 ? tail[0] : tail.join(""));
    tail = [];
    tailLength = 0;
  };
  return {
    append(data) {
      if (!data.length) return false;
      const truncated = length + data.length > OUTPUT_LIMIT;
      const chunk = data.length > OUTPUT_LIMIT ? data.slice(-OUTPUT_LIMIT) : data;
      length += chunk.length;
      written += chunk.length;
      while (sizes[1]?.at <= written - OUTPUT_LIMIT) sizes.shift();
      let rest = chunk;
      while (tailLength + rest.length >= OUTPUT_BLOCK) {
        const take = OUTPUT_BLOCK - tailLength;
        tail.push(take === rest.length && rest === data ? rest : own(rest.slice(0, take)));
        seal();
        rest = rest.slice(take);
      }
      if (rest.length) {
        tail.push(rest === data ? rest : own(rest));
        tailLength += rest.length;
        if (tail.length >= OUTPUT_TAIL_PIECES) tail = [tail.join("")];
      }
      while (first < blocks.length && length - blocks[first].length >= OUTPUT_LIMIT) {
        length -= blocks[first].length;
        blocks[first++] = undefined;
      }
      if (first && first * 2 >= blocks.length) {
        blocks = blocks.slice(first);
        first = 0;
      }
      return truncated;
    },
    // Reads are rare (open, watch, bot send); keeping the joined copy would hold history twice.
    read() {
      const parts = blocks.slice(first).concat(tail);
      if (length > OUTPUT_LIMIT) parts[0] = parts[0].slice(length - OUTPUT_LIMIT);
      return parts.join("");
    },
    stored: () => length,
    resize(cols, rows) {
      sizes = sizes.filter(({ at }) => at < written);
      if (sizes.at(-1)?.cols !== cols || sizes.at(-1).rows !== rows) sizes.push({ at: written, cols, rows });
    },
    sizes: (lead) => sizes.length > 1 ? { sizes: sizes.map((size, n) => ({ ...size, at: n && size.at - written + Math.min(length, OUTPUT_LIMIT) + lead })) } : {},
  };
}

// A live viewer this far behind is dropped and reattaches from the ring; the PTY never waits on it.
const VIEWER_BACKLOG_LIMIT = 1024 ** 2;
const READY_TIMEOUT_MS = 5_000;
const WINDOWS_READY_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 500;
const QUIT_PANE_MS = 1_000;
// The bot's time to check a finished helper or ask it more before its terminal closes.
const FINISHED_CLOSE_MS = 30 * 60_000;
// A phone shows a terminal by reading it again every second, up to six on a slow line.
const VIEWED_MS = 15_000;
// An AI starts its own companions right away; anything later is work the helper left running.
const COMPANIONS_MS = 10_000;
// In the narrowest panel a list of three running agents needs this many rows; on fewer it can stand above the edge.
const FINISHED_ROWS = 24;
const TERMINAL_ACTIVITY_COALESCE_MS = 750;
const TERMINAL_ACTIVITY_ACK_COOLDOWN_MS = 3_000;
const TERMINAL_STALL_MS = 120_000;
const TERMINAL_TURN_END_MS = 90_000;
// A final report can leave the spinner up while the worker signs off.
const REPORT_WRAP_MS = 60_000;
// A worker idle on its own background jobs keeps its turn-end note this long at most.
const JOBS_HOLD_MS = 30 * 60_000;
// Claude ends a background shell by 2 h and wakes its worker on each monitor line or timeout, so either wait holds STALLED that long plus slack.
const WAIT_HOLD_MS = 125 * 60_000;
// Gemini's screen does not say whether it waits for its command or is done beside it.
const AGY_HOLD_MS = 20 * 60_000;
// Long enough for an agent woken by its finished job to show busy and drop the note.
const JOBS_QUIET_MS = 30_000;
const JOBS_FOOTER_LINES = 4;
const STALL_CHECK_MS = 10_000;
const CODEX_CAPACITY_WAIT_MS = 60_000;
const CODEX_CAPACITY_COOLDOWN_MS = 10 * 60_000;
// Stop hooks and Codex notify land seconds after the screen settles.
const STALL_NOTE_SLACK_MS = 30_000;
const STALL_TAIL_LINES = 15;
// Claude draws one row per background agent under the limit line.
const LIMIT_TAIL_LINES = 30;
// A failed STALLED post (server restarting) tries again this often, this many times.
const STALL_RETRY_MS = 60_000;
const STALL_TRIES = 5;
const STALL_REPEAT_MS = 30 * 60_000;
const STALL_REPEATS = 2;
// A worker still stuck this long after its last STALLED note, or after a failed report, goes to the team relay owner.
const SNAG_AFTER_MS = 10 * 60_000;
const SNAG_TAIL_LINES = 30;
// A TUI repaints after a resize; that redraw is not the worker moving again.
const RESIZE_REPAINT_MS = 2_000;
const AGENT_BUSY_RE = /(?:esc to interrupt|^[·✢✳✶✻✽*][\s─]+\S[^\n]*…(?:\s+\(|\s*$)|^[ \t]*[\u2800-\u28ff][\s─]+\S[^\n]*(?:…|\.{3})(?:\s+\(|\s*$))/mu;
// Claude Code's status line counts live jobs in a "·" segment; its "done ... still running" line is history and never clears.
const AGENT_JOBS_RE = /^(?!.*still running)(?=.*·)(?:.*·)?\s*(?:\d+ [^,·]+, )*\d+ (?:shells?|monitors?|local agents?)(?:, \d+ [^,·]+)*\s*(?:·|$)/u;
// Background agents stay out of that count: Claude Code lists them under its input box, and only its newest turn line, right above the box, waits on them.
const AGENTS_RUNNING_RE = /^✻ Waiting for \d+ background agents?\b.*\n+─+$(?=(?:\n(?!─+$).*)*\n─+$(?![\s\S]*^─+$))|^─+$(?![\s\S]*^─+$)[\s\S]*^\s*● main$/mu;
// Wrapping, borders, spinner glyphs and clocks change on a redraw without the worker moving; a busy agent's ticking timer still counts.
const STALL_CHURN_RE = /[\u2500-\u257f\u2800-\u28ff✻✢✳✶✽·*●]|\b\d+[hms]\b|\d{1,2}:\d{2}(?::\d{2})?|\b\d+(?:\.\d+)?%(?=\s+context left\b)/gu;
const stallSignature = (screenText) => AGENT_BUSY_RE.test(screenText) ? screenText : screenText.replace(STALL_CHURN_RE, "").replace(/\s+/g, "");
const agentJobsRunning = (screenText, waitsOnly = false) => AGENTS_RUNNING_RE.test(screenText) || screenText.split("\n").filter((line) => line.trim()).slice(-JOBS_FOOTER_LINES).some((line) => AGENT_JOBS_RE.test(line) && (!waitsOnly || /\b[1-9]\d* (?:shells?|monitors?)\b/u.test(line)));
// Codex counts its background commands in a line of its own. Only what closes a helper reads it; STALLED and LIMIT do not.
const CODEX_JOBS_RE = /^\s*\d+ background terminals? running\b/mu;
const agyBox = (lines) => lines.findLastIndex((line, i) => /^\s*>/u.test(line) && /^─+$/u.test(lines[i - 1] ?? ""));
// Gemini counts its own in the last row, "· 1 task(s) · /tasks", which ends where the rule over its box ends; a printed one does not.
function agyJobs(screenText) {
  const lines = screenText.trimEnd().split("\n");
  return lines[agyBox(lines) - 1]?.length === lines.at(-1).length && /· [1-9]\d* (?:task|subagent)(?:\(s\)|s)?(?: ·|$)/iu.test(lines.at(-1));
}
const jobsShown = (screenText, engine) => agentJobsRunning(screenText) || CODEX_JOBS_RE.test(screenText) || (engine === "agy" && agyJobs(screenText));
const INPUT_ECHO_LIMIT = 4_096;
const BOT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
// Exited panes stay readable until this many terminals are open.
const SESSION_LIMIT = 32;
const MB = 1024 ** 2;
const ENGINE_MEMORY_FLOOR = { claude: 600 * MB, codex: 150 * MB, muse: 150 * MB };
const OTHER_MEMORY_FLOOR = 300 * MB;
const SHELL_MEMORY_FLOOR = 100 * MB;
const LABEL_LIMIT = 40;
const REOPEN_LIMIT = 2_000;
const MIN_ID_PREFIX_LEN = 8;
const CLOSED_PANE_HISTORY_LIMIT = 32;
const WAIT_POLL_MS = 100;
const READ_WAIT_DEFAULT_MS = 15_000;
const READ_WAIT_MAX_MS = 60_000;
// Pre-started main shells nobody has shown yet: at most this many, each for this long.
const PRESTART_LIMIT = 3;
const PRESTART_IDLE_MS = 10 * 60_000;
// A stray Enter on an empty Claude prompt submits its suggestion as a real turn.
const BOT_PANE_ENV = { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" };
// conpty.dll asks once at start and holds the shell about 3 s for the answer; a panel only replays it, so the host answers as xterm.js would.
const CONPTY_DEVICE_QUERY = "\x1b[c";
const DEVICE_ATTRIBUTES = "\x1b[?1;2c";
// Same rule as pane-cleanup's nick, so the ledger finds the folder this makes.
const NICK_RE = /^[A-Z0-9][A-Z0-9-]{0,63}$/;
// Survivors of a closed pane get this long to exit on their own.
const LEFTOVER_MS = 3_000;
// STATUS_DLL_INIT_FAILED: the shell died loading, before it ran anything.
const DLL_INIT_FAILED = 0xC0000142;
const RESPAWN_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves a bot's own pane by full id or a unique prefix of at least MIN_ID_PREFIX_LEN chars. */
export function resolveBotSession(live, idOrPrefix) {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Session ids cross the local proxy boundary.
  if (typeof idOrPrefix !== "string" || !idOrPrefix) return {};
  const exact = live.find((candidate) => candidate.id === idOrPrefix);
  if (exact) return { session: exact };
  if (idOrPrefix.length < MIN_ID_PREFIX_LEN) return {};
  const matches = live.filter((candidate) => candidate.id.startsWith(idOrPrefix));
  if (matches.length === 1) return { session: matches[0] };
  if (matches.length > 1) return { ambiguous: true };
  return {};
}

const stringControl = new Set(["P", "^", "_", "X"]);

function isPrintable(char) {
  const code = char.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
}

export function createTerminalOutputParser(onOsc = () => {}) {
  let state = "normal";
  let osc = "";
  return {
    consume(data) {
      let text = "";
      let bell = false;
      for (const char of data) {
        if (state === "normal") {
          if (char === "\x1b") state = "escape";
          else if (char === "\x9b") state = "csi";
          else if (char === "\x9d") { state = "osc"; osc = ""; }
          else if (char === "\x07") bell = true;
          else if (isPrintable(char) || char === "\r" || char === "\n" || char === "\t") text += char;
          continue;
        }
        if (state === "escape") {
          if (char === "[") state = "csi";
          else if (char === "]") { state = "osc"; osc = ""; }
          else if (stringControl.has(char)) state = "string";
          else state = "normal";
          continue;
        }
        if (state === "csi") {
          const code = char.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) state = "normal";
          continue;
        }
        if (state === "osc") {
          if (char === "\x07") { onOsc(osc); state = "normal"; }
          else if (char === "\x1b") state = "osc-escape";
          else if (osc.length < 128) osc += char;
          continue;
        }
        if (state === "osc-escape") {
          if (char === "\\" || char === "\x07") onOsc(osc);
          state = char === "\\" ? "normal" : char === "\x07" ? "normal" : "osc";
          continue;
        }
        if (state === "string") {
          if (char === "\x1b") state = "string-escape";
          continue;
        }
        state = char === "\\" ? "normal" : "string";
      }
      return { text, bell };
    },
  };
}

function inputEchoText(data) {
  const parsed = createTerminalOutputParser().consume(data);
  return parsed.text.replace(/[\r\n\t]/g, "").slice(0, INPUT_ECHO_LIMIT);
}

// A newline that somebody pastes into one of the programs only opens a row in its box. A long paste comes in pieces.
const PASTED_RE = /\x1b\[200~[^]*?(?:\x1b\[201~|$)|^[^\x1b]*\x1b\[201~/g;

function isSubmitInput({ shellExecuting, engine }, input) {
  const data = shellExecuting && engine ? input.replace(PASTED_RE, "") : input;
  return /[\r\n]/.test(data) || data === "\x1bOM" || data === "\x1b[27;13~" || /^\x1b\[13(?:;\d+)?u$/.test(data);
}

function normalizeTerminalText(text) {
  return text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
}

function draftLine(session, data) {
  let line = session.draft ?? "";
  for (const key of data.replace(/\x1b(?:\[[0-9;?]*[~A-Za-z]|OM)/g, "")) {
    if (key === "\x15" || key === "\x03") line = "";
    else if (key === "\x7f" || key === "\b") line = line.slice(0, -1);
    else if (isPrintable(key)) line += key;
  }
  return line;
}

// Real limit screens only: Claude's line sits at the start of its gutter row, Codex's starts the "■" error block. Quoted sentences in diffs, greps and logs carry a prefix.
const CLAUDE_LIMIT_RE = /^\s*(?:⎿\s+)?You['’]ve hit your [^·\n]*limit\s*·\s*resets (\S.*)$/i;
const CODEX_LIMIT_RE = /^\s*■\s+You['’]ve hit your usage limit\..{0,400}?try ?again ?(?:at ?(.+?)|later)\.(?: |$)/i;
// A model cap names the model and no reset: "You've reached your Fable limit. Switch to another model, ..., to continue."
const CLAUDE_MODEL_LIMIT_RE = /^\s*(?:⎿\s+)?You['’]ve (?:hit|reached) your (?!(?:usage|session|weekly) )([a-z][\w.-]*) limit\..*to continue\.$/i;

// Grok, Gemini and Muse print the limit as a line of its own, in their CLIs' own words; Grok's sits in its "│" box, Muse's wraps onto its reset.
const GROK_LIMIT_RE = /^\s*(?:│\s*)?(?:You hit your (?:weekly|free usage) limit\.|You['’]ve reached your free Grok Build usage limit for now\. .*|You['’]ve hit the credit limit for your plan\.)$/u;
const AGY_LIMIT_RE = /^\s*(?:You['’]ve reached your quota limit\.(?: Resets (.+)\.)?|You have exhausted your quota on this model\.|(?:5-hour (?:third-party )?)?[Uu]sage limit reached)$/iu;
const MUSE_LIMIT_RE = /^\s*subscription_quota_exceeded$|^\s*♦ Usage limit reached · \/upgrade \(.*\) for increased limits, or wait\s*for usage to reset at (.+)$/u;
const LIMIT_READERS = { claude: CLAUDE_LIMIT_RE, codex: CODEX_LIMIT_RE, grok: GROK_LIMIT_RE, agy: AGY_LIMIT_RE, muse: MUSE_LIMIT_RE };
const LIMIT_ENGINES = { claude: "Claude", codex: "Codex", grok: "Grok", agy: "Gemini", muse: "Muse" };
// What these CLIs draw under their limit line: Codex's own count, Grok's boxed menu and footer, Gemini's model pick, Muse's notices, input box and footer.
const LIMIT_CHROME = {
  codex: /^⚠ .+ limit: .+ left\b/u,
  grok: /^(?:│\s*)?(?:\d \(○\) (?:Upgrade|Buy more credits|Try Again)\b.*|↑\/↓ navigate · .*|Tab:next answer .*)?$/u,
  agy: /^Select another model$/u,
  muse: /^(?:This turn stopped because your usage limit was reached\.|Check \/usage for details\.|Send a message to continue when usage is available\.|! Usage exhausted \(last reported\) · .+|This task may stop before it finishes\.|── Voice input \(Alt\+V to start\) .*|>|muse-[\w.-]+ · .+)$/u,
};

const PLAN_START = {
  claude: /^\s*⎿\s+(?:This model|Your (?:current )?plan|Model |Your Pro trial|Payment required|Claude Code can't use your Claude subscription)/u,
  codex: /^\s*■\s+(?:The '[\w.-]+'|This model|Model |The model |Usage not included|Your subscription |To use Codex )/u,
  grok: /^\s*(?:│\s*|Error: )(?:This model|Model )/u,
  agy: /^\s*(?:PERMISSION_DENIED \(code 403\): (?:This model|Model |Permission )|Permission 'aiplatform\.endpoints\.predict')/u,
  muse: /^\s*(?:(?:♦\s*|run ended with Failed: )(?:This model|Model )|model_not_found$)/u,
};
// Gemini's own messages start at the left edge, what its model writes is indented.
const AGY_STOPPED_RE = /^(?![●○▸…─])\S|^\s*(?:⚠|error:)|↑\/↓|[?？]["'”’)\]*_`]*(?:\s|$)/iu;
function agyWaits(screenText) {
  const lines = screenText.trimEnd().split("\n");
  const box = agyBox(lines);
  const said = lines.slice(lines.findLastIndex((line, i) => i < box && /^[●○▸…]/u.test(line)) + 1, Math.max(0, box - 1));
  return box < 1 || !/^\s*\? for shortcuts\b/iu.test(lines.at(-1)) || said.some((line) => [AGY_STOPPED_RE, AGY_LIMIT_RE, PLAN_START.agy].some((re) => re.test(line))) ? false : agyJobs(screenText);
}
function planModelLine(text, engine) {
  if (!PLAN_START[engine]?.test(text)) return false;
  const line = text.replace(/\s+/g, "");
  if (engine === "codex" && /^■The'[\w.-]+'modelisnotsupportedwhenusingCodexwithaChatGPTaccount\.?$/u.test(line)) return true;
  if (engine === "codex" && /^■(?:Usagenotincluded|Modelnotfound|Themodeldoesnotexistoryoudonothaveaccesstoit\.|Yoursubscriptionispaused\.|TouseCodexwithyourChatGPTplan,upgradetoPlus:https:\/\/chatgpt\.com\/explore\/plus\.)$/u.test(line)) return true;
  if (engine === "muse" && line === "model_not_found") return true;
  if (engine === "agy" && /^(?:PERMISSION_DENIED\(code403\):)?Permission'aiplatform\.endpoints\.predict'deniedonresource'\/publishers\/google\/models\/gemini-[\w.-]+'\(oritmaynotexist\)\.$/u.test(line)) return true;
  if (engine === "claude" && /^⎿(?:Paymentrequired|YourProtrialhasexpired\.|ClaudeCodecan'tuseyourClaudesubscription,usuallybecause.+·(?:Payorrenewathttps:\/\/claude\.ai\/settings\/billing|Askanownerofyourorganizationtochecktheplanathttps:\/\/claude\.ai\/admin-settings\/billing).+)$/u.test(line)) return true;
  if (engine === "claude" && /^⎿Your(?:current)?plandoesnotincludeaccessto[\w.-]+\.$/u.test(line)) return true;
  return /^(?:⎿|■|│|Error:|PERMISSION_DENIED\(code403\):|♦|runendedwithFailed:)(?:Thismodel|Model['"]?[\w.-]+['"]?)(?:isnot(?:available|included|supported)(?:on|in|for|with)your(?:current)?(?:plan|subscription)|requires(?:a)?(?:paid|higher)?subscription)\.?$/iu.test(line);
}
const LIMIT_START = { claude: /^\s*(?:⎿\s+)?You['’]ve (?:hit|reached) your /i, codex: /^\s*■\s+You['’]ve hit your usage limit\./i, grok: GROK_LIMIT_RE, agy: AGY_LIMIT_RE, muse: /^\s*(?:♦ Usage limit reached · |subscription_quota_exceeded$)/u };
const LIMIT_IDLE_RE = /^(?:What do you want to do\?|[❯›]?\s*\d+\. .+|Approaching rate limits|Switch to .+|Fast and affordable .+|enter select · esc back|› .*|\d+ background terminals? running · \/ps to view.*|\? for shortcuts.*|(?:gpt|GPT)-.+|\d+(?:\.\d+)?% context left.*|⏵.*|[❯›?]|[─━]+|● Usage limit reached · .+|\/usage-credits .+|✻ \S+ for \d.+)$/u;
const CLAUDE_RESUME_RE = /^● Usage limit reached · continuing automatically at (.+?)(?: · |$)/u;

function usageLimit(screenText, engine, cols = 80) {
  const lines = screenText.split("\n").map((line) => line.trimEnd());
  const nonempty = lines.flatMap((line, i) => line ? [i] : []);
  const tail = [];
  let wrapped = false;
  for (const line of lines.slice(nonempty.at(-LIMIT_TAIL_LINES) ?? 0)) {
    if (wrapped && line && !/^\s*[●•■❯›⎿─━]/u.test(line)) tail[tail.length - 1] += line;
    else tail.push(line);
    wrapped = line.length === cols && !/^[─━]+$/u.test(line);
  }
  const start = tail.findLastIndex((line) => LIMIT_START[engine]?.test(line) || PLAN_START[engine]?.test(line));
  if (start < 0) return null;
  const reader = LIMIT_READERS[engine];
  let end = start;
  let text = tail[start];
  let read = reader.exec(text);
  let reset = read?.[1];
  const model = () => engine === "claude" && !reset ? CLAUDE_MODEL_LIMIT_RE.exec(text)?.[1] : undefined;
  const planModel = () => planModelLine(text, engine);
  while (!planModel() && (!read || (reset?.includes("(") && !reset.includes(")"))) && !model() && end + 1 < tail.length) {
    const next = tail[end + 1];
    if (!next.trim() || LIMIT_IDLE_RE.test(next.trim())) break;
    text += next;
    end += 1;
    read = reader.exec(text);
    reset = read?.[1];
  }
  // The footer under Claude's and Codex's current input box holds notices and the user's own status line; an older box above it is history.
  const borders = tail.flatMap((line, i) => /^[─━]+$/u.test(line) && !/^[─━]+$/u.test(tail[i - 1] ?? "") ? [i] : []);
  const box = (engine === "claude" || engine === "codex") && borders.at(-2) > end ? borders.at(-2) : -1;
  const after = tail.slice(end + 1, box < 0 ? undefined : box);
  if (after.some((line) => line.trim() && !LIMIT_IDLE_RE.test(line.trim()) && !LIMIT_CHROME[engine]?.test(line.trim()))) return null;
  if (planModel()) return { engine: LIMIT_ENGINES[engine], planModel: true };
  reset = reset?.trim();
  const resumes = after.map((line) => CLAUDE_RESUME_RE.exec(line.trim())?.[1]).find(Boolean);
  return reset || (read && !read[1]) || model() ? { engine: LIMIT_ENGINES[engine], reset, resumes, model: model() } : null;
}

// A model cap names no reset, so it is told once per task, not once per pane.
const limitNoticeKey = (limit, armedAt) => JSON.stringify([limit.engine, limit.reset?.replace(/\s+/g, "") ?? [limit.model, armedAt]]);

// A turn that dies on a usage limit or a menu runs no engine hook, so the screen is the only signal.
function stallNoteText(screenText, stallMs, cwd, engine, cols, next, waits) {
  const lines = maskMailboxGrants(screenText).split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-STALL_TAIL_LINES);
  const limit = usageLimit(screenText, engine, cols);
  if (limit?.planModel) return `LIMIT: ${limit.engine}’s plan does not include this model. Its work so far stays in ${cwd}. ${next ? `Next in the Usage order with room: ${next}.` : "Switch models or move the job to another account."}`;
  if (limit?.model) return `LIMIT: ${limit.engine} hit its ${limit.model} limit. Its work so far stays in ${cwd}. Switch it to another model, or move the job to another engine.`;
  if (limit) return `LIMIT: ${limit.engine} hit its usage limit${limit.reset ? ` (resets ${limit.reset})` : ""}. Its work so far stays in ${cwd}. ${limit.resumes ? `It resumes by itself at ${limit.resumes}.` : 'Send "continue" after the reset, or move the job to another engine.'}${next ? ` Next in the Usage order with room: ${next}.` : ""}`;
  const tail = lines.join("\n");
  return `STALLED: no screen change for ${Math.max(1, Math.round(stallMs / 60_000))} min and no report. ${waits ? "It waits for its card: the turn that opened it ended without sending one. Send `Read <card> and do it.` to this pane, or close it." : "It may be stuck on a usage limit, a menu or an error. terminal_read its pane, then act or tell the user."} Last lines:\n${tail}`;
}

// What each engine's own footer shows; Claude's appears only near its compact threshold.
const CONTEXT_RES = {
  claude: [[/\b(\d{1,3})% until auto-compact\b/, "left"], [/\bContext low \((\d{1,3})% remaining\)/, "left"], [/\b(\d{1,3})% context used\b/, "used"]],
  codex: [[/\b(\d{1,3})% context left\b/, "left"], [/\bContext (\d{1,3})% left\b/, "left"], [/\bContext (\d{1,3})% used\b/, "used"]],
};
const GROK_CONTEXT_RE = /^\s*grok-[\w.-]+ · (\d+(?:\.\d+)?)([KM])? \/ (\d+(?:\.\d+)?)([KM])\s*$/;
// The Claude worker status line's own last line, scaled to its compact window.
const CLAUDE_STATUS_RE = /^\s*ctx (\d+)k\/(\d+)k\s*$/;
const CONTEXT_FOOTER_LINES = 6;
const CONTEXT_NOTE_TOKENS = 200_000;
const CONTEXT_EARLY_SHARE = 0.8;
const CONTEXT_SAVE_LINE = "Context is getting full. Update your progress file now (done, in flight, left), then continue.";
// Both queue typed text while busy; a menu would take the Enter as a pick.
const SAVE_LINE_ENGINES = new Set(["claude", "codex"]);
const PANE_MENU_RE = /^\s*[❯›]\s*\d+\.\s/u;
const CLAUDE_COMPACTING_RE = /^[·✢✳✶✻✽*][\s─]+Compacting conversation…/mu;
const CLAUDE_INPUT_BORDER_RE = /^[─━]{3,}$/u;
const CLAUDE_CHAT_PROMPT_RE = /^[ \t]*[❯>](?:[ \t\u00a0]|$)/u;
const CLAUDE_CHAT_FOOTER_RE = /^[ \t]*(?:\? for shortcuts(?:[ \t]*$|[ \t]+·)|⏵⏵ (?:bypass permissions|accept edits) on\b|⏸ plan mode on\b)/u;
const PANE_MENU_FOOTER_RE = /(?:^|\n)\s*enter select · esc back\s*$/u;
const SAVE_ENTER_MS = 5_000;
// Codex takes an Enter within 120 ms of fast text as a new line in it, Gemini within 30 ms, Muse even later, until a key that is no letter comes. None binds Shift+End, and Codex drops Ctrl and Alt keys while it starts.
const lineInput = (session, data) => ["codex", "muse", "gemini"].includes(session.engine) && session.shellExecuting && data.endsWith("\r") ? `${data.slice(0, -1)}\x1b[1;2F\r` : data;
const CLAUDE_TRUST_SETTLE_MS = 500;
const tokenCount = (value, unit) => Math.round(Number(value) * (unit === "M" ? 1_000_000 : unit === "K" ? 1_000 : 1));

function codexCapacity({ screenText, screenRuns, cursor }) {
  const lines = screenText.split("\n");
  const prompt = lines[cursor.row] ?? "";
  // The hint in an empty box is dim, a draft never is.
  const empty = (screenRuns?.[cursor.row] ?? [{ t: prompt }]).every(({ t, d }) => d || /^[\s›]*$/u.test(t));
  if (!empty || !/^\s*›/u.test(prompt) || cursor.col !== prompt.indexOf("›") + 2
    || AGENT_BUSY_RE.test(screenText) || lines.some((line) => PANE_MENU_RE.test(line))
    || PANE_MENU_FOOTER_RE.test(screenText)) return false;
  const before = lines.slice(0, cursor.row);
  const last = before.findLastIndex((line) => line.trim() && !CLAUDE_INPUT_BORDER_RE.test(line.trim()) && !LIMIT_CHROME.codex.test(line.trim()));
  let first = last;
  while (first > 0 && before[first - 1].trim()) first -= 1;
  // A soft wrap can split a word, so compare with all whitespace removed.
  const output = before.slice(first, last + 1).join("").replace(/\s+/gu, "");
  return /^(?:■)?Selectedmodelisatcapacity\.Pleasetryadifferentmodel\.$/u.test(output);
}

function cancelClaudeStartup(session) {
  clearTimeout(session.claudeTrustTimer);
  session.claudeStartupFrame = null;
  session.claudeStartupScreen = null;
}

// A bare "❯" line can come from a two-line shell prompt or a partial menu frame; require Claude's input box or chat footer.
function claudeChatPrompt(screenText) {
  const lines = screenText.split("\n").map((line) => line.trimEnd());
  for (let i = 0; i < lines.length; i += 1) {
    if (!CLAUDE_CHAT_PROMPT_RE.test(lines[i])) continue;
    if (i > 0 && CLAUDE_INPUT_BORDER_RE.test(lines[i - 1].trim())) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() && !CLAUDE_INPUT_BORDER_RE.test(lines[j].trim())) j += 1;
      if (j < lines.length && CLAUDE_INPUT_BORDER_RE.test(lines[j].trim())) return true;
    }
    if (lines.slice(i + 1, i + 8).some((line) => CLAUDE_CHAT_FOOTER_RE.test(line))) return true;
  }
  return false;
}

// A menu stands where the input box would be. An unsent draft that starts with "1. " looks like its first choice.
function menuUp(screenText) {
  const lines = screenText.split("\n");
  const inBox = (index) => /^\s*[─━]{2}/u.test(lines[index - 1] ?? "");
  const at = lines.findLastIndex((line, index) => /^\s*[❯›]/u.test(line) || (/^\s*>/u.test(line) && inBox(index)));
  if (!PANE_MENU_RE.test(lines[at] ?? "")) return false;
  // Codex before 0.180 draws no border around its box, but the last line of every menu of it says how to choose.
  if (/^\s*›/u.test(lines[at])) return /\b(?:enter (?:to|select)|esc (?:to|back))\b/iu.test(lines.slice(at + 1).findLast((line) => line.trim() && !/^\s*\d+\.\s/.test(line)) ?? "");
  // The border of Claude's box can hold a name or a mode. An older box is empty below the request it answered.
  if (inBox(at) || claudeChatPrompt(lines.slice(at).join("\n"))) return false;
  const picked = Number.parseInt(lines[at].replace(/^\s*❯\s*/u, ""), 10);
  return lines.slice(Math.max(0, at - 20)).some((line) => new RegExp(`^\\s*(?:${picked - 1}|${picked + 1})\\.\\s`).test(line));
}

const CLAUDE_THEME_OPTIONS = [
  "Auto (match terminal)",
  "Dark mode",
  "Light mode",
  "Dark mode (colorblind-friendly)",
  "Light mode (colorblind-friendly)",
  "Dark mode (ANSI colors only)",
  "Light mode (ANSI colors only)",
];

function claudeOnboardingScreen(screenText) {
  const lines = screenText.split("\n").map((line) => line.trim().replace(/\s+/gu, " ")).filter(Boolean);
  const start = lines.findIndex((line) => line === "Let's get started." || line === "Security notes:");
  if (start < 0 || !lines.slice(0, start).every((line) => /^Welcome to Claude Code v[\d.]+$/u.test(line) || /^[ .*░▒▓█▄]+$/u.test(line))) return null;
  const tail = lines.slice(start);
  if (tail[0] === "Let's get started.") {
    if (tail.length !== 17
      || tail[1] !== "Choose the text style that looks best with your terminal"
      || tail[2] !== "To change this later, run /theme") return null;
    let selected = 0;
    for (let i = 0; i < CLAUDE_THEME_OPTIONS.length; i += 1) {
      const line = tail[3 + i];
      const option = CLAUDE_THEME_OPTIONS[i];
      if (line === option) continue;
      if (/^[❯>] [✔√] (.+)$/u.exec(line)?.[1] === option) selected += 1;
      else return null;
    }
    if (selected !== 1) return null;
    return /^╌+\n1 function greet\(\) \{\n2 - console\.log\("Hello, World!"\);\n2 \+ console\.log\("Hello, Claude!"\);\n3 \}\n╌+\n(?:Syntax theme: (?:Monokai Extended|GitHub|ansi) \(ctrl\+t to disable\)|↑\/↓ to navigate · enter to continue · ctrl\+t to disable highlighting)$/u.test(tail.slice(10).join("\n")) ? "theme" : null;
  }
  return /^Security notes:\n1\. Claude can make mistakes\.\nYou're responsible for Claude's actions and should always\nreview them, especially when running code\.\n2\. Due to prompt injection risks, only use it with code you trust\nLearn more: https:\/\/code\.claude\.com\/docs\/en\/security\nPress Enter to continue…?$/u.test(tail.join("\n")) ? "notes" : null;
}

function folderTrustKeys(screenText, engine) {
  const lines = screenText.split("\n").map((line) => line.trim()).filter(Boolean);
  if (engine === "agy") {
    const footer = lines.findLastIndex((line) => sameWords(line, "↑/↓ Navigate · enter Confirm"));
    if (footer < 5 || !lines.slice(footer + 1).every(engineStatusLine)) return null;
    const menu = ["Do you trust the contents of this project?", "Antigravity CLI requires permission to read, edit, and execute files here.", "> Yes, I trust this folder", "No, exit"];
    const titled = lines.slice(0, footer - 4).some((line) => sameWords(line, "Accessing workspace:"));
    return titled && menu.every((text, i) => sameWords(lines[footer - 4 + i], text)) ? "\r" : null;
  }
  if (engine !== "claude") return null;
  const text = lines.join(" ");
  const asked = lines.includes("Accessing workspace:")
    ? text.includes("Quick safety check: Is this a project you created or one you trust?") && text.includes("Claude Code'll be able to read, edit, and execute files here.")
    : lines.some((line) => /^Trust this (?:folder|repository)\?$/u.test(line)) && text.includes("Files here can run code without asking.");
  if (!asked) return null;
  const [no, yes, footer] = lines.slice(-3);
  if (!/^[Ee]nter to confirm · [Ee]sc to cancel$/u.test(footer ?? "")) return null;
  // No is the default; Enter alone would exit.
  if (/^[>❯] No, exit$/u.test(no) && /^Yes, I trust this (?:folder(?: and its repository)?|repository)$/u.test(yes)) return "\x1b[B";
  if (no === "No, exit" && /^[>❯] Yes, I trust this (?:folder(?: and its repository)?|repository)$/u.test(yes)) return "\r";
  return null;
}

function paneContext(screenText, engine) {
  const lines = screenText.split("\n").filter((line) => line.trim()).slice(-CONTEXT_FOOTER_LINES).reverse();
  const status = engine === "claude" ? lines.map((line) => CLAUDE_STATUS_RE.exec(line)).find(Boolean) : null;
  if (status && Number(status[2]) > 0) {
    const tokens = Number(status[1]) * 1_000;
    const windowTokens = Number(status[2]) * 1_000;
    return { tokens, window: windowTokens, left: Math.max(0, Math.round((1 - tokens / windowTokens) * 100)) };
  }
  for (const line of lines) {
    if (engine === "grok") {
      const match = GROK_CONTEXT_RE.exec(line);
      if (!match) continue;
      const tokens = tokenCount(match[1], match[2]);
      const windowTokens = tokenCount(match[3], match[4]);
      if (windowTokens > 0 && tokens <= windowTokens) return { tokens, left: Math.round((1 - tokens / windowTokens) * 100) };
      continue;
    }
    for (const [re, kind] of CONTEXT_RES[engine] ?? []) {
      const match = re.exec(line);
      const percent = match ? Number(match[1]) : NaN;
      if (percent <= 100) return { left: kind === "left" ? percent : 100 - percent };
    }
  }
  return null;
}

const contextOver = (context) => context.window ? context.tokens >= context.window * CONTEXT_EARLY_SHARE
  : context.tokens !== undefined ? context.tokens >= CONTEXT_NOTE_TOKENS : context.left <= 50;

function contextNoteText(label, context) {
  const nick = label?.split("|")[0].trim() || "this worker";
  const used = `${100 - context.left}% of its window`;
  const size = context.window ? `${Math.round(context.tokens / 1000)}k of ${Math.round(context.window / 1000)}k`
    : context.tokens !== undefined ? `${Math.round(context.tokens / 1000)}k context (${used})` : used;
  return `CONTEXT: ${nick} is at ${size}. It could not get the save line; terminal_read the pane.`;
}

const canTakeSaveLine = (screenText, engine) => SAVE_LINE_ENGINES.has(engine) && AGENT_BUSY_RE.test(screenText)
  && !screenText.split("\n").filter((line) => line.trim()).slice(-STALL_TAIL_LINES).some((line) => PANE_MENU_RE.test(line));

function canSubmitSaveLine(screen, engine) {
  const { screenText, cursor } = screen;
  const lines = screenText.split("\n");
  if (!SAVE_LINE_ENGINES.has(engine) || lines.some((line) => PANE_MENU_RE.test(line))
    || /Allow .+\?|Do you want to (?:proceed|allow|run)|Would you like to (?:proceed|run)|\(y\/n\)|esc to cancel|enter to (?:confirm|select)/i.test(screenText)) return false;
  if (cursor.col !== lines[cursor.row]?.length) return false;
  let start = cursor.row;
  // Claude Code draws its live prompt with a no-break space, its transcript with a plain one.
  while (start > 0 && !/^\s*[>❯›]\s/u.test(lines[start])) start -= 1;
  const input = lines.slice(start, cursor.row + 1).join("").replace(/^\s*[>❯›]\s/u, "");
  return input.replace(/\s+/g, "") === CONTEXT_SAVE_LINE.replace(/\s+/g, "");
}

function finishedNoteText(screenText) {
  const tail = maskMailboxGrants(screenText).split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-STALL_TAIL_LINES).join("\n");
  return `FINISHED: command ended without a report. terminal_read its pane, then act or tell the user. Last lines:\n${tail}`;
}

function exitNoteText(screenText, exitCode) {
  const tail = maskMailboxGrants(screenText).split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-STALL_TAIL_LINES).join("\n");
  const text = exitCode === null
    ? "EXITED: pane was closed by hand before a report."
    : `EXITED: pane shell ended with code ${exitCode} (0x${(exitCode >>> 0).toString(16).toUpperCase()}) before a report. terminal_read the pane list, then respawn or tell the user.`;
  return tail ? `${text} Last lines:\n${tail}` : text;
}

import { memoryReader } from "./available-memory.mjs";
import { helperLine } from "./helper-runner.mjs";

function commandHash(command) {
  return createHash("sha256").update(command.trim()).digest("base64");
}

// Wrap the existing reader without loading a module; Write-Error preserves a failed $? for the user's prompt.
// Get-Module guard: calling the cmdlet would autoload PSReadLine. Separate tries: 2.0 has no PredictionSource.
export function workerShellArgs(id, noProfile = false, helper = null) {
  const priority = helper ? `$held = $false
try {
  Add-Type -LiteralPath '${helper.replaceAll("'", "''")}' -ErrorAction Stop
  $held = [GiveWay]::Join()
} catch {}
[Console]::Write("$([char]27)]133;P;${id};$held$([char]7)")
Remove-Variable held
` : "";
  const profiles = helper && !noProfile ? `foreach ($file in $PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost) {
  if ($file -and [IO.File]::Exists($file)) { try { . $file } catch { Write-Error $_ } }
}
` : "";
  const script = `try { [Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal' } catch {}
${priority}${profiles}if (Get-Module PSReadLine) {
  try { Set-PSReadLineOption -PredictionSource None } catch {}
  try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch {}
}
$global:OrbitPrompt = $function:prompt
$global:OrbitReadLine = $null
$global:OrbitHash = $null
function global:prompt {
  $ok = $?
  $last = Get-History -Count 1
  $last = if ($last) { $last.Id } else { 0 }
  [Console]::Write("$([char]27)]133;D;${id};$last$([char]7)")
  if (-not $global:OrbitReadLine -and $function:PSConsoleHostReadLine) {
    $global:OrbitReadLine = $function:PSConsoleHostReadLine
    function global:PSConsoleHostReadLine {
      $line = & $global:OrbitReadLine
      if (-not $global:OrbitHash) { $global:OrbitHash = [Security.Cryptography.SHA256]::Create() }
      $hash = [Convert]::ToBase64String($global:OrbitHash.ComputeHash([Text.Encoding]::UTF8.GetBytes(([string]$line).Trim())))
      [Console]::Write("$([char]27)]133;C;${id};$hash$([char]7)")
      $line
    }
  }
  if (-not $ok) { Write-Error '' -ErrorAction Ignore }
  & $global:OrbitPrompt
}`;
  return ["-NoLogo", ...(noProfile || helper ? ["-NoProfile"] : []), "-NoExit", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

// Bash 4.4+ (for PS0) and zsh mark each prompt and each command start as workerShellArgs does for PowerShell, without its command hash; any other shell stays unmarked.
const BASH_MARKS = [
  'if [ -n "$ORBIT_SHELL_LOGIN" ]; then',
  '  unset ORBIT_SHELL_LOGIN',
  '  [ -r /etc/profile ] && . /etc/profile',
  '  for __orbit_rc in ~/.bash_profile ~/.bash_login ~/.profile; do [ -r "$__orbit_rc" ] && { . "$__orbit_rc"; break; }; done',
  '  unset __orbit_rc',
  'else',
  '  [ -r /etc/bash.bashrc ] && . /etc/bash.bashrc',
  '  [ -r ~/.bashrc ] && . ~/.bashrc',
  'fi',
  'if (( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404 )); then',
  '  __orbit_mark=0',
  '  __orbit_prompt() { local __orbit_status=$?; __orbit_mark=$((__orbit_mark + 1)); printf \'\\033]133;D;%s;%s\\007\' "$ORBIT_PANE" "$__orbit_mark"; return $__orbit_status; }',
  '  PROMPT_COMMAND="__orbit_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
  '  PS0="\\e]133;C;$ORBIT_PANE;\\a$PS0"',
  'fi',
].join("\n");
// Each file sources the user's own from their ZDOTDIR, then hands the next file back to this folder; the last one leaves theirs set.
const zshFile = (name, extra = []) => [
  ...(name === ".zshenv" ? ['ORBIT_ZDOTDIR="$ZDOTDIR"'] : []),
  'ZDOTDIR="${ORBIT_USER_ZDOTDIR:-$HOME}"',
  `[[ -r "$ZDOTDIR/${name}" ]] && . "$ZDOTDIR/${name}"`,
  ...(name === ".zlogin" ? [] : ['ORBIT_USER_ZDOTDIR="$ZDOTDIR"', 'ZDOTDIR="$ORBIT_ZDOTDIR"']),
  ...extra,
].join("\n");
const ZSH_MARKS = {
  ".zshenv": zshFile(".zshenv", ['[[ -o interactive ]] || ZDOTDIR="$ORBIT_USER_ZDOTDIR"']),
  ".zprofile": zshFile(".zprofile"),
  ".zshrc": zshFile(".zshrc", [
    "typeset -gi __orbit_mark=0",
    "__orbit_precmd() { __orbit_mark+=1; printf '\\033]133;D;%s;%s\\007' \"$ORBIT_PANE\" \"$__orbit_mark\"; }",
    "__orbit_preexec() { printf '\\033]133;C;%s;\\007' \"$ORBIT_PANE\"; }",
    "autoload -Uz add-zsh-hook && add-zsh-hook precmd __orbit_precmd && add-zsh-hook preexec __orbit_preexec",
    '[[ -o login ]] || ZDOTDIR="$ORBIT_USER_ZDOTDIR"',
  ]),
  ".zlogin": zshFile(".zlogin"),
};

/** Args and env that load the user's own startup files and then the prompt marks; null for a shell without them. */
function unixShellMarks(shell, dir, login, env) {
  const name = path.basename(shell).replace(/\.exe$/i, "");
  if (name === "bash") return { args: ["--rcfile", path.join(dir, "orbit.bash")], env: login ? { ORBIT_SHELL_LOGIN: "1" } : {} };
  if (name === "zsh") return { args: login ? ["-l"] : [], env: { ZDOTDIR: path.join(dir, "zsh"), ORBIT_USER_ZDOTDIR: env.ZDOTDIR || env.HOME || "" } };
  return null;
}

function writeShellMarks(root = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(root, "orbit-shell-"));
  fs.writeFileSync(path.join(dir, "orbit.bash"), BASH_MARKS + "\n", { mode: 0o600 });
  fs.mkdirSync(path.join(dir, "zsh"), { mode: 0o700 });
  for (const [name, text] of Object.entries(ZSH_MARKS)) fs.writeFileSync(path.join(dir, "zsh", name), text + "\n", { mode: 0o600 });
  return dir;
}

// X10/RXVT (ESC [ M + 3 bytes), SGR (ESC [ < ... M/m), focus (ESC [ I/O).
// X10 trailing bytes bypass the CSI parser as printable text, so without
// this they would read as typed input.
function isMouseReport(data) {
  return /^(?:\x1b\[M[\s\S]{3}|\x1b\[<[0-9;]*[mM]|\x1b\[[IO])+$/.test(data);
}

// DA, DSR/CPR, DECRPM, window, kitty, OSC and DCS replies.
function isTerminalReply(data) {
  return /^(?:\x1b\[(?:[?>][0-9;]+c|\??[0-9;]+[nR]|\??\d+;\d+\$y|\d+(?:;\d+)*t|\?\d+u)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+(?![\s\S])/u.test(data);
}

function consumeInputEcho(text, pending) {
  if (!pending || !text.replace(/[\r\n\t]/g, "")) return { text, pending };
  let consumed = 0;
  let mismatch = false;
  const rest = [];
  for (const char of text) {
    if (consumed < pending.length && /[\r\n\t]/.test(char)) {
      rest.push(char);
      continue;
    }
    if (consumed < pending.length) {
      if (char !== pending[consumed]) mismatch = true;
      else {
        consumed += 1;
        continue;
      }
    }
    rest.push(char);
  }
  if (mismatch) return { text, pending: "" };
  if (consumed < pending.length) return { text: "", pending: pending.slice(consumed) };
  return { text: rest.join(""), pending: "" };
}

export function terminalReadyTimeoutMs(platform = process.platform) {
  return platform === "win32" ? WINDOWS_READY_TIMEOUT_MS : READY_TIMEOUT_MS;
}

export function terminalEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Environment values cross the native spawn boundary.
    typeof value === "string" && !/^(OMB_|OGB_|ORBIT_|COMMS_|ELECTRON_|NODE_OPTIONS$)/i.test(key)
      && !/(TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|CREDENTIAL)/i.test(key),
  ));
}

export function trustedTerminalSender(event, owner, origin) {
  if (!owner || owner.isDestroyed() || event.sender !== owner || event.senderFrame !== owner.mainFrame) return false;
  try {
    return new URL(event.senderFrame.url).origin === origin && new URL(owner.getURL()).origin === origin;
  } catch {
    return false;
  }
}

function paneNick(label) {
  const first = label?.split("|")[0].trim();
  return NICK_RE.test(first ?? "") ? first : null;
}

const execText = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** Every process as { pid, ppid, created } in epoch ms, on Windows with its name; POSIX creation times are whole seconds. */
async function listProcesses(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name } }";
    const shell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const text = await execText(shell, ["-NoProfile", "-NonInteractive", "-Command", script]);
    return text.split(/\r?\n/).map((line) => line.trim().match(/^(\d+) (\d+) (\d+) ?(.*)$/)).filter(Boolean)
      .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), created: Number(match[3]), name: match[4] }));
  }
  const text = await execText("ps", ["-A", "-o", "pid=,ppid=,lstart="], { env: { ...env, LC_ALL: "C" } });
  return text.split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), created: Date.parse(match[3]) })).filter((row) => Number.isFinite(row.created));
}

async function stopProcess(pid, created) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(created)) return;
  if (process.platform !== "win32") {
    const start = await execText("ps", ["-p", String(pid), "-o", "lstart="], { env: { ...process.env, LC_ALL: "C" } });
    if (Date.parse(start.trim()) === created) process.kill(pid);
    return;
  }
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // Keep the process handle open across the identity check and stop.
  const script = `$p = [Diagnostics.Process]::GetProcessById(${pid})
try {
  $null = $p.Handle
  if (([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -eq ${created}) { $p.Kill() }
} finally { $p.Dispose() }`;
  await execText(shell, ["-NoProfile", "-NonInteractive", "-Command", script]);
}

export const paneProcesses = { list: () => listProcesses(), tagged: (panes) => paneTagged(panes), stop: stopProcess };

// A pid whose parent is younger than it is a reused pid, not a descendant; so is a child of the root born after the shell died.
function paneDescendants(table, root, since, until, slack) {
  const born = new Map([[root, -Infinity]]);
  for (let added = true; added;) {
    added = false;
    for (const row of table) {
      if (born.has(row.pid) || !born.has(row.ppid) || row.created + slack < since || row.created < born.get(row.ppid) || (row.ppid === root && row.created > until)) continue;
      born.set(row.pid, row.created);
      added = true;
    }
  }
  born.delete(root);
  return born;
}

function paneLabel(value) {
  if (value === undefined || value === null) return undefined;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Labels cross the local proxy and IPC boundaries.
  if (typeof value !== "string") throw new Error("Invalid terminal label");
  return value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, LABEL_LIMIT) || undefined;
}

export function createTerminalHost({ authorize, resolveCwd, owner: paneOwner = () => null, mailbox = async () => null, loadPty = () => ({ spawn: (shell, args, options) => spawnTerminalPty(require.resolve("node-pty"), shell, args, options) }), env = process.env, platform = process.platform, readyTimeoutMs = terminalReadyTimeoutMs(platform), activityCoalesceMs = TERMINAL_ACTIVITY_COALESCE_MS, attentionCooldownMs = TERMINAL_ACTIVITY_ACK_COOLDOWN_MS, stallMs = TERMINAL_STALL_MS, stallCheckMs = STALL_CHECK_MS, prestartIdleMs = PRESTART_IDLE_MS, notePane = postPaneNote, now = () => Date.now(), freeMemory: rawFree, vmStat, setPriority = os.setPriority, priorityHelper = null, log = () => {}, paneRuns = null, paneCleanup = null, scratchRoot = null, processes = null, botNames = async () => ({}), snag = () => {}, workerLaunch = null, workerAccountsEnabled = true, sessionBridge = () => null, remote = null, hostPty = null, closesFinished = false }) {
  const freeMemory = memoryReader(rawFree, { platform, vmStat });
  const sessions = new Map();
  const mapEvents = createMapEvents();
  const watchedOwners = new WeakSet();
  const active = new Map();
  const generations = new Map();
  const pending = new Map();
  const launches = new Map();
  const remoteOpens = new Set();
  let loadingPanes = [];
  const deletedBots = new Set();
  const closedBotPanes = new Map();
  const reservedPanes = new Set();
  // Each local open of an engine until its pane is active, so an update sees it.
  let openingEngines = [];
  let disposed = false;
  let disposal = null;
  paneCleanup?.start(() => [...[...sessions.values()].filter((session) => !session.retired), ...(paneRuns?.reopenable?.() ?? []).map(({ id, label, cwd }) => ({ id, label, cwd, closed: true }))]);
  // conpty.node edits one unlocked process-wide pty list on every shell exit, so panes stop one at a time.
  let stopTail = null;
  const stopInTurn = (stop) => {
    const run = stopTail ? stopTail.then(stop) : stop();
    const tail = run.catch(() => {}).then(() => {
      if (stopTail === tail) stopTail = null;
    });
    stopTail = tail;
    return run;
  };
  // Retired panes whose worker thread may outlive the shell; quit waits for these too.
  const exiting = new Set();
  let stallTimer = null;
  let watched = null;
  // A mounted terminal resumes without another open. Drain before its hidden output can overflow.
  let mounted = null;
  const newGap = () => ({ data: "", sizes: [] });
  const showOutput = (session, data, seq) => {
    const hidden = session.botPane && session.id !== watched;
    if (hidden || (session.id === mounted?.id && mounted.gap)) {
      if (session.id !== mounted?.id) return;
      const { cols, rows } = session;
      const gap = mounted.gap ??= newGap();
      const last = gap.sizes.at(-1);
      if (last?.cols !== cols || last.rows !== rows) gap.sizes.push({ at: gap.data.length, cols, rows });
      gap.data += data;
      if (hidden && gap.data.length < OUTPUT_LIMIT) return;
      mounted.gap = null;
      return emit(session, "terminal:data", { id: session.id, ...gap, seq });
    }
    emit(session, "terminal:data", { id: session.id, data, seq });
  };
  const watchPane = (id) => {
    const left = sessions.get(watched);
    if (left) left.viewedAt = now();
    watched = id;
    const session = sessions.get(id);
    if (session && mounted?.id === id && mounted.gap?.data) showOutput(session, "", session.seq);
  };
  // A late report can still cancel an exit note after the pane is gone.
  const exitNotes = new Set();
  const queueExit = (session, code) => {
    const failed = code && session.shellExecuting;
    // An earlier line of the same paste can still be waiting to report success.
    if (failed) session.finished = session.finished.filter((note) => note.paste !== session.runningCommand?.paste);
    if (!session.botPane || !session.mail || session.autoNote || (session.finished.length && !failed)
      || (session.reportAt && session.reportAt >= session.stallArmedAt)) return;
    const text = code === 0 ? finishedNoteText(session.screen.text()) : exitNoteText(session.screen.text(), code);
    session.exitNote = { text, tries: 0, retryAt: 0 };
    exitNotes.add(session);
  };
  const rememberClosedPane = (botId, sessionId) => {
    const list = closedBotPanes.get(botId) ?? [];
    list.push(sessionId);
    if (list.length > CLOSED_PANE_HISTORY_LIMIT) list.shift();
    closedBotPanes.set(botId, list);
  };
  const wasClosedPane = (botId, idOrPrefix) => {
    const list = closedBotPanes.get(botId);
    if (!list) return false;
    return list.some((id) => id === idOrPrefix || (idOrPrefix.length >= MIN_ID_PREFIX_LEN && id.startsWith(idOrPrefix)));
  };
  const shelvedPane = (botId, sessionId) => resolveBotSession(paneRuns?.shelved?.(botId) ?? [], sessionId).session ?? null;
  const refuseShelved = (botId, sessionId) => {
    const run = shelvedPane(botId, sessionId);
    if (!run) return;
    if (run.recovery?.replacement) throw new Error(`Unknown terminal: it was opened again as ${run.recovery.replacement}`);
    throw Object.assign(new Error("Unknown terminal: Wink closed it after its report. terminal_send a line to it to open it again."), { reopens: true });
  };
  const reopenPane = async (host, run, { text, caller }, typed) => {
    // Opening folds whitespace and presses Enter, so a person's line goes only when that leaves it as they confirmed it.
    if (typed && !/^\S+(?: \S+)*\r$/.test(text)) throw new Error("Terminal session is stale; take a fresh snapshot");
    if (run.recovery?.replacement) refuseShelved(run.botId, run.id);
    const message = text.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "").replace(/\s+/g, " ").trim();
    if (!message || message.includes("\x1b")) refuseShelved(run.botId, run.id);
    if (message.length > REOPEN_LIMIT) throw new Error(`That is too long to open a closed terminal with (${REOPEN_LIMIT} characters). Put it in a file and send its path.`);
    if (!fs.existsSync(run.cwd)) throw new Error(`The folder of this closed terminal is gone: ${run.cwd}. Bring it back with git worktree add, then send again.`);
    if (caller && workerLaunch) await workerLaunch({ mode: "pane", paneId: run.id, botId: run.botId, caller });
    // Two programs must never hold one conversation.
    await sessions.get(run.id)?.stopPromise;
    const pane = await host.openForBot(run.botId, { label: run.label ?? undefined, cwd: run.cwd, command: run.session.template.executable, caller }, { ...run, blocked: undefined, session: { ...run.session, asked: message } });
    if (pane.hold) throw new Error(pane.hold);
    if (typed) personWrote(sessions.get(pane.sessionId));
    return pane;
  };
  const dimensions = (cols, rows) => {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 1 || rows > 300) {
      throw new Error("Invalid terminal dimensions");
    }
  };
  const timeout = (promise, duration, message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), duration);
    Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (cause) => { clearTimeout(timer); reject(cause); });
  });
  const errorValue = (value) => value instanceof Error ? value : new Error(String(value));
  const current = (key) => {
    const id = active.get(key);
    const session = id ? sessions.get(id) : null;
    if (!session) active.delete(key);
    return session ?? null;
  };
  const snapshot = (session) => {
    const screen = session.screen.snapshot();
    Object.assign(screen, session.output.sizes(session.truncated && screen.alternate ? "\x1b[?1049h".length : 0));
    const output = session.output.read();
    const result = {
      id: session.id,
      sessionId: session.id,
      generation: session.generation,
      cwd: session.cwd,
      shell: session.shell,
      // Trimmed history can drop a full-screen app's alt-screen switch.
      output: session.truncated && screen.alternate ? `\x1b[?1049h${output}` : output,
      exitCode: session.exitCode,
      seq: session.seq,
      ...screen,
    };
    if (session.launchProject !== undefined) result.launchProject = session.launchProject;
    if (session.label) result.label = session.label;
    return result;
  };
  const botSessions = (botId) => [...sessions.values()].filter((candidate) => candidate.botId === botId && !candidate.retired && active.get(candidate.key) === candidate.id);
  const livePane = (session) => session.botPane && !session.retired && session.exitCode === null && active.get(session.key) === session.id;
  const paneSummary = (session) => {
    const summary = { sessionId: session.id, generation: session.generation, label: session.label ?? null, cwd: session.cwd, baseHead: session.baseHead, main: !session.botPane, exited: session.exitCode !== null, changedAt: session.stallScreenAt,
      ...(session.botPane && session.workerAccount ? { account: session.workerAccount } : {}) };
    if (session.botPane) summary.script = session.script;
    const activity = workerActivity(session);
    if (activity) summary.workerActivity = activity;
    const record = session.workerSession?.activity;
    if (record?.recorded && activity === record.value) summary.workerRecorded = true;
    if (session.remote) summary.host = session.remote.host;
    if (livePane(session) && session.doneReported && !session.personTyped && !session.script && session.rows >= FINISHED_ROWS && !looksAt(session) && !AGENT_BUSY_RE.test(session.screen.text()) && !jobsShown(session.screen.text(), session.engine) && activity?.state !== "waiting" && !atQuestion(session)) summary.finished = true;
    return summary;
  };
  const windows = platform === "win32";
  const remotePanes = () => [...[...sessions.values()].filter((session) => session.remote && !session.retired && session.exitCode === null).map((session) => session.remote), ...remoteOpens];
  const runState = (session, engine) => {
    const text = session.screen.text();
    return usageLimit(text, engine, session.cols) ? "limit" : AGENT_BUSY_RE.test(text) ? "busy" : session.agentSeen ? "idle" : "starting";
  };
  // It stands at a question: an open permission, or a menu where its input box would be. A numbered request further up is history.
  const atQuestion = (session) => session.permissions?.pending.length > 0 || menuUp(session.screen.text());
  // A helper can be in the middle of something while its screen rests; one stopped at a usage limit is not.
  const atWork = (session, engine) => {
    const state = runState(session, engine);
    if (state !== "idle") return state !== "limit";
    return AGENTS_RUNNING_RE.test(session.screen.text()) || (!session.workerFinished && (atQuestion(session) || turnOpen(session)));
  };
  const liveAccountRuns = ({ botId, engine } = {}) => {
    const runs = [];
    for (const session of sessions.values()) {
      const runEngine = session.workerEngine === "agy" ? "gemini" : session.workerEngine;
      if (!session.botPane || !session.workerAccount || !runEngine || session.workerFinished || session.retired || session.exitCode !== null || active.get(session.key) !== session.id) continue;
      if (botId && session.botId !== botId || engine && runEngine !== engine) continue;
      runs.push({ botId: session.botId, paneId: session.id, label: session.label ?? null, engine: runEngine,
        accountId: session.workerAccount.id, accountGeneration: session.workerAccount.generation, state: runState(session, runEngine) });
    }
    return runs;
  };
  const owned = (event, id) => {
    authorize(event);
    const session = sessions.get(id);
    if (!session || session.owner !== event.sender || session.retired || active.get(session.key) !== id) throw new Error("Unknown terminal");
    return session;
  };
  const emit = (session, channel, value) => {
    if (channel === "terminal:opened" || channel === "terminal:closed" || channel === "terminal:exit") mapEvents.emit(session.botId);
    try {
      authorize({ sender: session.owner, senderFrame: session.owner.mainFrame });
      session.owner.send(channel, value);
    } catch {}
  };
  const fanOut = (session, frame) => {
    for (const viewer of session.viewers) {
      let backlog = Infinity;
      try { backlog = viewer.send(frame); } catch {}
      if (backlog <= VIEWER_BACKLOG_LIMIT) continue;
      session.viewers.delete(viewer);
      try { viewer.drop(); } catch {}
    }
  };
  const endViewers = (session) => {
    for (const viewer of session.viewers) viewer.end();
    session.viewers.clear();
  };
  const clearActivityTimer = (session) => {
    if (!session.activityTimer) return;
    clearTimeout(session.activityTimer);
    session.activityTimer = null;
  };
  const reportAttention = (session, reason) => {
    // A pane the bot spawned is the bot's to watch; its WAITING and STALLED notes reach the bot, not the user.
    if (session.retired || session.attentionReported || session.botPane || session.prestartedAt !== null) return false;
    session.attentionReported = true;
    session.activityArmed = false;
    emit(session, "terminal:attention", { id: session.id, botId: session.botId, reason });
    return true;
  };
  const scheduleActivity = (session) => {
    if (!session.activityArmed || session.retired || session.attentionReported || now() < session.activityCooldownUntil) return;
    // Settle-based so a redrawing TUI reports when it goes quiet, not on its first frame.
    clearActivityTimer(session);
    session.activityTimer = setTimeout(() => {
      session.activityTimer = null;
      if (session.retired || session.attentionReported || !session.activityArmed || now() < session.activityCooldownUntil) return;
      reportAttention(session, "activity");
    }, activityCoalesceMs);
    session.activityTimer.unref?.();
  };
  const snagPane = (session, event, detail, extra = {}) => {
    try {
      const tail = maskMailboxGrants(session.screen.text()).split("\n").slice(-SNAG_TAIL_LINES).join("\n").slice(-20_000);
      snag({ event, key: session.id, bot: session.teacher, worker: session.engine ?? "", pane: session.id, label: session.label ?? "", detail: detail.slice(0, 300), tail, ...extra });
    } catch {}
  };
  // An open pane can outlive the server at its original port.
  const sendNote = async (session, scope, text, identity, permission) => {
    if (session.refreshMail) session.mail = await Promise.resolve().then(mailbox).catch(() => null) ?? session.mail;
    session.refreshMail = false;
    try {
      await notePane(session.mail, scope, text, undefined, identity, permission);
    } catch (error) {
      session.refreshMail = true;
      throw error;
    }
  };
  // An infinite retryAt holds the next try while this one is in flight.
  const postNote = (session, note, text, settle) => {
    // Keep one receipt when the server stores the event but the reply is lost.
    note.identity ??= { messageId: randomUUID() };
    note.tries += 1;
    note.retryAt = Infinity;
    const scope = { pane: session.id, bot: session.botId, teacher: session.teacher };
    void sendNote(session, scope, text, note.identity, note.permission).then(() => settle(true), () => {
      if (note.permission) note.inFlight = false;
      note.retryAt = now() + STALL_RETRY_MS;
      if (note.tries < STALL_TRIES) return;
      settle(false);
      snagPane(session, "note-lost", `a pane note failed ${STALL_TRIES} times`);
    });
  };
  const inputFailed = (session, cause) => {
    if (session.retired) return;
    reportAttention(session, "error");
    emit(session, "terminal:error", { id: session.id, message: errorValue(cause).message });
  };
  const typeIntoPane = (session, data) => {
    if (standing(session)) return;
    void Promise.resolve().then(() => session.pty.write(lineInput(session, data))).catch((cause) => inputFailed(session, cause));
  };
  const submitSaveLine = (session, note) => {
    void Promise.resolve().then(() => {
      const screen = session.screen.snapshot({ maxScrollbackChars: 0 });
      if (session.retired || session.exitCode !== null || session.contextNote !== note) return;
      if (!canSubmitSaveLine(screen, session.engine)) {
        if (note.save !== "sent") note.save = "failed";
        return;
      }
      const busy = AGENT_BUSY_RE.test(screen.screenText);
      if (note.save === "sent" && (busy || note.idleSent)) return;
      note.save = "sent";
      note.idleSent = !busy;
      return session.pty.write(lineInput(session, "\r"));
    }).catch((cause) => {
      if (session.contextNote === note) { note.save = "failed"; paneRuns?.nudged?.(session.id, { context: false }); }
      inputFailed(session, cause);
    });
  };
  const postAuto = (session, auto) => postNote(session, auto, auto.text, (delivered) => {
    if (delivered) session.noteAt = now();
    if (session.autoNote !== auto) return;
    session.autoNote = null;
    session.autoDelivered = delivered;
    if (delivered && auto.identity?.turnEnded) {
      session.reportAt = now();
      session.doneReported = true;
      if (session.runningCommand) session.runningCommand.reported = true;
      paneRuns?.reported(session.id, true);
    }
  });
  const sendPermission = (session) => {
    const next = session.permissions?.outbox[0];
    if (!next || session.adopting || session.retired || session.workerFinished || session.exitCode !== null || disposed) return;
    const current = session.permissionNote;
    if (current && (current.identity.messageId === next.messageId || current.inFlight)) return;
    if (!session.mail) {
      if (session.findingMailbox) return;
      session.findingMailbox = true;
      void Promise.resolve().then(mailbox).catch(() => null).then(mail => {
        session.findingMailbox = false;
        if (mail) {
          session.mail = mail;
          sendPermission(session);
        }
      });
      return;
    }
    const text = next.waiting
      ? "PERMISSION: Review the request in the worker. Leave any required approval to the user. Never send keys to approve."
      : "PERMISSION CLOSED: The worker has moved on.";
    const note = session.permissionNote = { tries: 0, retryAt: 0, identity: { messageId: next.messageId }, permission: next.waiting ? "open" : "closed" };
    note.send = () => {
      note.inFlight = true;
      postNote(session, note, text, delivered => {
        if (delivered) {
          paneRuns.permissionSent(session.id, next.messageId);
          if (next.waiting) session.noteAt = now();
        }
        note.inFlight = false;
        note.retryAt = Infinity;
        if (delivered || session.permissions?.outbox[0]?.messageId !== next.messageId) {
          session.permissionNote = null;
          sendPermission(session);
        }
      });
    };
    note.send();
  };
  const checkStalls = () => {
    const at = now();
    for (const session of new Set([...sessions.values(), ...exitNotes])) {
      const exited = exitNotes.has(session);
      if ((session.retired || session.exitCode !== null) && !exited) continue;
      if (session.permissions?.outbox.length) sendPermission(session);
      if (session.permissionNote && at >= session.permissionNote.retryAt) session.permissionNote.send();
      const waiting = !exited && !session.workerFinished && session.permissions?.pending.length;
      if (!waiting && watchCodexPromo(session, at, postNote)) continue;
      if (!session.mail) session.finished = [];
      if (moves.restarts(session)) continue;
      for (const finished of session.finished) {
        if (at < finished.retryAt) continue;
        postNote(session, finished, finishedNoteText(finished.text), () => { session.finished = session.finished.filter((entry) => entry !== finished); });
      }
      const exitNote = session.exitNote;
      if (exitNote && at >= exitNote.retryAt) postNote(session, exitNote, exitNote.text, () => { session.exitNote = null; });
      const auto = session.autoNote;
      // Once tried, or once its pane is gone, the busy and job checks no longer apply.
      if (auto && (auto.tries || exited)) {
        if (!session.mail) session.autoNote = null;
        else if (at >= auto.retryAt) postAuto(session, auto);
      } else if (auto && at - auto.at >= TERMINAL_TURN_END_MS) {
        const text = session.screen.text();
        const busy = AGENT_BUSY_RE.test(text);
        if (!busy && at - auto.at < JOBS_HOLD_MS && agentJobsRunning(text)) auto.jobsAt = at;
        else if (busy || !auto.jobsAt || at - auto.jobsAt >= JOBS_QUIET_MS || at - auto.at >= JOBS_HOLD_MS) {
          if (busy || !session.mail) session.autoNote = null;
          else postAuto(session, auto);
        }
      }
      if (exited) {
        if (!session.autoNote && !session.finished.length && !session.exitNote) exitNotes.delete(session);
        continue;
      }
      // Its own lines never go into one that is being typed.
      if (!session.worker || session.retired || session.exitCode !== null || session.line) continue;
      if (session.reportSignal && fs.existsSync(session.reportSignal)) {
        try {
          const failedAt = Math.min(at, fs.statSync(session.reportSignal).mtimeMs);
          const detail = fs.readFileSync(session.reportSignal, "utf8");
          if (session.reportAt < failedAt && (!session.reportLost || failedAt < session.reportLost.at)) session.reportLost = { at: failedAt, detail };
          fs.unlinkSync(session.reportSignal);
        } catch {}
      }
      if (session.reportLost && at - session.reportLost.at >= SNAG_AFTER_MS) {
        if (session.reportAt < session.reportLost.at) snagPane(session, "note-lost", session.reportLost.detail);
        session.reportLost = null;
      }
      if (session.engine === "claude" && session.compactSignal && fs.existsSync(session.compactSignal)) {
        try {
          fs.unlinkSync(session.compactSignal);
          session.contextCompactPending = true;
        } catch {}
      }
      // The hook can be lost or remain open. Keep watching for a stall
      // without ever typing into a pending approval.
      if (!waiting && workerActivity(session)?.safetyRefusal) continue;
      const text = session.screen.text();
      const context = waiting ? null : paneContext(text, session.engine);
      // The compact hook can run before Claude clears its old low-context footer.
      if (context ? !contextOver(context) : session.contextCompactPending) {
        session.contextCompactPending = false;
        if (session.contextNote) paneRuns?.nudged?.(session.id, { context: false });
        session.contextNote = null;
      // Claude's spinner counts as busy, but its own compaction needs no save line.
      } else if (!session.contextCompactPending && context && !(session.engine === "claude" && CLAUDE_COMPACTING_RE.test(text))) {
        const note = session.contextNote ??= { tries: 0, retryAt: 0, save: null, typedAt: 0 };
        if (!note.save) {
          // A compaction re-arms the note while the last save line can still sit unsent in the input.
          const queued = canSubmitSaveLine(session.screen.snapshot({ maxScrollbackChars: 0 }), session.engine);
          note.save = queued || canTakeSaveLine(text, session.engine) ? "typed" : "failed";
          if (queued) note.typedAt = at;
          else if (note.save === "typed") {
            const paste = session.screen.snapshot({ maxScreenChars: 1, maxScrollbackChars: 0 }).modes?.includes(BRACKETED_PASTE_MODE);
            note.typedAt = at;
            paneRuns?.nudged?.(session.id, { context: true });
            session.pendingInputEcho = `${session.pendingInputEcho}${CONTEXT_SAVE_LINE}`.slice(-INPUT_ECHO_LIMIT);
            typeIntoPane(session, paste ? `\x1b[200~${CONTEXT_SAVE_LINE}\x1b[201~` : CONTEXT_SAVE_LINE);
          }
        } else if (note.typedAt && at - note.typedAt >= SAVE_ENTER_MS && !note.idleSent
          && (note.save === "typed" || !AGENT_BUSY_RE.test(text))) {
          // Text plus Enter in one write can land in Claude Code as a paste that never submits.
          submitSaveLine(session, note);
        }
        if (note.save === "failed" && session.mail && at >= note.retryAt) {
          // The pane receipt can arrive even when the HTTP response is lost.
          if (note.tries && session.noteAt > note.attendedAt) note.retryAt = Infinity;
          else {
            note.attendedAt = session.noteAt;
            postNote(session, note, contextNoteText(session.label, context), () => { note.retryAt = Infinity; });
          }
        }
      }
      const limit = usageLimit(text, session.engine, session.cols);
      const limitKey = limit ? limitNoticeKey(limit, session.stallArmedAt) : null;
      if (session.stallDirty) {
        session.stallDirty = false;
        const signature = limitKey ?? stallSignature(session.engine === "agy" ? text.replace(/(?<=\d[hm])(?=\d)/gu, " ") : text);
        if (signature !== session.stallText && !session.idleCompacting) {
          session.stallText = signature;
          session.stallReceipt = null;
          session.stallChangedAt = at;
          session.stallScreenAt = at;
          session.stallFired = false;
          session.stallTries = 0;
          session.stallPosts = 0;
          session.stallRepeatAt = Infinity;
          session.stallNotes = [];
          session.stallSnagAt = Infinity;
        }
      }
      if (at >= session.stallSnagAt) {
        session.stallSnagAt = Infinity;
        const last = session.stallNotes.at(-1);
        if (session.reportAt < last) {
          const minutes = (ms) => Math.round(ms / 60_000);
          snagPane(session, "stalled", `${session.stallNotes.length} STALLED notes, no screen change or report since`, {
            minutes: minutes(at - session.stallChangedAt), notes: session.stallNotes.map((noteAt) => ["stalled", minutes(at - noteAt)]),
          });
        }
      }
      if (!waiting && !limit && nudgeApiBlip(session, text, at, AGENT_BUSY_RE.test(text), (data) => typeIntoPane(session, data))) continue;
      const capacity = !waiting && session.engine === "codex" && text.includes("›")
        && /c\s*a\s*p\s*a\s*c\s*i\s*t\s*y/u.test(text) && codexCapacity(session.screen.snapshot({ maxScrollbackChars: 0 }));
      const own = session.engine === "agy" ? agyWaits(text) : session.engine === "claude" && agentJobsRunning(text, true);
      const threshold = capacity ? CODEX_CAPACITY_WAIT_MS : limit || session.agentSeen && !own ? stallMs : session.agentSeen && session.engine === "agy" ? AGY_HOLD_MS : session.agentSeen && !AGENTS_RUNNING_RE.test(text) ? WAIT_HOLD_MS : JOBS_HOLD_MS;
      if (session.stallFired && (limit || capacity || AGENT_BUSY_RE.test(text) || session.stallPosts > STALL_REPEATS || at <= session.stallRepeatAt)) continue;
      if (at - session.stallChangedAt < threshold || at < session.stallRetryAt) continue;
      // Typed input can sit in the PTY before the screen echoes it
      if (capacity && session.userInputAt < session.stallChangedAt && session.stallChangedAt - session.capacityContinuedAt >= CODEX_CAPACITY_COOLDOWN_MS) {
        session.capacityContinuedAt = at;
        paneRuns?.nudged?.(session.id, { continuedAt: at });
        session.stallFired = true;
        typeIntoPane(session, "continue\r");
        session.stallText = null;
        continue;
      }
      if (limitKey && session.limitsNoted.has(limitKey)) continue;
      // Its report on this task, or a hook note on this task as the screen settled, already reached the teacher.
      if (session.reportAt >= session.stallArmedAt) continue;
      if (session.noteAt >= session.stallArmedAt && session.noteAt >= session.stallChangedAt - STALL_NOTE_SLACK_MS) continue;
      const reminder = session.waits && !limit && !waiting;
      if (reminder && session.reminded) continue;
      if (session.stallFired) session.stallTries = 0;
      session.stallFired = true;
      session.stallRepeatAt = Infinity;
      if (!session.mail) continue;
      if (limitKey) session.limitsNoted.add(limitKey);
      const scope = { pane: session.id, bot: session.botId, teacher: session.teacher };
      const stall = session.stallChangedAt;
      const elapsed = session.stallPosts ? at - stall : threshold;
      const sentAt = now();
      const delivered = () => {
        if (reminder && session.waits) { session.reminded = true; recordRun(session); }
        if (session.stallChangedAt !== stall) return;
        if (limit) paneRuns?.nudged?.(session.id, { limit });
        session.stallPosts += 1;
        session.stallRepeatAt = now() + STALL_REPEAT_MS * 2 ** (session.stallPosts - 1);
        session.stallNotes.push(now());
        session.shareActivity?.({ state: "waiting", at: now() });
        if (session.stallPosts > STALL_REPEATS) session.stallSnagAt = now() + SNAG_AFTER_MS;
      };
      // If the permission post lost its reply, share its mailbox receipt.
      // Retries and later checks of the same stuck screen are one event.
      const receipt = session.stallReceipt ??= waiting && session.permissionNote?.permission === "open"
        ? session.permissionNote.identity : { messageId: randomUUID() };
      void moves.settle(session, limit, limitKey).then(async (next) => {
        if (next === null) return;
        if (reminder) {
          const writer = await workerLaunch?.({ mode: "pane", botId: session.botId, paneId: session.id, probe: true });
          if (writer?.threadId || !session.waits || session.stallChangedAt !== stall || session.retired) { session.stallFired = false; return; }
        }
        session.stallTries += 1;
        await sendNote(session, scope, stallNoteText(text, elapsed, session.cwd, session.engine, session.cols, next, reminder), receipt);
        delivered();
      }).catch(() => {
        // The mailbox can store the note and send its receipt even when the response is lost.
        if (session.stallReceiptAt >= sentAt) return delivered();
        if (limitKey) session.limitsNoted.delete(limitKey);
        // A LIMIT receipt raises noteAt, which stops the retry above.
        if (session.stallChangedAt !== stall) return;
        if (session.stallTries >= STALL_TRIES) return snagPane(session, "note-lost", `a STALLED note failed ${STALL_TRIES} times`);
        session.stallFired = false;
        session.stallRetryAt = now() + STALL_RETRY_MS;
      });
    }
  };
  // On this PC's screen, on another PC's, or on a phone's.
  const looksAt = (session) => session.id === watched || session.viewers.size > 0 || now() - session.viewedAt < VIEWED_MS;
  // What a finished helper's screen shows while it rests; null while someone looks at it or anything about it is not certain.
  const finishedScreen = (session) => {
    if (disposed || looksAt(session) || !session.done || session.remote || session.adopting || !livePane(session) || session.permissions?.pending.length) return null;
    const text = session.screen.text();
    if (AGENT_BUSY_RE.test(text) || jobsShown(text, session.engine) || text.split("\n").some((line) => PANE_MENU_RE.test(line))) return null;
    return workerActivity(session)?.state === "ended" ? stallSignature(text) : null;
  };
  const nothingRunning = async (session) => {
    const root = session.pty.pid;
    if (!processes?.tagged || !Number.isInteger(root)) return false;
    const { tagged, table } = await recheck(session.id);
    if (!tagged || !table.some((row) => row.pid === root)) return false;
    const running = paneDescendants(table, root, session.startedAt, now(), windows ? 0 : 999);
    const ai = table.filter((row) => row.ppid === root && running.has(row.pid)).reduce((first, row) => Math.min(first, row.created), Infinity);
    // A tagged program whose parent is gone is work: nothing says the AI started it for itself.
    if (table.some((row) => row.pid !== root && !running.has(row.pid) && tagged.some(({ pane, pid }) => pane === session.id && pid === row.pid))) return false;
    // Codex starts its tool host late and keeps it; what runs below that is work.
    const hosts = new Set(table.filter((row) => running.has(row.pid) && /^codex-code-mode-host\.exe$/i.test(row.name)).map((row) => row.pid));
    const rest = table.filter((row) => running.has(row.pid) && !hosts.has(row.pid) && !(hosts.has(row.ppid) && /^conhost\.exe$/i.test(row.name)));
    if (rest.some((row) => hosts.has(row.ppid) || row.created - ai > COMPANIONS_MS)) return false;
    // Only a tool call starts work. The second covers times listed in whole seconds and a call written down just after it ran.
    const called = rest.length ? await firstToolCall(session, session.startedAt) : Infinity;
    return rest.every((row) => row.created + 999 < called);
  };
  const closeFinished = () => {
    const at = now();
    for (const session of sessions.values()) {
      // Chats learn from this read when a reported or stuck helper's turn ends or another begins.
      if ((session.doneReported || session.noteAt) && livePane(session)) workerActivity(session);
      if (!closesFinished) continue;
      const screen = finishedScreen(session);
      if (screen === null || screen !== session.finishedScreen) {
        session.finishedScreen = screen;
        session.finishedAt = at;
        continue;
      }
      if (at - session.finishedAt < FINISHED_CLOSE_MS || !paneRuns?.reopens?.(session.id)) continue;
      // A helper kept open for its unsaved or running work is looked at again only after another such wait.
      session.finishedAt = at;
      const turn = session.workerSession?.activity?.value;
      void (async () => {
        if (await paneCleanup?.saved?.(session.cwd) !== true || !await nothingRunning(session)) return;
        // The checks take seconds, and the helper can be at work again by now. Its record says so before its screen does.
        if (!activityUnchanged(session, turn) || finishedScreen(session) !== screen || !paneRuns.shelve(session.id)) return;
        await closePane(session);
        void paneCleanup.closed(session, true);
      })().catch(() => {});
    }
  };
  const watchNotes = () => {
    if (stallTimer || disposed) return;
    stallTimer = setInterval(() => {
      checkStalls();
      closeFinished();
    }, stallCheckMs);
    stallTimer.unref?.();
  };
  const watchStalls = (session) => {
    session.worker = true;
    watchNotes();
  };
  const resolveFolder = async (input, event) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Optional session-only override from an explicit folder pick.
    if (typeof input.cwd === "string" && input.cwd.trim()) return { cwd: input.cwd.trim() };
    const resolved = await resolveCwd(input.botId, event);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Discriminated folder resolution may ask the UI to choose.
    if (resolved && typeof resolved === "object" && resolved.needsFolder === true) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Preserve the server's optional folder resolution reason.
      return { needsFolder: true, reason: typeof resolved.reason === "string" ? resolved.reason : "choose-folder" };
    }
    // Server returns { cwd, source }; older stubs may still return a path string.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Normalize server and test stub shapes.
    const cwd = typeof resolved === "string" ? resolved : resolved?.cwd;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Preserve the server's project/workspace distinction as metadata.
    const source = resolved && typeof resolved === "object" ? resolved.source : undefined;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The mailbox teacher rides the folder resolution.
    const teacher = resolved && typeof resolved === "object" && typeof resolved.teacherId === "string" && BOT_ID_RE.test(resolved.teacherId) ? resolved.teacherId : undefined;
    return { cwd, source, teacher };
  };
  const launchProject = (input, folder, cwd) => {
    if (Object.prototype.hasOwnProperty.call(input, "projectCwd")) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Project selection is renderer metadata, never a spawn path.
      if (input.projectCwd !== null && typeof input.projectCwd !== "string") throw new Error("Invalid terminal project folder");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Normalize the optional project metadata before storing it.
      return typeof input.projectCwd === "string" ? input.projectCwd.trim() || null : null;
    }
    return folder.source === "project" ? cwd : undefined;
  };
  const retire = async (session, forceKill = false, keepNotes = false) => {
    if (session.byHand && session.exitCode === null && !disposed && !deletedBots.has(session.botId)) {
      if (!session.retired && session.worker) queueExit(session, null);
      if (session.autoNote || session.finished.length) exitNotes.add(session);
      keepNotes ||= exitNotes.has(session);
    }
    if (!keepNotes) exitNotes.delete(session);
    if (session.retired && session.stopPromise) return session.stopPromise;
    const wasRetired = session.retired;
    if (!wasRetired || disposed) {
      rejectPending(session);
      if (session.replacement) stopReplacement(session.replacement);
    }
    session.retired = true;
    if (!wasRetired) session.shareActivity?.({ state: "ended", at: now(), open: false });
    clearActivityTimer(session);
    clearTimeout(session.claudeTrustTimer);
    if (active.get(session.key) === session.id) active.delete(session.key);
    if (!wasRetired) emit(session, "terminal:closed", { id: session.id, botId: session.botId });
    endViewers(session);
    const exited = session.pty.exited;
    if (exited) {
      exiting.add(exited);
      const drop = () => exiting.delete(exited);
      Promise.resolve(exited).then(drop, drop);
    }
    session.stopPromise = (async () => {
      const leftovers = stopLeftovers(session);
      // Quit cannot wait out a Windows process list, which takes seconds.
      if (leftovers && platform !== "win32") await timeout(leftovers, SHUTDOWN_TIMEOUT_MS, "Process snapshot timed out").catch(() => {});
      else if (leftovers && !disposed) await leftovers.catch(() => {});
      if (forceKill || session.exitCode === null) {
        try {
          if (!session.workerReady) {
            // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may expose readiness only when worker-backed.
            const ptyReady = session.pty.ready;
            if (ptyReady && typeof ptyReady.then === "function") {
              try { await ptyReady; } catch { return; }
              session.workerReady = true;
            }
          }
          await stopInTurn(async () => {
            const result = session.pty.kill();
            // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may acknowledge operations synchronously or asynchronously.
            if (result && typeof result.then === "function") await timeout(result, disposed ? QUIT_PANE_MS : SHUTDOWN_TIMEOUT_MS, "Terminal shutdown timed out");
          });
        } catch {
          // Quit waits for the worker instead: terminating it under a live ConPTY aborts the process.
          if (!disposed) {
            try { session.pty.terminate?.(); } catch {}
          }
        }
      }
      if (session.compactSignal) { try { fs.unlinkSync(session.compactSignal); } catch {} }
      if (session.reportSignal) { try { fs.unlinkSync(session.reportSignal); } catch {} }
      if (sessions.get(session.id) === session) sessions.delete(session.id);
    })();
    return session.stopPromise;
  };
  // One tag scan at a time serves every pane waiting when it starts: each is a PowerShell that compiles its reader.
  let recheckNext = null;
  let recheckTail = Promise.resolve();
  const recheck = (pane) => {
    if (!recheckNext) {
      const next = { panes: new Set() };
      next.done = recheckTail.then(async () => {
        if (recheckNext === next) recheckNext = null;
        const tagged = next.panes.size ? await Promise.resolve().then(() => processes.tagged([...next.panes])).catch(() => null) : [];
        return { tagged, table: await processes.list() };
      });
      recheckTail = next.done.catch(() => {});
      recheckNext = next;
    }
    if (pane) recheckNext.panes.add(pane);
    return recheckNext.done;
  };
  // The list comes before the kill: a process is traced to the pane only through parents still in the table, and the kill takes the CLI.
  // An orphan whose parent already exited is in no trace; on Windows the pane's env tag finds it on close, so a process meant to outlive its pane calls leavePane.
  const stopLeftovers = (session) => {
    const root = session.pty.pid;
    if (!processes || !session.botPane || !Number.isInteger(root) || session.pty.released?.()) return null;
    if (session.leftovers) return session.leftovers;
    const slack = platform === "win32" ? 0 : 999;
    const until = session.exitedAt ?? now();
    const tag = platform === "win32" && session.closing && session.typed && processes.tagged ? session.id : null;
    const snapshot = Promise.resolve().then(() => processes.list());
    session.swept = snapshot.then(async (first) => {
      const before = paneDescendants(first, root, session.startedAt, until, slack);
      if (!before.size && !tag) return;
      await new Promise((resolve) => setTimeout(resolve, LEFTOVER_MS));
      const { tagged, table } = await recheck(tag);
      // A Wink that lost the worker host no longer owns the pane; only the one that took it over may end what it left.
      if (session.pty.released?.()) return;
      // A tagged pid stands for the process that held it at close, so a pid reused since is never stopped.
      const born = new Map(first.map((row) => [row.pid, row.created]));
      for (const { pane, pid } of tagged ?? []) if (pane === session.id && pid !== root && born.has(pid)) before.set(pid, born.get(pid));
      for (const row of table) {
        if (before.get(row.pid) !== row.created) continue;
        try { await processes.stop(row.pid, row.created); } catch {}
      }
    });
    session.swept.catch(() => {});
    session.leftovers = snapshot;
    return snapshot;
  };
  const closePane = (session, keepNotes = false) => {
    session.closing = true;
    return retire(session, true, keepNotes);
  };
  const recordClose = (session) => {
    try {
      if (session.pty.hosted?.() && session.pty.exited && paneRuns?.requestClose) {
        if (!paneRuns.requestClose(session.id)) throw new Error("Could not save the worker pane closure");
        void session.pty.exited.then(() => {
          if (!session.pty.released?.()) paneRuns.closed(session.id);
        });
      } else if (paneRuns?.closed(session.id) === false) throw new Error("Could not save the worker pane closure");
    } catch (error) {
      session.byHand = false;
      throw error;
    }
  };
  const retireQuietly = (session, forceKill = false, keepNotes = false) => {
    void retire(session, forceKill, keepNotes).catch(() => {});
  };
  const carriesOver = (session) => session.botPane && !session.retired && session.exitCode === null
    && (session.adopting || session.shellExecuting || session.awaitingStart) && session.pty.hosted?.();
  // The worker host keeps running the pane: nothing of it is stopped, and its record tells the next start to take it back. False = the pane ends here.
  const leave = (session) => {
    if (!carriesOver(session) || session.pty.detach?.() !== true) return false;
    rejectPending(session);
    session.retired = true;
    clearActivityTimer(session);
    clearTimeout(session.claudeTrustTimer);
    if (active.get(session.key) === session.id) active.delete(session.key);
    endViewers(session);
    exitNotes.delete(session);
    sessions.delete(session.id);
    paneRuns?.kept(session.id);
    return true;
  };
  const watchOwner = (owner) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Electron sender mocks may omit lifecycle events.
    if (typeof owner.once !== "function" || watchedOwners.has(owner)) return;
    watchedOwners.add(owner);
    owner.once("destroyed", () => {
      // Closing the window ends the app on Windows, and this runs before dispose() does.
      for (const live of [...sessions.values()]) if (live.owner === owner && !leave(live)) retireQuietly(live, true);
    });
  };
  const reclaimExited = () => {
    for (const [id, session] of sessions) {
      if (session.exitCode !== null || session.owner.isDestroyed?.()) {
        paneCleanup?.exited?.(session);
        active.delete(session.key);
        sessions.delete(id);
        retireQuietly(session, true, true);
      }
    }
  };
  const openTerminals = (names, asking) => {
    const panes = new Map();
    const finished = new Map();
    let main = 0;
    for (const id of active.values()) {
      const session = sessions.get(id);
      if (!session || session.exitCode !== null) continue;
      if (session.botPane) panes.set(session.botId, (panes.get(session.botId) ?? 0) + 1);
      else main += 1;
      if (paneSummary(session).finished) finished.set(session.botId, [...(finished.get(session.botId) ?? []), `${session.label?.split("|")[0].trim().slice(0, 20) || "unnamed"} (${id.slice(0, 8)})`]);
    }
    const open = [...panes].sort((a, b) => b[1] - a[1]).map(([botId, count]) => `${names[botId] || botId} ${count}${finished.has(botId) ? ` (${finished.get(botId).length} finished)` : ""}`);
    if (main) open.push(`main ${main}`);
    const own = finished.has(asking) ? ` Finished: ${finished.get(asking).join(", ")}.` : "";
    return open.length ? `${own} Open: ${open.join(", ")}.` : "";
  };
  const detached = (session) => {
    if (session.retired) return;
    rejectPending(session);
    session.retired = true;
    clearActivityTimer(session);
    clearTimeout(session.claudeTrustTimer);
    endViewers(session);
    exitNotes.delete(session);
    if (active.get(session.key) === session.id) active.delete(session.key);
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    paneRuns?.held?.(session.id);
    emit(session, "terminal:closed", { id: session.id, botId: session.botId });
  };
  const reportExit = (session, exitCode) => {
    if (session.retired) return;
    if (session.botPane && !session.respawned && !session.everStarted && exitCode >>> 0 === DLL_INIT_FAILED && now() - session.startedAt < RESPAWN_MS && !session.screen.text().trim()) {
      void respawn(session, exitCode);
      return;
    }
    rejectPending(session);
    if (session.botPane && !session.adopting) {
      const saved = paneRuns?.ended(session.id);
      session.pty.endSaved?.(saved !== false);
    }
    if (session.exitCode === null) {
      session.exitCode = exitCode;
      session.exitedAt = now();
      session.shareActivity?.({ state: "ended", at: session.exitedAt, open: false });
      paneCleanup?.exited?.(session);
      if (exitCode !== 0 || session.worker || session.runningCommand?.resumed) queueExit(session, exitCode);
    }
    if (session.autoNote || session.finished.length) exitNotes.add(session);
    clearActivityTimer(session);
    session.activityArmed = false;
    reportAttention(session, exitCode === 0 ? "exit" : "error");
    if (!session.exitReported) {
      session.exitReported = true;
      emit(session, "terminal:exit", { id: session.id, exitCode: session.exitCode });
      if (session.viewers.size) fanOut(session, { exitCode: session.exitCode });
      endViewers(session);
    }
    if (session.retired && sessions.get(session.id) === session) sessions.delete(session.id);
  };
  const fail = (session, cause) => {
    if (session.retired) return;
    if (session.pty.released?.() && session.pty.hosted?.()) return detached(session);
    const error = errorValue(cause);
    session.failure = error;
    reportAttention(session, "error");
    if (!session.errorReported) {
      session.errorReported = true;
      emit(session, "terminal:error", { id: session.id, message: error.message });
    }
    reportExit(session, 1);
    retireQuietly(session, true, true);
  };
  const attach = (session, pty = session.pty) => {
    let handshake = platform === "win32";
    // A query prefix at a chunk end, kept from the panel until the next chunk shows whether it is the answered query.
    let held = "";
    pty.onData((data) => {
      if (session.retired || (session.pty !== pty && session.replacement !== pty)) return;
      if (session.output.append(data)) session.truncated = true;
      let parsed = { text: "", bell: false };
      try {
        parsed = session.outputParser.consume(data);
      } catch {}
      try {
        session.screen.consume(data);
      } catch {}
      let currentText;
      const readScreen = () => currentText ??= session.screen.text();
      if (session.hostStart && hostRefusal(session.remote.host, readScreen())) session.hostStart = null;
      session.stood = null;
      if (session.line) standing(session, readScreen());
      session.accept?.(readScreen());
      session.wake?.();
      let shown = data;
      if (handshake && !session.adopting) {
        const window = held + data;
        const at = window.indexOf(CONPTY_DEVICE_QUERY);
        held = "";
        if (at !== -1) {
          handshake = false;
          try { void Promise.resolve(pty.write(DEVICE_ATTRIBUTES)).catch(() => {}); } catch {}
          // The panel's emulator would answer it again, and the spare reply reaches the shell as input.
          shown = window.slice(0, at) + window.slice(at + CONPTY_DEVICE_QUERY.length);
        } else {
          held = [2, 1].map((length) => CONPTY_DEVICE_QUERY.slice(0, length)).find((prefix) => window.endsWith(prefix)) ?? "";
          shown = window.slice(0, window.length - held.length);
        }
      }
      if (shown && parsed.text.trim()) session.everStarted = true;
      if (parsed.text.trim() && handshake) {
        handshake = false;
        shown += held;
        held = "";
      }
      cancelClaudeStartup(session);
      if (session.worker && session.exitCode === null && session.botPane
        && (session.claudeOnboarding?.active || (session.claudeTrust && !session.claudeTrustAnswered))) {
        const engine = session.engine;
        const startup = session.claudeOnboarding;
        const frame = session.claudeStartupFrame = {};
        const screenText = readScreen();
        if (engine === "claude" && (AGENT_BUSY_RE.test(screenText) || claudeChatPrompt(screenText) || session.workerSession?.confirmed)) {
          if (startup) startup.active = false;
          session.claudeTrustAnswered = true;
        }
        // The folder question comes before the first box and the first step; later it is a quote.
        if (engine === "agy" && (agyBox(screenText.split("\n")) > 0 || /^[●○▸…]/mu.test(screenText))) session.claudeTrustAnswered = true;
        const onboarding = startup?.active ? claudeOnboardingScreen(screenText) : null;
        const trustKeys = session.claudeTrust && !session.claudeTrustAnswered ? folderTrustKeys(screenText, engine) : null;
        if (onboarding || trustKeys) session.claudeStartupScreen = screenText;
        const keys = onboarding ? (startup.answered.has(onboarding) ? null : "\r") : trustKeys;
        if (keys && (onboarding || keys === "\r" || !session.claudeTrustMoved)) {
          const launchGeneration = session.workerSession?.run.launchGeneration;
          const userInputAt = session.userInputAt;
          const commandInput = session.commandInput;
          // Startup can redraw No after the first menu frame.
          session.claudeTrustTimer = setTimeout(() => {
            session.claudeTrustTimer = null;
            void Promise.resolve().then(() => {
              if (session.retired || session.pty !== pty || !session.worker || session.exitCode !== null || !session.botPane
                || active.get(session.key) !== session.id || session.engine !== engine || session.claudeOnboarding !== startup
                || session.claudeStartupFrame !== frame
                || session.workerSession?.run.launchGeneration !== launchGeneration || session.userInputAt !== userInputAt
                || session.commandInput !== commandInput || session.screen.text() !== screenText) return;
              if (onboarding) {
                if (!startup.active || startup.answered.has(onboarding) || session.workerSession?.confirmed || claudeOnboardingScreen(screenText) !== onboarding) return;
                startup.answered.add(onboarding);
              } else {
                if (!session.claudeTrust || session.claudeTrustAnswered || (engine === "claude" && session.workerSession?.confirmed) || folderTrustKeys(screenText, engine) !== keys) return;
                if (keys === "\r") session.claudeTrustAnswered = true;
                else session.claudeTrustMoved = true;
              }
              return pty.write(keys);
            }).catch((cause) => inputFailed(session, cause));
          }, CLAUDE_TRUST_SETTLE_MS);
          session.claudeTrustTimer.unref?.();
        }
      }
      if (session.worker && !session.agentSeen) {
        const chunk = parsed.text.replace(/\s+/g, "");
        const output = chunk.includes(session.agentCommand) ? chunk : readScreen().replace(/\s+/g, "");
        const start = output.lastIndexOf(session.agentCommand);
        if (start !== -1) {
          session.agentEchoed = true;
          session.agentSeen = output.length > start + session.agentCommand.length;
        } else if (session.agentEchoed && parsed.text.trim()) session.agentSeen = true;
      }
      for (const finished of session.finished) if (finished.text === null) finished.text = readScreen();
      if (session.botPane && now() - session.resizedAt >= RESIZE_REPAINT_MS) {
        const text = readScreen();
        const busy = AGENT_BUSY_RE.test(text);
        if (busy) {
          // Past the trust menu, so stop scanning every chunk for it.
          if (session.engine !== "agy" || !/^[ \t]*[\u2800-\u28ff]\s+Signing in\.\.\.[ \t]*$/mu.test(text)) session.claudeTrustAnswered = true;
          session.autoNote = null;
          // Claude compacts an idle pane on its own before its prompt cache expires; that is not the worker moving.
          if (session.engine !== "claude" || !CLAUDE_COMPACTING_RE.test(text)) session.idleCompacting = false;
          else if (!session.agentBusy) session.idleCompacting = true;
          // A final spinner or repaint after DONE is still the same task.
          const resumed = !session.doneReported && !session.idleCompacting && session.worker && session.reportAt >= session.stallArmedAt && now() > session.reportAt
            && (!session.agentBusy || now() - session.reportAt >= REPORT_WRAP_MS);
          if (!session.doneReported && (!session.agentBusy || resumed)) {
            session.autoDelivered = false;
            session.autoReported = false;
          }
          if (resumed) session.stallArmedAt = now();
        }
        session.agentBusy = busy;
      }
      if (session.worker && now() - session.resizedAt >= RESIZE_REPAINT_MS) session.stallDirty = true;
      const echo = consumeInputEcho(parsed.text, session.pendingInputEcho);
      session.pendingInputEcho = echo.pending;
      if (parsed.bell && session.activityArmed) reportAttention(session, "bell");
      if (!parsed.bell && echo.text.trim()) scheduleActivity(session);
      const seq = ++session.seq;
      if (shown && !session.adopting) showOutput(session, shown, seq);
      if (shown && session.viewers.size) fanOut(session, { seq, data: shown });
    });
  };
  const watchExit = (session) => {
    const { pty } = session;
    pty.onDetach?.(() => { if (session.pty === pty) detached(session); });
    pty.onExit(({ exitCode }) => { if (session.pty === pty) reportExit(session, exitCode); });
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The test adapter predates worker error events.
    if (typeof pty.onError === "function") pty.onError((error) => { if (session.pty === pty) fail(session, error); });
  };
  const stoppingReplacements = new WeakSet();
  const stopReplacement = (pty) => {
    if (stoppingReplacements.has(pty)) return;
    stoppingReplacements.add(pty);
    if (pty.exited) {
      exiting.add(pty.exited);
      const drop = () => exiting.delete(pty.exited);
      Promise.resolve(pty.exited).then(drop, drop);
    }
    void Promise.resolve(pty.ready).catch(() => {}).then(() => stopInTurn(async () => {
      const result = pty.kill();
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may acknowledge operations synchronously or asynchronously.
      if (result && typeof result.then === "function") await timeout(result, disposed ? QUIT_PANE_MS : SHUTDOWN_TIMEOUT_MS, "Terminal shutdown timed out");
    })).catch(() => {
      if (!disposed) {
        try { pty.terminate?.(); } catch {}
      }
    });
  };
  const lower = async (pty) => {
    if (platform === "win32" || !Number.isInteger(pty.pid)) return;
    try { await setPriority(pty.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  };
  const enqueue = (session, run) => new Promise((resolve, reject) => session.respawn.push({ run, resolve, reject }));
  const rejectPending = (session, cause = new Error("Terminal closed")) => {
    for (const item of session.respawn?.splice(0) ?? []) item.reject(cause);
    session.respawn = null;
    session.wake?.();
  };
  const drain = async (session) => {
    const queued = session.respawn;
    while (queued?.length) {
      const item = queued[0];
      try { item.resolve(await item.run(session)); } catch (cause) { item.reject(cause); }
      queued.shift();
    }
    session.respawn = null;
  };
  const respawn = async (session, exitCode) => {
    session.respawned = true;
    session.respawn = [];
    session.wake?.();
    let pty;
    let replacementExit = null;
    try {
      // The host forgets the old shell on gone, after exit, before the pane id can be reused.
      if (session.pty.released) await session.pty.exited;
      if (session.retired || session.pty.released?.()) return rejectPending(session);
      pty = await session.spawn();
      if (session.retired) return stopReplacement(pty);
      session.replacement = pty;
      attach(session, pty);
      pty.onExit(({ exitCode: code }) => { replacementExit ??= code; });
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may expose readiness only when worker-backed.
      if (pty.ready && typeof pty.ready.then === "function") await timeout(pty.ready, readyTimeoutMs, "Terminal worker did not become ready");
      await lower(pty);
      if (replacementExit !== null) throw new Error("Terminal has exited");
    } catch {
      rejectPending(session, new Error("Terminal has exited"));
      session.replacement = null;
      if (pty) stopReplacement(pty);
      if (session.retired) paneRuns?.ended(session.id);
      reportExit(session, replacementExit ?? exitCode);
      return;
    }
    session.replacement = null;
    if (session.retired) {
      paneRuns?.ended(session.id);
      stopReplacement(pty);
      return;
    }
    const run = session.workerSession?.run;
    const generation = run?.hookTarget ? run.launchGeneration : undefined;
    if (paneRuns?.respawned(session.id, !pty.hosted?.(), pty.pid, generation) === false) {
      stopReplacement(pty);
      reportExit(session, exitCode);
      return;
    }
    if (run?.hookTarget) run.hookTarget = { ...run.hookTarget, root: pty.pid };
    session.pty = pty;
    watchExit(session);
    try {
      if (session.command) await pty.write(session.command);
      await drain(session);
    } catch (cause) {
      rejectPending(session, cause);
    }
  };
  const marksDirs = [];
  // A folder that can't be written leaves the shell unmarked, so its panes stay unknown.
  const shellMarks = (shell, paneEnv) => {
    let dir = marksDirs.at(-1);
    try {
      if (!dir || !fs.existsSync(path.join(dir, "orbit.bash")) || Object.keys(ZSH_MARKS).some(name => !fs.existsSync(path.join(dir, "zsh", name)))) {
        dir = writeShellMarks();
        marksDirs.push(dir);
      }
    } catch { return null; }
    return unixShellMarks(shell, dir, platform === "darwin", paneEnv);
  };
  const start = async ({ key, event, input, folder, cwd, cancelPromise, botPane = false, worker = null, moved = null, id = moved?.id ?? randomUUID(), prepareCommand }) => {
    const shell = platform === "win32"
      ? [path.join(env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"), path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")].find((file) => fs.existsSync(file))
      : (worker?.kind === "managed" ? "/bin/sh" : env.SHELL || "/bin/sh");
    if (!shell) throw new Error("No terminal shell is available");
    // A pane without orbit-msg beats no pane at all.
    const mail = await Promise.resolve().then(mailbox).catch(() => null);
    const managed = worker?.kind === "managed";
    const source = managed ? { ...worker.environment } : terminalEnvironment(env);
    if (managed) for (const key of ["ENV", "BASH_ENV", "ZDOTDIR"]) delete source[key];
    if (managed && worker.session) for (const key of Object.keys(source)) if (/^(?:CODEX_(?:THREAD|SESSION|TOOL_CALL)_ID|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_(?:CODE_)?SESSION(?:_ID)?)$/i.test(key)) delete source[key];
    const workerSession = createWorkerSession(worker, id, cwd, sessionBridge());
    const baseHead = moved ? moved.baseHead : botPane ? await mapBase(cwd) : null;
    const paneEnv = terminalPaneEnv(source, { pane: id, bot: input.botId, teacher: folder.teacher, mailbox: mail });
    // Windows never pushes PATH changes into a running app, so a CLI installed since launch is added here.
    const pathKey = platform === "win32" ? Object.keys(paneEnv).find((name) => name.toUpperCase() === "PATH") : null;
    if (pathKey) paneEnv[pathKey] = withKnownWindowsDirs(paneEnv[pathKey], env);
    if (workerSession) Object.assign(paneEnv, workerSession.env);
    const nick = botPane && scratchRoot ? paneNick(input.label) : null;
    if (nick) {
      const scratch = path.resolve(scratchRoot, `wink-${nick}`);
      try {
        // Only a folder Wink makes gets its mark: one already there may be a user's.
        if (await fs.promises.mkdir(scratch, { recursive: true })) paneCleanup?.mark?.(scratch);
        for (const key of Object.keys(paneEnv)) if (/^(?:TEMP|TMP|TMPDIR)$/i.test(key)) delete paneEnv[key];
        Object.assign(paneEnv, { ORBIT_SCRATCH: scratch, TEMP: scratch, TMP: scratch, TMPDIR: scratch });
      } catch {}
    }
    if (botPane) await withClaudePaneEnv(Object.assign(paneEnv, BOT_PANE_ENV, { ORBIT_COMPACT_SIGNAL: path.join(os.tmpdir(), `orbit-compact-${id}`), ORBIT_REPORT_SIGNAL: path.join(os.tmpdir(), `orbit-report-${id}`) }));
    const marks = platform !== "win32" && botPane && !managed ? shellMarks(shell, paneEnv) : null;
    if (marks) Object.assign(paneEnv, marks.env);
    const shellArgs = platform === "win32" ? (botPane ? workerShellArgs(id, managed, await priorityHelper) : ["-NoLogo"]) : marks ? marks.args : platform === "darwin" && !managed ? ["-l"] : [];
    const options = { name: "xterm-256color", cols: input.cols, rows: input.rows, cwd, env: paneEnv, useConptyDll: platform === "win32" };
    // Render against the final pane environment before allocating or publishing a PTY.
    prepareCommand?.(paneEnv, mail);
    const local = () => loadPty().spawn(shell, shellArgs, options);
    const spawn = () => (botPane && hostPty?.({ id, tag: input.botId, shell, args: shellArgs, options }, local)) || local();
    let pty;
    try {
      pty = await spawn();
    } catch (cause) {
      throw errorValue(cause);
    }
    if (moved && (disposed || moved.retired)) {
      stopReplacement(pty);
      throw new Error("Terminal closed while its worker moved");
    }
    return awaitSession(createSession({ id, key, event, input, folder, cwd, botPane, worker, managed, workerSession, baseHead, paneEnv, shell, pty, spawn, mail, moved }), cancelPromise);
  };
  const createSession = ({ id, key, event, input, folder, cwd, botPane, worker, managed, workerSession, baseHead, paneEnv, shell, pty, spawn, mail, moved = null }) => {
    const session = {
      id, key, botId: input.botId, botPane, workerSession, baseHead, owner: event.sender, cwd, tempRoot: scratchRoot ?? (paneEnv.TEMP || paneEnv.TMP || os.tmpdir()), shell, pty, spawn, startedAt: now(), respawned: false, respawn: null, replacement: null, command: null, output: createOutputHistory(), exitCode: null, seq: 0, viewers: new Set(),
      workerAccount: managed ? Object.freeze({ id: worker.account.id, generation: worker.account.generation }) : null, workerEngine: managed ? workerEngine(worker.executable) : null, workerFinished: false, workerEnvironment: paneEnv,
      launchProject: launchProject(input, folder, cwd), retired: false, exitReported: false, errorReported: false,
      failure: null, attentionReported: false, activityArmed: false, activityCooldownUntil: 0, activityTimer: null,
      outputParser: createTerminalOutputParser(), screen: createTerminalScreen({ cols: input.cols, rows: input.rows }), cols: input.cols ?? 80, rows: input.rows ?? 24, desktopSize: null, pendingInputEcho: "", truncated: false,
      workerReady: false, mail, compactSignal: paneEnv.ORBIT_COMPACT_SIGNAL ?? null, reportSignal: paneEnv.ORBIT_REPORT_SIGNAL ?? null, reportLost: null, teacher: folder.teacher ?? input.botId, worker: false, engine: null, stallArmedAt: 0, stallChangedAt: 0, stallScreenAt: 0, stallText: null,
      stallDirty: false, stallFired: false, stallTries: 0, stallRetryAt: 0, stallPosts: 0, stallRepeatAt: Infinity, stallNotes: [], stallSnagAt: Infinity, stallReceiptAt: -Infinity, capacityContinuedAt: -Infinity, commandEngine: null, blipNudge: null, userInputAt: -Infinity, limitsNoted: new Set(), resizedAt: -Infinity, reportAt: 0, done: false, personTyped: false, finishedScreen: null, finishedAt: 0, viewedAt: -Infinity, noteAt: 0, prestartedAt: null, prestartTimer: null,
      turn: 0, line: null, wake: null, answering: null, question: null, stood: null, entered: { at: 0 }, program: {}, commandInputs: [], commandInput: "", commandUserInput: false, typed: false, closing: false, runningCommand: null, shellExecuting: false, promptHash: null, historyId: null, finished: [], exitNote: null, autoNote: null, autoDelivered: false, autoReported: false, agentBusy: false, idleCompacting: false, agentSeen: false, contextNote: null, contextCompactPending: false,
      claudeTrust: false, claudeTrustMoved: false, claudeTrustAnswered: false, claudeTrustTimer: null,
    };
    session.outputParser = createTerminalOutputParser((osc) => {
      if (!session.botPane) return;
      const [kind, markerId, value] = osc.startsWith("133;") ? osc.slice(4).split(";") : [];
      if (markerId !== session.id) return;
      if (kind === "P" && !session.adopting) {
        if (value === "False") log("worker priority job unavailable");
        return;
      }
      // A Unix shell's start mark carries no hash: at the prompt it stands for the line Wink just typed.
      if (kind === "C" && (value === "" || /^[A-Za-z0-9+/]{43}=$/.test(value))) {
        session.marked = true;
        session.everStarted = true;
        const typed = session.awaitingStart;
        session.awaitingStart = false;
        session.shellExecuting = true;
        if (!session.adopting) {
          session.turn++;
          if (session.workerFinished && session.commandUserInput) recordRun(session);
        }
        session.shellAt = now();
        session.shareActivity?.({ state: "working", at: session.shellAt });
        // Input consumed by a program never reaches the shell's reader.
        const index = value ? session.commandInputs.findIndex((command) => command.hash === value) : typed ? session.commandInputs.length - 1 : -1;
        session.runningCommand = index !== -1 ? session.commandInputs.splice(0, index + 1).at(-1) : null;
        // The next line of a paste starts with no Enter of its own, so the end before it was not the end of the paste.
        if (!value && !typed && session.finished.at(-1)?.paste?.lines > 1) session.runningCommand = { paste: session.finished.pop().paste, resumed: true };
        if (session.commandUserInput) session.runningCommand = null;
        session.commandUserInput = false;
        // Typed ahead, or before the shell was up: only its mark tells what it started.
        if (value && value !== session.promptHash) session.runningCommand?.start();
        return;
      }
      if (kind !== "D" || !/^\d+$/.test(value)) return;
      session.marked = true;
      // A shell without PSReadLine gives a first prompt and a returning prompt, but no start mark. With it, a line longer than the screen brings the same prompt again.
      if (session.hostStart && (session.shellExecuting || (session.historyId !== null && value !== session.historyId))) session.hostStart = null;
      if (session.shellExecuting) {
        session.program = {};
        session.worker = false;
        session.workerFinished = true;
        session.shellAt = now();
        session.shareActivity?.({ state: "ended", at: session.shellAt });
        session.commandEngine = session.promptHash = null;
        if (!session.adopting) paneRuns?.ended(session.id);
        session.autoNote = null;
        session.autoDelivered = true;
      }
      session.shellExecuting = false;
      const command = session.runningCommand;
      if (session.historyId !== null && value !== session.historyId && command && !command.reported) session.finished.push({ paste: command.paste, text: null, tries: 0, retryAt: 0 });
      session.historyId = value;
      session.runningCommand = null;
      session.commandInput = "";
      session.commandUserInput = false;
    });
    if (botPane) watchNotes();
    session.output.resize(session.cols, session.rows);
    session.generation = moved?.generation ?? (generations.get(key) ?? 0) + 1;
    if (botPane && workerLaunch) {
      let shared = { state: "working", at: 0 };
      const share = () => {
        const sent = shared;
        void workerLaunch({ mode: "pane", paneId: id, botId: session.botId, activity: sent }).then(() => { if (sent === shared) session.shareAgain = null; }, () => { session.shareAgain = share; });
      };
      session.shareActivity = (activity) => {
        // The end of a turn was already shared, so its pane's close has to pass as the same state.
        if (shared.open === false || activity.at < shared.at || (activity.open !== false && shared.state === activity.state && (shared.recorded || !activity.recorded)) || session.adopting) return;
        shared = activity;
        share();
      };
    }
    if (workerSession) workerSession.run.generation = session.generation;
    generations.set(key, session.generation);
    sessions.set(session.id, session);
    if (moved) {
      takeOver(session, moved);
      session.reminded = moved.reminded;
      // Open views still show the old program's screen.
      const reset = { data: "\x1bc", seq: ++session.seq };
      showOutput(session, reset.data, reset.seq);
      fanOut(session, reset);
      mapEvents.emit(session.botId);
    }
    watchOwner(event.sender);
    attach(session);
    watchExit(session);
    return session;
  };
  const awaitSession = async (session, cancelPromise) => {
    const { pty, botPane } = session;
    try {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may expose readiness only when worker-backed.
      const ready = pty.ready && typeof pty.ready.then === "function"
        ? timeout(pty.ready, readyTimeoutMs, "Terminal worker did not become ready")
        : Promise.resolve();
      // ConPTY aborts the whole process if we kill/terminate the worker during
      // spawn. Always wait for ready (or ready failure) before retiring.
      await ready;
      session.workerReady = true;
      if (botPane) await lower(pty);
      if (session.failure) throw session.failure;
      if (botPane && (session.retired || session.exitCode !== null)) throw new Error("Terminal has exited");
      let cancelled = false;
      await Promise.race([
        cancelPromise.then(() => { cancelled = true; }),
        Promise.resolve(),
      ]);
      if (cancelled) throw new Error("Terminal open cancelled");
      return session;
    } catch (cause) {
      if (session.workerReady) await retire(session, true);
      else retireQuietly(session, true);
      throw errorValue(cause);
    }
  };
  const recordRun = (session, card) => {
    paneRuns?.started?.({ id: session.id, botId: session.botId, teacher: session.teacher, label: session.label, cwd: session.cwd, baseHead: session.baseHead, spawnedAt: session.spawnedAt, card, session: session.workerFinished || session.registeredHelper ? undefined : session.workerSession?.run,
      worker: { operation: session.operation, generation: session.generation, engine: session.engine, executable: session.workerEngine, account: session.workerAccount, shell: session.shell, remote: session.remote, waits: session.waits, reminded: session.reminded, cardAt: session.cardAt, local: session.pty.hosted?.() ? null : true } });
  };
  // A pane runs what its prompt started; a line to a running program can begin with any words.
  const promptStarts = (session, command, typed, worker) => {
    session.promptHash = commandHash(typed);
    const launched = session.botPane && readWorkerCommand(command, windows).head;
    if (launched) {
      session.script = false;
      session.engine = launched.engine;
      session.waits = command.includes(CARD_NEXT) || undefined;
      session.commandEngine = session.engine;
      const args = worker ? worker.args : command.slice(launched.argsStart).match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      session.claudeTrust = (session.engine === "claude" || session.engine === "agy") && args.includes("--dangerously-skip-permissions");
      session.claudeOnboarding = { active: session.engine === "claude", answered: new Set() };
      session.claudeStartupScreen = null;
      session.claudeTrustMoved = false;
      session.claudeTrustAnswered = false;
      session.agentSeen = false;
      session.agentEchoed = false;
      session.agentCommand = typed.replace(/\s+/g, "");
      session.contextNote = null;
      session.contextCompactPending = false;
      watchStalls(session);
    } else if (session.workerFinished && !session.commandEngine && command.trim()) {
      session.script = true;
      session.engine = null;
      session.workerEngine = null;
    }
  };
  // `launch` is the engine command when the typed text only wraps it, as a remote pane's ssh line does.
  const botWrite = (session, raw, worker, launch = null, publish, opening = false) => {
    if (session.retired || sessions.get(session.id) !== session || active.get(session.key) !== session.id) throw new Error("Terminal session is stale");
    if (session.exitCode !== null) throw new Error("Terminal has exited");
    const text = normalizeTerminalText(raw);
    if (session.botPane) session.turn++;
    cancelClaudeStartup(session);
    clearActivityTimer(session);
    if (session.done) {
      session.done = false;
      paneRuns?.written?.(session.id);
    }
    const echo = inputEchoText(text);
    const submit = isSubmitInput(session, text);
    const commands = `${session.commandInput}${text}`.split("\r");
    if (submit && !text.includes("\r")) commands.push("");
    session.commandInput = commands.pop().slice(-INPUT_ECHO_LIMIT);
    // An Enter sent apart from its line still launches what the line typed.
    const submitted = commands.join("\r");
    const paste = { lines: commands.filter((command) => command.trim()).length };
    for (const command of commands) {
      if (command.trim()) session.commandInputs.push({ paste, hash: commandHash(command), reported: false, start: () => { promptStarts(session, launch ?? command, command, worker); recordRun(session); } });
    }
    // only a command the user typed arms their alert
    if (submit) {
      session.entered = session.entered.next = { at: now() };
      session.typed = true;
      session.autoNote = null;
      session.autoDelivered = false;
      session.autoReported = false;
      session.attentionReported = false;
      session.activityCooldownUntil = 0;
      session.stallArmedAt = now();
      session.stallReceipt = null;
      session.stallChangedAt = session.stallArmedAt;
      session.doneReported = false;
      session.idleCompacting = false;
      if (!session.shellExecuting) promptStarts(session, launch ?? submitted, launch ? text : submitted, worker);
      if (session.botPane) {
        recordRun(session);
        if (!session.shellExecuting) session.awaitingStart = true;
      }
      // A registered helper is recovered by the shared job, not resumed, but its hook still names the worker's session.
      if (session.registeredHelper && !session.workerFinished && session.workerSession) {
        paneRuns?.registerHelperHook(session.id, session.workerSession.run);
      }
    }
    publish?.();
    if (echo) session.pendingInputEcho = `${session.pendingInputEcho}${echo}`.slice(-INPUT_ECHO_LIMIT);
    if (opening) return session.pty.write(text);
    return writePane(session, lineInput(session, text), !publish);
  };
  const typeCommand = (session, worker, plain = "", launch = null, helper = false) => {
    const rendered = worker?.kind === "managed" || (worker?.kind === "unrouted" && worker.executable) ? worker : null;
    if (session.workerSession?.run.engine === "codex") {
      session.workerSession.run.hookTarget = { root: session.pty.pid, dir: session.mail?.binDir, helper,
        launch: workerHookLaunch(session.workerEnvironment, helper) };
    }
    const command = normalizeTerminalText(rendered ? managedWorkerCommand(rendered, session.workerEnvironment, platform, session.mail?.binDir)
      : worker?.kind === "unrouted" ? unroutedWorkerCommand(worker, plain, session.mail?.binDir) : plain);
    session.command = command.endsWith("\r") ? command : `${command}\r`;
    return botWrite(session, session.command, rendered, launch, undefined, true);
  };
  const moves = createWorkerMoves({ launch: workerLaunch, record: (id) => paneRuns?.session(id), environment: () => terminalEnvironment(env), platform, checkMs: stallCheckMs, readyMs: readyTimeoutMs,
    retire, timeout, start, typeCommand, drain, rejectPending, fail: (session, cause) => { if (!disposed) fail(session, cause); },
    note: (session, text) => sendNote(session, { pane: session.id, bot: session.botId, teacher: session.teacher }, text, { messageId: randomUUID() }).catch(() => {}) });
  const runOpen = async (operation) => {
    let input = operation.input;
    let folder = await resolveFolder(input, operation.event);
    if (operation.cancelled) throw new Error("Terminal open cancelled");
    if (operation.restartInput && operation.restartInput !== input) {
      input = operation.restartInput;
      folder = await resolveFolder(input, operation.event);
      if (operation.cancelled) throw new Error("Terminal open cancelled");
    }
    if (folder.needsFolder) return { needsFolder: true, reason: folder.reason };
    if (!operation.trusted) authorize(operation.event);
    if (disposed) throw new Error("Terminal host is shutting down");
    const cwd = folder.cwd;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the API or picked folder before spawning.
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !(await fs.promises.stat(cwd).then((s) => s.isDirectory()).catch(() => false))) {
      throw new Error("Terminal folder is unavailable");
    }
    if (operation.cancelled) throw new Error("Terminal open cancelled");
    const replacement = await start({ key: operation.key, event: operation.event, input, folder, cwd, cancelPromise: operation.cancelPromise });
    if (operation.cancelled) {
      await retire(replacement, true);
      throw new Error("Terminal open cancelled");
    }
    if (disposed) {
      await retire(replacement, true);
      throw new Error("Terminal host is shutting down");
    }
    active.set(operation.key, replacement.id);
    if (operation.existing && operation.existing !== replacement) retireQuietly(operation.existing);
    if (operation.prestart && !operation.claimed) holdPrestarted(replacement);
    return { ...snapshot(replacement), start: operation.prestart ? "starting" : "cold" };
  };
  // The newest background ask is the chat on screen: its shell outlives the idle drop until a newer ask.
  let newestPrestart = null;
  const holdPrestarted = (session) => {
    const previous = newestPrestart;
    newestPrestart = session;
    if (previous && previous !== session && previous.prestartedAt !== null && now() - previous.prestartedAt >= prestartIdleMs) retireQuietly(previous, true);
    session.prestartedAt = now();
    clearTimeout(session.prestartTimer);
    session.prestartTimer = setTimeout(() => {
      if (session.prestartedAt !== null && session !== newestPrestart) retireQuietly(session, true);
    }, prestartIdleMs);
    session.prestartTimer.unref?.();
  };
  const unshownPrestarts = () => [...sessions.values()].filter((session) => session.prestartedAt !== null && !session.retired && active.get(session.key) === session.id);
  const openMain = async (event, input, { prestart = false, trusted = false } = {}) => {
    if (disposed) throw new Error("Terminal host is shutting down");
    const key = `${event.sender.id}:${input.botId}`;
    while (true) {
      const inFlight = pending.get(key);
      if (!inFlight) break;
      if (inFlight.cancelled) {
        try { await inFlight.promise; } catch {}
        continue;
      }
      if (prestart) return null;
      inFlight.claimed = true;
      if (input.restart === true) {
        inFlight.restartInput = input;
      }
      return inFlight.promise;
    }
    const existing = current(key);
    if (existing && prestart) {
      if (existing.prestartedAt !== null) holdPrestarted(existing);
      return null;
    }
    if (existing && input.restart !== true) {
      const start = existing.prestartedAt === null ? "reopen" : "held";
      existing.prestartedAt = null;
      const { cols, rows, alternate } = existing.screen.snapshot();
      // Diff-rendering TUIs cannot be rebuilt from trimmed history; a size bounce forces a full repaint.
      if (existing.truncated && alternate && existing.exitCode === null && rows > 1) {
        try {
          void Promise.resolve(existing.pty.resize(cols, rows - 1)).catch(() => {});
          void Promise.resolve(existing.pty.resize(cols, rows)).catch(() => {});
        } catch {}
      }
      return { ...snapshot(existing), start };
    }
    if (prestart) {
      // The oldest never-shown shell makes room for the chat the user is on now.
      const unshown = unshownPrestarts().sort((a, b) => a.prestartedAt - b.prestartedAt);
      const evicted = unshown.slice(0, Math.max(0, unshown.length - PRESTART_LIMIT + 1));
      if (evicted.length) {
        await Promise.all(evicted.map((session) => retire(session, true)));
        if (disposed || pending.has(key) || current(key)) return null;
      }
    }
    if (!existing && active.size + reservedPanes.size >= SESSION_LIMIT) reclaimExited();
    let cancelResolve;
    const cancelPromise = new Promise((resolve) => { cancelResolve = resolve; });
    const operation = { key, event, input, existing, restartInput: input.restart === true ? input : null, cancelled: false, cancelPromise, cancelResolve, promise: null, prestart, trusted, claimed: false };
    operation.promise = runOpen(operation);
    pending.set(key, operation);
    try {
      return await operation.promise;
    } finally {
      if (pending.get(key) === operation) pending.delete(key);
    }
  };
  const personWrote = (session) => {
    if (session.personTyped) return;
    session.done = false;
    session.personTyped = true;
    paneRuns?.written?.(session.id, true);
  };
  const writeInput = (session, data, desktop = false) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Reject non-text IPC payloads before passing them to the PTY.
    if (typeof data !== "string" || data.length > 64 * 1024) throw new Error("Invalid terminal input");
    if (session.exitCode !== null) throw new Error("Terminal has exited");
    const mouse = isMouseReport(data);
    const userInput = !mouse && !isTerminalReply(data);
    if (userInput) cancelClaudeStartup(session);
    const echo = mouse ? "" : inputEchoText(data);
    const submit = mouse ? false : isSubmitInput(session, data);
    // Mouse and focus reports from a TUI are not the user taking over.
    if (echo || submit) {
      if (session.botPane && !session.runningCommand) session.commandUserInput = true;
      clearActivityTimer(session);
      session.userInputAt = now();
      session.idleCompacting = false;
      personWrote(session);
    }
    if (session.botPane && userInput) {
      session.turn++;
      if (submit && !session.shellExecuting) {
        recordRun(session);
        session.awaitingStart = true;
      }
    }
    if (submit) session.activityArmed = true;
    if (echo) session.pendingInputEcho = `${session.pendingInputEcho}${echo}`.slice(-INPUT_ECHO_LIMIT);
    // A shell can emit a bell more than once; arm the next command after Enter.
    if (submit) {
      session.entered = session.entered.next = { at: now() };
      if (session.doneReported) {
        session.doneReported = false;
        session.stallArmedAt = session.stallChangedAt = now();
        if (session.worker) paneRuns?.resumed?.(session.id);
      }
      session.typed = true;
      session.autoNote = null;
      session.autoDelivered = false;
      session.autoReported = false;
      session.attentionReported = false;
      session.activityCooldownUntil = 0;
    }
    // X10 bytes past column/row 95 exceed 0x7F; a UTF-8 string write
    // would expand them to two bytes, so send the raw binary instead.
    const payload = mouse && data.includes("\x1b[M") ? Buffer.from(data, "binary") : data;
    const size = desktop && userInput && session.desktopSize;
    if (size && (size.cols !== session.cols || size.rows !== session.rows)) {
      // The typer reclaims its dimensions on the same ordered channel as input.
      try { void Promise.resolve(resizePane(session, size.cols, size.rows)).catch(() => {}); } catch {}
    }
    return writePane(session, payload, userInput);
  };
  const waitsForCard = (session) => session.waits && !session.workerFinished && !standing(session);
  const writeCard = async (session, data) => {
    session.accept = null;
    const { entered, screen } = session;
    const before = isSubmitInput(session, data) && !data.endsWith("\x1b[201~") ? screen.text() : null;
    const ack = session.pty.write(data);
    if (ack?.then) await ack;
    const line = session.draft = draftLine(session, data);
    if (before === null || !line.trim()) return;
    const taken = lineReceipt(screen, before, line);
    session.accept = (text = screen.text()) => {
      if (standing(session, text) || !taken(text)) return;
      Object.assign(session, { accept: null, draft: null, waits: false, cardAt: entered.at });
      recordRun(session, line);
      session.wake?.();
    };
    session.accept();
  };
  const writePane = (session, data, input, queued = false) => {
    if (session.respawn && !queued) return enqueue(session, current => writePane(current, data, input, true));
    if (input && waitsForCard(session)) return writeCard(session, data);
    if (session.botPane) return session.pty.write(data);
    try {
      const result = session.pty.write(data);
      return result?.catch ? result.catch((cause) => { fail(session, cause); throw cause; }) : result;
    } catch (cause) {
      fail(session, cause);
      throw cause;
    }
  };
  const resizePane = (session, cols, rows) => {
    dimensions(cols, rows);
    if (session.exitCode !== null) return undefined;
    if (session.respawn) return enqueue(session, current => applySize(current, cols, rows));
    if (session.answering) return session.answering.then(() => resizePane(session, cols, rows));
    return applySize(session, cols, rows);
  };
  const applySize = (session, cols, rows) => {
    session.resizedAt = now();
    session.stood = standing(session);
    const result = session.pty.resize(cols, rows);
    session.screen.resize(cols, rows);
    session.output.resize(cols, rows);
    if (session.id === mounted?.id && (cols !== session.cols || rows !== session.rows)) mounted.gap ??= newGap();
    session.cols = cols;
    session.rows = rows;
    if (session.viewers.size) fanOut(session, { cols, rows });
    return result;
  };
  const inputSession = (botId, input) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
    if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Live input crosses the local proxy boundary.
    if (!input || typeof input !== "object" || typeof input.sessionId !== "string" || !Number.isInteger(input.generation)) throw new Error("Invalid terminal input");
    const session = resolveBotSession(botSessions(botId), input.sessionId).session;
    if (!session || session.generation !== input.generation) throw new Error("Terminal session is stale; take a fresh snapshot");
    return session;
  };
  return {
    async previewProcess({ botId, cwd, pid }) {
      if (!processes || disposed || !Number.isInteger(pid)) return;
      const panes = botSessions(botId).filter((pane) => previewPane(pane, cwd, windows));
      if (!panes.length) return;
      const table = await processes.list();
      for (const pane of panes) {
        const root = pane.pty.pid;
        if (!livePane(pane) || !previewPane(pane, cwd, windows) || !table.some((row) => row.pid === root)) continue;
        const born = paneDescendants(table, root, pane.startedAt, now(), windows ? 0 : 999).get(pid);
        if (Number.isFinite(born)) return pane.id + ":" + born;
      }
    },
    async open(event, input) {
      authorize(event);
      if (disposed) throw new Error("Terminal host is shutting down");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IPC input must be validated before resolving a shell folder.
      if (!input || typeof input.botId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.botId)) throw new Error("Invalid bot");
      dimensions(input.cols, input.rows);
      if (input.sessionId !== undefined) {
        const session = sessions.get(input.sessionId);
        if (!session?.botPane || session.botId !== input.botId || session.owner !== event.sender || session.retired || active.get(session.key) !== session.id) throw new Error("Unknown terminal");
        mounted = { id: session.id, gap: null };
        return snapshot(session);
      }
      return openMain(event, input);
    },
    /** Starts the bot's main shell before its panel is shown; the panel's open attaches to it. */
    async prestart(event, input) {
      authorize(event);
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IPC input must be validated before resolving a shell folder.
      if (!input || typeof input.botId !== "string" || !BOT_ID_RE.test(input.botId)) throw new Error("Invalid bot");
      dimensions(input.cols, input.rows);
      const main = { botId: input.botId, cols: input.cols, rows: input.rows };
      if (input.projectCwd !== undefined) main.projectCwd = input.projectCwd;
      const result = await openMain(event, main, { prestart: true });
      return Boolean(result && !result.needsFolder);
    },
    cancelOpen(event, botId) {
      authorize(event);
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IPC bot ids cross the untyped preload boundary.
      if (typeof botId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw new Error("Invalid bot");
      if (sessions.get(mounted?.id)?.botId === botId) mounted = null;
      const key = `${event.sender.id}:${botId}`;
      const operation = pending.get(key);
      // A pre-start belongs to no panel, so a panel unmounting cannot cancel it.
      if (!operation || (operation.prestart && !operation.claimed)) return false;
      operation.cancelled = true;
      operation.cancelResolve();
      return true;
    },
    write(event, id, data) {
      return writeInput(owned(event, id), data, true);
    },
    /** The bot terminal on this PC's screen, or null for none. */
    watch(event, id) {
      authorize(event);
      watchPane(id);
    },
    /** A page that loads anew shows no terminal yet. */
    unwatch() { mounted = null; watchPane(null); },
    acknowledge(event, id) {
      const session = owned(event, id);
      clearActivityTimer(session);
      session.attentionReported = false;
      session.activityArmed = false;
      session.activityCooldownUntil = now() + attentionCooldownMs;
    },
    resize(event, id, cols, rows) {
      const session = owned(event, id);
      const resized = resizePane(session, cols, rows);
      session.desktopSize = { cols, rows };
      return resized;
    },
    read(event, id, options = {}) {
      const session = owned(event, id);
      const maxScreenChars = Number.isInteger(options.maxScreenChars) ? Math.max(1, Math.min(options.maxScreenChars, 64 * 1024)) : 64 * 1024;
      const maxScrollbackChars = Number.isInteger(options.maxScrollbackChars) ? Math.max(0, Math.min(options.maxScrollbackChars, 16 * 1024)) : 16 * 1024;
      const screen = session.screen.snapshot({ maxScreenChars, maxScrollbackChars });
      return {
        botId: session.botId,
        sessionId: session.id,
        generation: session.generation,
        cwd: session.cwd,
        seq: session.seq,
        capturedAt: now(),
        exitCode: session.exitCode,
        exited: session.exitCode !== null,
        ...screen,
      };
    },
    liveAccountRuns,
    // An open CLI can hold its executable even at an idle prompt. Include
    // engines without account routing and omit finished panes kept for history.
    activeWorkerEngines() {
      const engines = new Set(openingEngines.flatMap((opening) => opening.engine ?? []));
      for (const session of sessions.values()) {
        if (!session.botPane || session.remote || session.retired || session.exitCode !== null || active.get(session.key) !== session.id) continue;
        // A finished worker's pane can start another command, which its captured account does not cover.
        const engine = session.workerFinished ? session.commandEngine : session.engine ?? session.workerEngine;
        if (engine) engines.add(engine);
      }
      return [...engines];
    },
    watchMap: mapEvents.watch,
    readBot(botId, options = {}) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      const buildSnapshot = () => {
        const live = botSessions(botId);
        // A user close or app quit never lands here, so notes from those panes still wake the bot.
        const closedPanes = [...(closedBotPanes.get(botId) ?? [])];
        if (options.panesOnly) return { botId, ...(live.length ? {} : { state: "no-terminal" }), capturedAt: now(), panes: live.map(paneSummary), closedPanes };
        let session;
        if (options.sessionId) {
          const match = resolveBotSession(live, options.sessionId);
          if (!match.session && !match.ambiguous) refuseShelved(botId, options.sessionId);
          if (!match.session) throw new Error("Unknown terminal");
          session = match.session;
        } else {
          session = live.find((candidate) => !candidate.botPane) ?? live[0];
        }
        if (!session) return { botId, state: "no-terminal", screenText: "", recentText: "", seq: 0, capturedAt: now(), exitCode: null, exited: false, truncated: false, panes: [], closedPanes };
        const maxScreenChars = Number.isInteger(options.maxScreenChars) ? Math.max(1, Math.min(options.maxScreenChars, 64 * 1024)) : 64 * 1024;
        const maxScrollbackChars = Number.isInteger(options.maxScrollbackChars) ? Math.max(0, Math.min(options.maxScrollbackChars, 16 * 1024)) : 16 * 1024;
        if (options.observe) session.finished = [];
        if (options.viewed) session.viewedAt = now();
        return {
          botId,
          sessionId: session.id,
          generation: session.generation,
          engine: session.shellExecuting ? session.engine : null,
          label: session.label ?? null,
          cwd: session.cwd,
          seq: session.seq,
          capturedAt: now(),
          exitCode: session.exitCode,
          exited: session.exitCode !== null,
          ...session.screen.snapshot({ maxScreenChars, maxScrollbackChars }),
          panes: live.map((pane) => {
            const screenText = pane.screen.text();
            const entry = { ...paneSummary(pane), screenText };
            const context = pane.botPane ? paneContext(screenText, pane.engine) : null;
            if (context) entry.context = context;
            return entry;
          }),
          closedPanes,
        };
      };
      const first = buildSnapshot();
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Wait text is untyped proxy input.
      const waitFor = typeof options.waitFor === "string" && options.waitFor ? options.waitFor : null;
      if (!waitFor || options.panesOnly) return first;
      if (first.screenText.includes(waitFor)) return Promise.resolve({ ...first, waited: "hit" });
      const timeoutMs = Math.min(Math.max(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : READ_WAIT_DEFAULT_MS, WAIT_POLL_MS), READ_WAIT_MAX_MS);
      const deadline = now() + timeoutMs;
      return (async () => {
        let snap = first;
        while (now() < deadline) {
          await sleep(WAIT_POLL_MS);
          snap = buildSnapshot();
          if (snap.screenText.includes(waitFor)) return { ...snap, waited: "hit" };
        }
        return { ...snap, waited: "timeout" };
      })();
    },
    enableWorkerAccounts() {
      if (!workerLaunch) throw new Error("Worker launch service is unavailable");
      workerAccountsEnabled = true;
    },
    hookTarget(authorization, input) {
      return paneRuns?.hookTarget(input, authorization);
    },
    captureWorkerSession(authorization, input) {
      if (sessions.get(input?.pane)?.respawn) return false;
      if (["PermissionRequest", "PreModelRequest", "Stop", "Interrupt"].includes(input?.source)) {
        const session = sessions.get(input.pane);
        if (session && (!session.workerSession || session.retired || session.workerFinished || session.exitCode !== null)) return false;
        const state = paneRuns?.permission(input, authorization);
        if (!state) return false;
        if (!session || session.adopting) return true;
        workerModelEvent(session, input);
        if (session.permissions?.pending.length && !state.pending.length) {
          session.stallChangedAt = now();
          session.stallFired = false;
        }
        session.permissions = state;
        sendPermission(session);
        return true;
      }
      return captureWorkerSession(sessions, paneRuns, authorization, input);
    },
    workerResumeStatus(id) {
      return workerResumeStatus(sessions.get(id));
    },
    storage: () => paneCleanup?.storage?.() ?? null,
    cleanStorage: (at) => paneCleanup?.clean?.(at) ?? null,
    paneLabels(sessionsByBot, scripts, working) {
      const labels = {};
      for (const session of sessions.values()) {
        if (!livePane(session)) continue;
        (labels[session.botId] ??= []).push(session.label ?? "");
        if (scripts) scripts[session.id] = session.script;
        if (working) working[session.id] = !session.script && (!session.workerFinished || !!session.commandEngine) && atWork(session, session.engine ?? session.workerEngine);
        if (sessionsByBot) (sessionsByBot[session.botId] ??= []).push(session.id);
      }
      return labels;
    },
    /** Names the panes that may still run, so the server can end the rows of every other one. */
    async shareOpen() {
      for (const session of sessions.values()) session.shareAgain?.();
      const open = [...sessions.values()].filter(livePane).map((session) => session.id);
      const held = paneRuns?.unsettled() ?? [];
      await workerLaunch?.({ mode: "panes", at: now(), open: [...open, ...held], ...(held.length && { held }) }).catch(() => {});
    },
    closingScript() {
      return [...sessions.values()].some(session => session.script && livePane(session) && !carriesOver(session));
    },
    /** `closing` counts only the workers a quit would stop: one the worker host keeps is not lost. */
    liveWorkerCount({ closing = false } = {}) {
      let count = 0;
      for (const session of sessions.values()) {
        if (livePane(session) && !(closing && carriesOver(session))) count++;
      }
      return count;
    },
    /** Reads what each helper's session recorded since anyone last looked. */
    readTurns: () => Promise.all([...sessions.values()].map(async (session) => {
      // A read already running may have measured the record before its newest rows.
      await session.workerSession?.activity?.reading;
      workerActivity(session);
      await session.workerSession?.activity?.reading;
    })),
    /** `working`: only helpers in the middle of something, not ones open at a prompt or a usage limit. */
    livePanesForAccount(accountId, engine = accountId, { working = false } = {}) {
      const program = engine === "antigravity" ? "agy" : engine;
      const counts = (session) => !working || atWork(session, program);
      let count = 0;
      // Only helpers for this engine can be using a login the host cannot name.
      let unknown = 0;
      for (const opening of reservedPanes) if (opening.engine === program) unknown++;
      const generations = {};
      for (const session of sessions.values()) {
        if (!session.botPane || session.retired || session.exitCode !== null || active.get(session.key) !== session.id) continue;
        if (!session.workerAccount || session.workerFinished) {
          if (session.worker && session.engine === program && counts(session)) unknown++;
          continue;
        }
        if (session.workerAccount.id !== accountId || !counts(session)) continue;
        count++;
        const generation = session.workerAccount.generation;
        generations[generation] = (generations[generation] ?? 0) + 1;
      }
      return { count, unknown, generations };
    },
    /** `typed` marks text the person confirmed in the app, held to the same rules as the bot's own. */
    sendBot(botId, input, { person = false, typed = person, gone = () => false } = {}) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Confirmed send payloads cross the local IPC boundary.
      if (!input || typeof input !== "object") throw new Error("Invalid terminal send");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate every field before using the untyped IPC payload.
      if (typeof input.sessionId !== "string" || typeof input.generation !== "number" || !Number.isInteger(input.generation) || typeof input.text !== "string" || input.text.length > 64 * 1024) {
        throw new Error("Invalid terminal send");
      }
      const live = botSessions(botId);
      const line = input.enter === true;
      const shelved = resolveBotSession(live, input.sessionId).session ? null : shelvedPane(botId, input.sessionId);
      if (shelved && input.enter === false) refuseShelved(botId, shelved.id);
      if (shelved) return reopenPane(this, shelved, line ? { ...input, text: `${input.text}\r` } : input, typed);
      if (!live.length) throw new Error("No active terminal for this bot");
      // A restarted pane's old id is expected to stop resolving here (its
      // replacement took over the slot), so an unmatched or ambiguous id
      // keeps the existing "stale" wording rather than "Unknown terminal".
      const match = resolveBotSession(live, input.sessionId);
      let session = match.session;
      if (!session || session.generation !== input.generation) throw new Error("Terminal session is stale; take a fresh snapshot");
      if (session.exitCode !== null) throw new Error("Terminal has exited");
      if (input.text.includes("\x03")) throw new Error("Ctrl+C is not allowed in a confirmed terminal send");
      // Its sender can have seen what stands there now, nothing that opens while the send waits.
      const seen = { at: now(), question: standing(session), entered: session.entered, program: session.shellExecuting && session.engine && session.program };
      let letters, card, check;
      const pendingCard = () => !typed && waitsForCard(session) ? draftLine(session, input.text) : undefined;
      const allowed = (threadId) => {
        // Only a bot's own send is held to terminal_spawn; a person types here as at the host.
        if (person || session.worker || session.shellExecuting) return null;
        const command = `${session.commandInput}${input.text}${line ? "\r" : ""}`.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
        const conflict = () => { if (hasAccountSelectorAssignment(command)) throw new Error("Conflicting worker home override"); };
        if (!workerLaunch) return conflict();
        const { head, wrapped } = readWorkerCommand(command, windows);
        if ((session.workerAccount && !session.workerFinished) || !(workerAccountsEnabled || head || wrapped || hasAccountSelectorAssignment(command))) return null;
        return Promise.resolve(workerLaunch({ botId, threadId, command, windows, environment: terminalEnvironment(env), mode: "send" })).then(conflict);
      };
      const type = () => {
        // A worker that moved to another sign-in keeps its pane.
        session = sessions.get(session.id) ?? session;
        if (check?.hold) return check;
        if (card !== pendingCard() || (seen.program && session.program !== seen.program)) throw new Error("Terminal session is stale; take a fresh snapshot");
        if (line && session.respawn) return enqueue(session, () => {}).then(type);
        if (gone()) throw new Error("The sender of this terminal input is gone");
        const question = session.respawn ? null : standing(session);
        // A key belongs to its question. Words can wait for the box, but in the program that asked they can hold a key.
        const { lone, picks } = answers(seen.question ?? [], input.text);
        if (seen.question && !question && (!line || lone || (seen.program && picks))) throw new Error("Terminal session is stale; take a fresh snapshot");
        if (question && (question !== seen.question || session.entered !== seen.entered)) throw new Error("A question opened in the terminal first");
        if (!typed && input.text === "\x1b" && claudeState(session.screen.text()) === "busy") throw new Error("esc would interrupt the running Claude turn; refused while the pane shows Claude: busy");
        if (!typed && input.enter !== undefined && PANE_MENU_FOOTER_RE.test(session.screen.text())) throw new Error("Text would select a menu option; refused. Use key (up, down, enter, esc)");
        if (typed) personWrote(session);
        const write = (data) => {
          if (card && letters && session.draft !== card) throw new Error("Terminal session is stale; take a fresh snapshot");
          const ack = botWrite(session, data);
          letters ??= now();
          return ack;
        };
        if (line) return typeLine(session, { ...input, person }, write);
        const ack = write(input.text);
        return card && ack?.then ? ack.then(() => ({})) : { ack };
      };
      const run = () => {
        card = pendingCard();
        const ready = !person && (input.caller || card) && workerLaunch
          ? workerLaunch({ mode: "pane", paneId: session.id, botId, caller: input.caller, ...(card && { card, cwd: session.cwd, probe: !input.caller || undefined }) })
            .then((reply) => { check = reply; return allowed(reply.threadId); })
          : allowed(input.threadId);
        return ready ? ready.then(type) : type();
      };
      const answer = ({ ack, undrawn, at: submittedAt = letters }) => {
        if (check?.hold) return { sessionId: session.id, generation: session.generation, hold: check.hold };
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- PTY adapters may acknowledge writes synchronously or asynchronously.
        if (ack && typeof ack.then === "function") return ack.then(() => snapshot(session));
        // The tools of a helper from 1.0.357 still count with untilEnter.
        return { ...snapshot(session), note: check?.note, undrawn, submittedAt, untilEnter: submittedAt - seen.at };
      };
      // One queue for each pane, whoever sends: a line leaves it when it is done, a single write as soon as it is out.
      const turn = session.line ? session.line.then(run) : run();
      if (!(turn instanceof Promise)) return answer(turn);
      const queued = session.line = turn.then(() => {}, () => {});
      void queued.then(() => { session = sessions.get(session.id) ?? session; if (session.line === queued) session.line = null; });
      return turn.then(answer);
    },
    /** Adds a live viewer to a bot pane; its snapshot and later chunks share one seq order. */
    watchBot(botId, sessionId, viewer) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      const live = botSessions(botId);
      const session = sessionId ? resolveBotSession(live, sessionId).session : live.find((candidate) => !candidate.botPane) ?? live[0];
      if (!session) throw new Error(sessionId ? "Unknown terminal" : "No active terminal for this bot");
      const { generation, output, seq, cols, rows, sizes, modes, resetModes, exitCode } = snapshot(session);
      if (exitCode === null) session.viewers.add(viewer);
      return { snapshot: { sessionId: session.id, generation, output, seq, cols, rows, sizes, modes, resetModes, exitCode }, stop: () => { session.viewers.delete(viewer); session.viewedAt = now(); } };
    },
    inputBot(botId, input) {
      return writeInput(inputSession(botId, input), input.data);
    },
    resizeBot(botId, input) {
      return resizePane(inputSession(botId, input), input.cols, input.rows);
    },
    attendBot(botId, sessionId, kind, text, identity) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      const session = botSessions(botId).find((candidate) => candidate.id === sessionId);
      const started = session?.workerSession?.activity?.started;
      if (kind === "auto" && (session?.waits || session?.cardAt && (started < session.cardAt || identity?.sentAt < started))) return true;
      // A pane can already be closed when its report arrives.
      if (kind === "report") for (const left of exitNotes) if (left.id === sessionId && left.botId === botId) Object.assign(left, { finished: [], exitNote: null, autoNote: null });
      if (session && kind === "report") {
        session.reportAt = now();
        session.doneReported = /^\s*(?:DONE|FAIL)\b/.test(text ?? "");
        session.done = !session.personTyped && /^\s*DONE\b/.test(text ?? "");
        session.reportLost = null;
        if (session.reportSignal) { try { fs.unlinkSync(session.reportSignal); } catch {} }
        if (session.runningCommand) session.runningCommand.reported = true;
        // BLOCKED waits on the teacher, so the run is still live for a restart to bring back.
        const blocked = blockedQuestion(text);
        if (blocked) paneRuns?.blocked(session.id, blocked);
        else paneRuns?.reported(session.id, session.doneReported, session.done);
        session.finished = [];
        session.autoNote = null;
        session.autoReported = true;
      } else if (session && kind === "stall") session.stallReceiptAt = now();
      else if (session) session.noteAt = now();
      if (session && session.exitCode === null && kind === "auto" && typeof text === "string") {
        if (!session.autoReported && !session.autoDelivered && !session.autoNote?.tries) {
          const original = session.engine === "codex" && identity?.messageId && identity.sentAt !== undefined ? { ...identity, turnEnded: true } : identity;
          session.autoNote = { at: now(), text, identity: original, tries: 0, retryAt: 0 };
        }
        watchNotes();
        return true;
      }
      if (!session || session.exitCode !== null || session.attentionReported) return false;
      clearActivityTimer(session);
      return reportAttention(session, "activity");
    },
    closeBotPanes(botId) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      deletedBots.add(botId);
      for (const session of botSessions(botId)) if (session.botPane) recordClose(session);
      paneRuns?.unshelve?.(botId);
      return Promise.all(botSessions(botId).filter((session) => session.botPane).map((session) => closePane(session).then(() => { void paneCleanup?.closed(session); })));
    },
    closeForBot(botId, sessionId, keep = false, caller) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      const match = resolveBotSession(botSessions(botId), sessionId);
      if (match.session) {
        if (!match.session.botPane) throw new Error("Only bot terminals can be closed");
        if (caller && workerLaunch) {
          return workerLaunch({ mode: "pane", paneId: match.session.id, botId, caller })
            .then(() => this.closeForBot(botId, match.session.id, keep));
        }
        recordClose(match.session);
        rememberClosedPane(botId, match.session.id);
        return closePane(match.session).then(() => {
          void paneCleanup?.closed(match.session, keep);
          return { alreadyClosed: false };
        });
      }
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Session ids cross the local proxy boundary.
      if (!match.ambiguous && typeof sessionId === "string" && (wasClosedPane(botId, sessionId) || shelvedPane(botId, sessionId))) return Promise.resolve({ alreadyClosed: true });
      // A pane a worker host out of reach may still run has no session here; its close must survive another restart.
      const held = match.ambiguous ? null : resolveBotSession(paneRuns?.heldBy(botId) ?? [], sessionId).session;
      if (held) {
        if (caller && workerLaunch) return workerLaunch({ mode: "pane", paneId: held.id, botId, caller }).then(() => this.closeForBot(botId, held.id, keep));
        if (!paneRuns.requestClose(held.id)) throw new Error("Could not save the worker pane closure");
        throw new Error("Worker host unavailable, closure pending");
      }
      throw new Error("Unknown terminal");
    },
    async openForBot(botId, input = {}, recovery = null, onDispatch, cancelled, operation, preparing = false) {
      if (operation && !preparing) {
        const key = JSON.stringify([botId, operation]);
        const prior = launches.get(key);
        if (prior) {
          if (prior.waiters) prior.waiters.push({ onDispatch, cancelled });
          else onDispatch?.();
          return prior.opening;
        }
        const run = paneRuns?.launched?.(botId, operation);
        if (run) {
          onDispatch?.();
          return { sessionId: run.id, generation: run.generation };
        }
        const entry = { waiters: [{ onDispatch, cancelled }] };
        entry.opening = this.openForBot(botId, input, recovery, () => {
          const waiters = entry.waiters;
          entry.waiters = null;
          for (const waiter of waiters) waiter.onDispatch?.();
        }, () => {
          if (!entry.waiters.every(waiter => waiter.cancelled?.())) return false;
          // A new caller can arrive while the abandoned shell is still retiring.
          launches.delete(key);
          return true;
        }, operation, true);
        launches.set(key, entry);
        try { return await entry.opening; } finally {
          if (entry.waiters && launches.get(key) === entry) launches.delete(key);
        }
      }
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      if (deletedBots.has(botId)) throw new Error("Terminal bot was deleted");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Spawn requests cross the local proxy boundary.
      if (!input || typeof input !== "object") throw new Error("Invalid terminal open");
      const label = paneLabel(input.label);
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the optional first command before spawning.
      if (input.command !== undefined && (typeof input.command !== "string" || input.command.length > 64 * 1024 || input.command.includes("\x03"))) throw new Error("Invalid terminal command");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the optional folder before resolving it.
      if (input.cwd !== undefined && typeof input.cwd !== "string") throw new Error("Invalid terminal folder");
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hosts cross the local proxy boundary.
      if (input.host !== undefined && (typeof input.host !== "string" || !remote)) throw new Error("Invalid terminal host");
      if (input.host !== undefined && platform !== "win32") throw new Error("Remote terminals need Windows");
      if (input.helperRun && (platform !== "win32" || !/^[a-f0-9-]{36}$/.test(input.helperRun))) throw new Error("Shared jobs need a registered Windows pane");
      if (disposed) throw new Error("Terminal host is shutting down");
      const sender = paneOwner();
      if (!sender || sender.isDestroyed?.()) throw new Error("Wink window is not available");
      const slot = input.host === undefined ? null : remoteSlot(input.host, remotePanes(), now());
      if (active.size + reservedPanes.size >= SESSION_LIMIT) reclaimExited();
      const { head, signIn } = readWorkerCommand(input.command ?? "", windows);
      const floor = slot || signIn || !input.command?.trim() ? SHELL_MEMORY_FLOOR : ENGINE_MEMORY_FLOOR[head?.engine] ?? OTHER_MEMORY_FLOOR;
      const free = freeMemory();
      // A pane still loading is missing from the reading, so it holds its own floor until it shows or closes.
      const loading = { at: now(), memory: floor, engine: head?.engine };
      loadingPanes = startingPanes(loadingPanes, loading.at).filter((pane) => !pane.session || (pane.session.exitCode === null && !pane.session.retired));
      const needed = loadingPanes.reduce((sum, pane) => sum + pane.memory, floor);
      if (free < needed) {
        const names = await Promise.resolve().then(botNames).catch(() => ({}));
        throw new Error(`Not enough free memory for another terminal (${(free / 1024 ** 3).toFixed(1)} GB free, ${(needed / 1024 ** 3).toFixed(1)} GB needed).${openTerminals(names, botId)} Close a finished pane with terminal_close or open it on another PC with host.`);
      }
      reservedPanes.add(loading);
      loadingPanes.push(loading);
      if (slot) remoteOpens.add(slot);
      const opening = { engine: slot ? null : loading.engine };
      openingEngines.push(opening);
      let session;
      let worker;
      let command;
      let rendered;
      let hostStart;
      let claimed = false;
      try {
        if (recovery) {
          claimed = paneRuns?.claim(recovery.id);
          if (!claimed) throw new Error("Worker recovery already claimed or unavailable");
        }
        const id = randomUUID();
        const openedBy = slot && (await remote.owner() ?? null);
        const owner = (input.caller || recovery) && workerLaunch
          ? await workerLaunch({ mode: "pane", paneId: id, botId, caller: input.caller, recoveredFrom: recovery?.id, opening: true })
          : null;
        const launchInput = { botId, ...(owner?.threadId && { threadId: owner.threadId }), label, command: input.command ?? "", windows, environment: terminalEnvironment(env) };
        if (recovery) launchInput.resume = recovery.blocked ? { ...recovery.session, blocked: recovery.blocked } : recovery.session;
        else if (!workerAccountsEnabled && workerLaunch && input.command) launchInput.unrouted = true;
        let launch;
        if (slot) hostStart = await remote.open({ name: input.host, command: input.command, cwd: input.cwd, slot, openedBy, ...(input.helperRun ? { run: input.helperRun } : {}) });
        else if (launchInput.unrouted) {
          const selector = hasAccountSelectorAssignment(input.command);
          launch = await Promise.resolve(launchInput).then(workerLaunch).catch(error => {
            if (loading.engine === "agy" || CODEX_REFERENCE.test(input.command) || selector) throw error;
            return null;
          });
          if (launch?.kind === "hold") return { hold: launch.hold };
          if ((loading.engine === "codex" || selector) && (launch?.kind !== "unrouted" || !launch.executable)) {
            throw new Error("Worker launch service is unavailable");
          }
        } else if ((workerAccountsEnabled || recovery) && workerLaunch) {
          launch = await workerLaunch(launchInput);
          if (launch?.kind === "updating") launch = await workerLaunch({ ...launchInput, wait: true });
          if (launch?.kind === "hold") return { hold: launch.hold };
        }
        const commandText = launch?.command ?? input.command;
        if (launch?.kind === "managed" || launch?.kind === "unrouted" && (launch.executable || (platform === "win32" && launch.session))) worker = launch;
        if (recovery && worker?.kind !== "managed" && worker?.kind !== "unrouted") throw new Error("Worker resume service is unavailable");
        if (recovery && worker.session) worker.session.recoveredFrom = recovery.id;
        // input.cwd of a remote pane is a folder on its host.
        const folder = slot ? { cwd: os.homedir() } : await resolveFolder({ botId, cwd: input.cwd });
        if (recovery) folder.teacher = recovery.teacher ?? botId;
        if (folder.needsFolder) throw new Error("Terminal folder is unavailable");
        const cwd = folder.cwd;
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the API or requested folder before spawning.
        if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !(await fs.promises.stat(cwd).then((s) => s.isDirectory()).catch(() => false))) {
          throw new Error("Terminal folder is unavailable");
        }
        if (disposed) throw new Error("Terminal host is shutting down");
        if (deletedBots.has(botId)) throw new Error("Terminal bot was deleted");
        const key = `${sender.id}:${botId}:pane:${randomUUID()}`;
        rendered = worker?.kind === "managed" || (worker?.kind === "unrouted" && worker.executable) ? worker : null;
        const prepareCommand = (environment, mail) => {
          if (!input.command) return;
          if (!slot && !rendered && hasAccountSelectorAssignment(input.command)) throw new Error("Conflicting worker home override");
          if (input.helperRun && !slot && rendered) {
            command = helperLine(input.helperRun, rendered, mail?.profile, environment, mail?.binDir) + "\r";
            return;
          }
          const line = normalizeTerminalText(slot ? hostStart.line : rendered ? managedWorkerCommand(rendered, environment, platform, mail?.binDir)
            : worker?.kind === "unrouted" ? unroutedWorkerCommand(worker, commandText, mail?.binDir) : commandText);
          command = input.helperRun && !slot ? helperLine(input.helperRun, line, mail?.profile, environment) + "\r" : line.endsWith("\r") ? line : `${line}\r`;
        };
        session = await start({ id, key, event: { sender }, input: { botId, label, cols: 120, rows: 30 }, folder, cwd, cancelPromise: new Promise(() => {}), botPane: true, worker, prepareCommand });
        if (cancelled?.() || session.retired || session.exitCode !== null) {
          await retire(session, true);
          throw new Error("Terminal open cancelled or exited");
        }
        if (disposed) {
          await retire(session, true);
          throw new Error("Terminal host is shutting down");
        }
        if (deletedBots.has(botId)) {
          await retire(session, true);
          throw new Error("Terminal bot was deleted");
        }
        session.botPane = true;
        session.operation = operation;
        session.personTyped = recovery?.personTyped === true;
        session.reminded = recovery?.reminded;
        session.label = label;
        session.script = !(loading.engine || worker?.executable || worker?.session);
        if (slot) Object.assign(session, { remote: slot, hostStart });
        paneCleanup?.opened(session);
        session.spawnedAt = now();
        if (!input.command && session.pty.hosted?.()) {
          try { recordRun(session); } catch (cause) {
            await retire(session, true);
            throw cause;
          }
        }
        active.set(key, session.id);
      } finally {
        if (claimed && (!session || session.retired)) paneRuns.releaseClaim(recovery.id);
        remoteOpens.delete(slot);
        openingEngines = openingEngines.filter((entry) => entry !== opening);
        if (session) loading.session = session;
        else loadingPanes = loadingPanes.filter((pane) => pane !== loading);
        reservedPanes.delete(loading);
      }
      let published = false;
      const publish = () => {
        published = true;
        onDispatch?.();
        emit(session, "terminal:opened", { id: session.id, botId, label: label ?? null, script: session.script, generation: session.generation });
      };
      if (input.command) {
        session.registeredHelper = Boolean(input.helperRun);
        if (session.workerSession?.run.engine === "codex") {
          const helper = Boolean(input.helperRun);
          session.workerSession.run.hookTarget = { root: session.pty.pid, dir: session.mail?.binDir, helper,
            launch: workerHookLaunch(session.workerEnvironment, helper) };
        }
        session.command = command;
        try {
          await botWrite(session, session.command, rendered, slot || input.helperRun ? input.command : null, publish);
        } catch (error) {
          if (!published) {
            await retire(session, true);
            if (claimed) paneRuns.releaseClaim(recovery.id);
          }
          throw error;
        }
      } else publish();
      return { sessionId: session.id, generation: session.generation, ...(worker?.line ? { line: worker.line } : {}) };
    },
    /** What a pane on another PC runs. Only its ticket gets it, and only once. */
    async takeHostStart(ticket) {
      const session = [...sessions.values()].find((one) => one.hostStart?.ticket === ticket);
      const pending = session?.hostStart;
      if (!pending || pending.claimed) return null;
      pending.claimed = true;
      const allowed = await pending.sameOwner().catch(() => false);
      if (session.hostStart !== pending || session.workerFinished || session.retired || session.exitCode !== null) return null;
      session.hostStart = null;
      return allowed ? pending.start(session.workerEnvironment) : { error: "Owner changed" };
    },
    /** Starts the bot's main shell for a remote viewer: the same session the host's panel attaches to. */
    async openMainForBot(botId) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Bot ids cross the local proxy boundary.
      if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("Invalid bot");
      if (deletedBots.has(botId)) throw new Error("Terminal bot was deleted");
      const sender = paneOwner();
      if (!sender || sender.isDestroyed?.()) throw new Error("Wink window is not available");
      const result = await openMain({ sender }, { botId, cols: 120, rows: 30 }, { trusted: true });
      if (!result || result.needsFolder) throw new Error("Terminal folder is unavailable");
      return { sessionId: result.id, generation: result.generation };
    },
    close(event, id, keep = false) {
      const closingTab = sessions.get(id);
      if (closingTab?.botPane && !closingTab.retired && event.sender === paneOwner()) {
        authorize(event);
        closingTab.byHand = !keep;
      }
      const session = owned(event, id);
      if (!session.botPane) throw new Error("Only bot terminals can be closed");
      recordClose(session);
      // The person closed it, so its bot still has to hear how it ended.
      return closePane(session, true).then(() => { void paneCleanup?.closed(session, keep); });
    },
    /** Takes back a pane the worker host kept through a quit, under its old id. `pty` must not have handed on any output yet. */
    adoptPane(run, pane, { pty, replayed }, mail = null) {
      const sender = paneOwner();
      if (disposed || sessions.has(run.id) || deletedBots.has(run.botId) || !sender || sender.isDestroyed?.()) return null;
      const managed = Boolean(run.account);
      const engine = run.engine ?? workerEngine(run.executable);
      const hook = run.session ?? run.helperSession;
      const session = createSession({
        id: run.id, key: `${sender.id}:${run.botId}:pane:${randomUUID()}`, event: { sender }, input: { botId: run.botId, label: run.label ?? undefined, cols: pane.cols, rows: pane.rows }, folder: { teacher: run.teacher }, cwd: run.cwd, botPane: true,
        worker: managed ? { kind: "managed", account: run.account, executable: run.executable } : null, managed, workerSession: hook ? { auth: null, env: {}, run: { ...hook } } : null, baseHead: run.baseHead ?? null,
        paneEnv: { ORBIT_COMPACT_SIGNAL: path.join(os.tmpdir(), `orbit-compact-${run.id}`), ORBIT_REPORT_SIGNAL: path.join(os.tmpdir(), `orbit-report-${run.id}`) }, shell: run.shell, pty, spawn: null, mail,
      });
      // Old output only rebuilds the screen: no keys are typed at it, no note is sent for it and the window does not see it twice.
      Object.assign(session, { operation: run.operation, generation: (run.generation ?? 1) + 1, adopting: true, respawned: true, exitReported: true, startedAt: pane.start, spawnedAt: run.spawnedAt, label: run.label ?? undefined, resizedAt: Infinity, reportAt: Infinity });
      if (session.workerSession) session.workerSession.run.generation = session.generation;
      if (run.remote) session.remote = run.remote;
      const setSize = ({ cols, rows }) => {
        session.screen.resize(cols, rows);
        session.output.resize(cols, rows);
      };
      pty.onSize?.(setSize);
      return replayed.then(async () => {
        if (session.retired) return null;
        await paneRuns?.adopted(run.id, session.generation);
        if (session.retired) return null;
        setSize(pane);
        const at = now();
        // The listed mark is older than the replay, so it only stands in when the replay had none.
        const mark = pane.mark?.value.startsWith(`${run.id};`) ? pane.mark : null;
        const finished = session.marked ? !session.shellExecuting && session.historyId !== "0" : mark?.kind === "D" && mark.value !== `${run.id};0`;
        const running = session.exitCode === null && !finished;
        const reported = run.state === "reported";
        session.doneReported = reported && run.doneReported !== false;
        session.autoReported = reported;
        session.personTyped = run.personTyped === true;
        Object.assign(session, { waits: run.waits, reminded: run.reminded, cardAt: run.cardAt });
        if (run.nudges?.context) session.contextNote = { save: "sent", typedAt: at };
        if (run.nudges?.continuedAt) session.capacityContinuedAt = run.nudges.continuedAt;
        if (run.nudges?.limit) session.limitsNoted.add(limitNoticeKey(run.nudges.limit, at));
        session.done = reported && run.done === true;
        Object.assign(session, { adopting: false, workerReady: true, exitReported: session.exitCode !== null, resizedAt: -Infinity, reportAt: reported ? at : 0, stallArmedAt: at, stallChangedAt: at, engine: engine ?? null, script: !(engine || hook), agentSeen: true, claudeTrustAnswered: true, shellExecuting: running, workerFinished: !running, typed: true });
        // The prompt before a kept command may be past the ring, so its end counts whatever history id it shows.
        if (running) Object.assign(session, { runningCommand: { hash: null, reported }, historyId: session.historyId ?? "" });
        if (running && engine) watchStalls(session);
        session.registeredHelper = Boolean(run.helperSession);
        if (running && (run.session ?? run.helperSession)?.permissions) {
          session.permissions = (run.session ?? run.helperSession).permissions;
          sendPermission(session);
        }
        if (session.exitCode === null) paneCleanup?.opened(session);
        active.set(session.key, session.id);
        // A run that ended while the app was away is told once; its record must not bring it back again.
        const saved = !running && paneRuns?.ended(run.id);
        if (session.exitCode !== null || pty.hosted?.()) pty.endSaved?.(running || saved !== false);
        emit(session, "terminal:opened", { id: session.id, botId: run.botId, label: run.label ?? null, script: session.script, generation: session.generation });
        // A pane that ended while the app was away gets its row first, so the row shows as ended.
        if (session.exitCode !== null) emit(session, "terminal:exit", { id: session.id, exitCode: session.exitCode });
        const turn = session.turn;
        return { sessionId: session.id, running, exitCode: session.exitCode, reported,
          stillFinished: () => sessions.get(run.id) === session && !session.retired && !session.personTyped && session.turn === turn && !session.shellExecuting };
      });
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      paneCleanup?.dispose();
      for (const dir of marksDirs) fs.rm(dir, { recursive: true, force: true }, () => {});
      if (stallTimer) clearInterval(stallTimer);
      active.clear();
      const stopping = [...sessions.values()];
      const stops = stopping.map((session) => {
        if (leave(session)) return undefined;
        session.retired = true;
        return retire(session);
      });
      sessions.clear();
      exitNotes.clear();
      disposal = Promise.all(stops)
        .then(() => timeout(Promise.all(exiting), QUIT_PANE_MS, "Terminal worker did not exit"))
        .catch(() => {});
      return disposal;
    },
  };
}
