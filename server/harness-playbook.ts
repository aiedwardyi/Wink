import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";

import { withKnownWindowsDirs } from "../shared/windows-path.mjs";
import { worktreeRoot as defaultWorktreeRoot } from "./auto-approve.ts";
import { EMPTY_PRIOR_WORK, isFixCard, REVIEW_ONLY, REVIEW_PURPOSE, UNDO_FORMS } from "./card-rules.ts";
import { findCliCandidates } from "./env-path.ts";
import { PACKAGED_FILES } from "./proxy-paths.ts";
import { revertHoldRow, revertHoldText, type RevertHit } from "./revert-index.ts";

// orbit-msg is installed on Windows only (electron/terminal-mailbox.mjs).
const REPORTS_WIN32 = `A worker can send a pane note. Delivery and wake can fail.
If a receipt is missing, report unknown. A note does not prove process exit.

- Every card, Claude and Codex included, ends with the line the worker must
  run last: \`orbit-msg --report DONE|FAIL|BLOCKED <NICKNAME> --plain "<sentence>" "<text>"\`.
  It adds branch, sha, dirty.
- A Claude Stop hook or the Codex \`notify\` setting in its spawn command may
  also fire. They report a turn, not a process exit.`;

const REPORTS_OTHER = `orbit-msg is not installed on this platform, so no report arrives on its own.
Once a worker goes quiet, terminal_read its pane for the final report its card
asked for.`;

export function loadHarnessPlaybook(
  file: string = PACKAGED_FILES.harnessPlaybook,
  worktreeRoot = defaultWorktreeRoot(),
  platform: NodeJS.Platform = process.platform,
): string {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    console.warn(`harness playbook: could not read ${file}; the terminal prompt ships without it`);
    return "";
  }
  text = text
    .replaceAll("{{WORKTREE}}", join(worktreeRoot, "<name>"))
    .replaceAll("{{REPORTS}}", platform === "win32" ? REPORTS_WIN32 : REPORTS_OTHER);
  return `\n<harness_playbook>\n${text}\n</harness_playbook>`;
}

const HARNESS_PLAYBOOK = loadHarnessPlaybook();
const ON_DEMAND = "<!-- on demand -->";
const CLOSE = "\n</harness_playbook>";

/** Only a bot with the shared terminal mounted gets the worker playbook, and only the part above the on-demand line. */
export function harnessPlaybookPrompt(terminalShared: boolean, playbook = HARNESS_PLAYBOOK): string {
  if (!terminalShared || !playbook.includes(ON_DEMAND)) return terminalShared ? playbook : "";
  return `${playbook.slice(0, playbook.indexOf(ON_DEMAND)).trimEnd()}${CLOSE}`;
}

const MODEL_PICKS = /^- (Match the model to the job[^\n]*(?:\r?\n {2}[^\n]*)*)/m;

/** The model list every bot gets, cut from the playbook so it lives in one place. */
export function modelPicksPrompt(playbook = HARNESS_PLAYBOOK): string {
  const picks = MODEL_PICKS.exec(playbook)?.[1];
  return picks ? ` ${picks.trim().replace(/\s*\n\s*(?:- )?/g, " ")}` : "";
}

export function harnessPlaybookBody(playbook = HARNESS_PLAYBOOK): string {
  const at = playbook.indexOf(ON_DEMAND);
  return at < 0 ? "" : playbook.slice(at + ON_DEMAND.length, playbook.lastIndexOf(CLOSE)).trim();
}

// Loose on purpose: a wrongly held shell command costs one read, a missed launch skips the rules.
const WORKER_COMMAND = /(?:^|[\s;&|\\/"'(])(?:claude|codex|grok|muse|agy)(?:\.(?:exe|cmd|ps1))?(?=$|[\s"')])/i;

const CARD_LAUNCH = /\bRead (.+?\.md) and do it\./;

function readCardFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

const UNDONE = /\brevert\s+(?:PR\s*#?\d+|#\d+|[0-9a-f]{7,40})\b|\bno earlier change caused this \(searched: [^)\s][^)]*\)|\bnew code: ["“][^"”]+["”] \([^)\s][^)]*\)/i;

function cardSection(lines: string[], heading: string): string {
  const at = lines.findIndex((line) => new RegExp(`^##\\s+${heading}\\s*$`, "i").test(line));
  const end = at < 0 ? -1 : lines.findIndex((line, index) => index > at && /^#{1,2}\s/.test(line));
  return at < 0 ? "" : lines.slice(at + 1, end < 0 ? undefined : end).join("\n").trim();
}

/** The card file a standard launch names, resolved against the pane's cwd. */
export function launchCard(command: string, cwd: string | undefined): string | undefined {
  const named = CARD_LAUNCH.exec(command)?.[1]?.replace(/^["'`]+|["'`]+$/g, "");
  const absolute = (path: string) => isAbsolute(path) || win32.isAbsolute(path);
  // A relative card lives in the pane's cwd, never the server's.
  return !named || absolute(named) ? named : cwd && absolute(cwd) ? join(cwd, named) : undefined;
}

/** What a standard launch's card is missing: returned as a note (never a hold), plus any revert hold. */
async function cardCheck(command: string, cwd: string | undefined, readCard: (path: string) => string | undefined, lookFirst?: (path: string, card: string) => Promise<string | undefined>): Promise<{ hold?: string; note?: string }> {
  const path = launchCard(command, cwd);
  const card = path ? readCard(path) : undefined;
  if (card === undefined) return {};
  const lines = card.split(/\r?\n/);
  const gaps: string[] = [];
  if (!cardSection(lines, "Already built")) gaps.push(`has no prior-work search. Fill ## Already built: search built.md, the status board and earlier cards for this feature; write '${EMPTY_PRIOR_WORK}' if empty.`);
  const purpose = cardSection(lines, "Purpose");
  const title = lines.find((line) => /^#\s/.test(line)) ?? "";
  const review = REVIEW_ONLY.test(title.split("|").slice(1).join("|")) || REVIEW_PURPOSE.test(purpose);
  if (!review && isFixCard(purpose) && !UNDONE.test(cardSection(lines, "Undo first"))) gaps.push(`is a fix card that names no change to undo. Fill ## Undo first: '${UNDO_FORMS[0]}' for the change that caused it, else '${UNDO_FORMS[1]}', or '${UNDO_FORMS[2]}' when the user asked for new code.`);
  const note = gaps.length ? `Note: ${path} ${gaps.join("\nIt also ")}` : undefined;
  const hold = await lookFirst?.(path!, card);
  return { ...(hold ? { hold } : {}), ...(note ? { note } : {}) };
}

/** Provider sessions that were handed the on-demand part; a worker launch waits for it. */
export interface RevertGate {
  reverts: { hit(cwd: string, card: string): Promise<RevertHit | undefined> };
  wouldHold?: (row: ReturnType<typeof revertHoldRow>) => void;
  /** off: a would-hold is only logged */
  enforce?: boolean;
}

// Only sent when git is missing, so the bot relays one line instead of PowerShell's "not recognized" error.
export const GIT_MISSING_NOTE = `Git is not installed on this PC. When a step needs it, tell the user only: "Git isn't installed. Reply 'install git' and I'll install it." On that reply run winget install -e --id Git.Git --source winget --accept-source-agreements --accept-package-agreements. Where winget is missing, tell the user to get Git from https://git-scm.com/download/win instead.`;

// augmentedPath is fixed at boot, so a Git installed since then is found only by a fresh known-dirs scan.
export const gitMissing = () => process.platform === "win32"
  && !withKnownWindowsDirs("").split(";").some((dir) => existsSync(join(dir, "git.exe"))) && findCliCandidates("git").length === 0;

export const PLAYBOOK_HOLD = "Held: this session has not read the worker playbook. Call terminal_playbook, follow it (card, worktree or safety copy, label), then send the spawn again.";

export function createPlaybookGate(body = harnessPlaybookBody(), readCard = readCardFile, revertGate?: RevertGate, noGit = gitMissing) {
  const read = new Set<string>();
  const lookFirst = (cwd: string | undefined) => async (path: string, card: string) => {
    const hit = cwd && revertGate ? await revertGate.reverts.hit(cwd, card) : undefined;
    if (!hit) return undefined;
    try {
      revertGate!.wouldHold?.(revertHoldRow(path, hit));
    } catch {}
    return revertGate!.enforce ? revertHoldText(path, hit) : undefined;
  };
  return {
    read(session: string): string {
      read.add(session);
      return body && noGit() ? `${body}\n\n${GIT_MISSING_NOTE}` : body;
    },
    // Never marks the session: spawns sent side by side must all be held until the playbook is read.
    async check(session: string, command: string, cwd?: string, waiting = false): Promise<{ hold?: string; note?: string }> {
      if (!body || !(waiting || WORKER_COMMAND.test(command))) return {};
      if (!read.has(session)) return { hold: PLAYBOOK_HOLD };
      return cardCheck(command, cwd, readCard, lookFirst(cwd));
    },
    async hold(session: string, command: string, cwd?: string): Promise<string | undefined> {
      return (await this.check(session, command, cwd)).hold;
    },
  };
}
