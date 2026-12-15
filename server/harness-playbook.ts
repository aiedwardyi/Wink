import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";

import { withKnownWindowsDirs } from "../shared/windows-path.mjs";
import { worktreeRoot as defaultWorktreeRoot } from "./auto-approve.ts";
import { findCliCandidates } from "./env-path.ts";
import { PACKAGED_FILES } from "./proxy-paths.ts";
import { revertHoldRow, revertHoldText, type RevertHit } from "./revert-index.ts";

const REPORTS_WIN32 = `Ask the worker to report back to this chat with:
\`orbit-msg --report DONE|FAIL|BLOCKED <NICKNAME> --plain "<sentence>" "<text>"\`
For text with quotes or pipes, use \`--file\`. Reports arrive as pane notes. A note does not prove process exit.`;
const REPORTS_OTHER = "orbit-msg is not installed on this platform. Use terminal_read for the worker's final report.";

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

export function harnessPlaybookBody(playbook = HARNESS_PLAYBOOK): string {
  const at = playbook.indexOf(ON_DEMAND);
  return at < 0 ? "" : playbook.slice(at + ON_DEMAND.length, playbook.lastIndexOf(CLOSE)).trim();
}

const WORKER_COMMAND = /(?:^|[\s;&|\\/"'(])(?:claude|codex|grok|muse|agy|gemini)(?:\.(?:exe|cmd|ps1))?(?=$|[\s"')])/i;

const CARD_LAUNCH = /\bRead (.+?\.md) and do it\./;

function readCardFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The card file a standard launch names, resolved against the pane's cwd. */
export function launchCard(command: string, cwd: string | undefined): string | undefined {
  const named = CARD_LAUNCH.exec(command)?.[1]?.replace(/^["'`]+|["'`]+$/g, "");
  const absolute = (path: string) => isAbsolute(path) || win32.isAbsolute(path);
  // A relative card lives in the pane's cwd, never the server's.
  return !named || absolute(named) ? named : cwd && absolute(cwd) ? join(cwd, named) : undefined;
}

export interface RevertGate {
  reverts: { hit(cwd: string, card: string): Promise<RevertHit | undefined> };
  wouldHold?: (row: ReturnType<typeof revertHoldRow>) => void;
  /** off: a would-hold is only logged */
  enforce?: boolean;
}

// Only sent when git is missing, so the bot relays one line instead of PowerShell's "not recognized" error.
export const GIT_MISSING_NOTE = `Git is not installed, so worktree steps fail. Tell the user only: "Git isn't installed. Reply 'install git' and I'll install it." On that reply run winget install -e --id Git.Git --source winget --accept-source-agreements --accept-package-agreements.`;

// augmentedPath is fixed at boot, so a Git installed since then is found only by a fresh known-dirs scan.
const gitMissing = () => process.platform === "win32" && findCliCandidates("git").length === 0
  && !withKnownWindowsDirs("").split(";").some((dir) => existsSync(join(dir, "git.exe")));

export function createPlaybookGate(body = harnessPlaybookBody(), readCard = readCardFile, revertGate?: RevertGate, noGit = gitMissing) {
  const launched = new Set<string>();
  const text = () => body && noGit() ? `${body}\n\n${GIT_MISSING_NOTE}` : body;
  return {
    read(_session: string): string {
      return text();
    },
    firstLaunch(session: string, command: string): string | undefined {
      if (!body || launched.has(session) || !WORKER_COMMAND.test(command)) return undefined;
      launched.add(session);
      return text();
    },
    async hold(_session: string, command: string, cwd?: string): Promise<string | undefined> {
      if (!cwd || !revertGate || !WORKER_COMMAND.test(command)) return undefined;
      const path = launchCard(command, cwd);
      if (!path) return undefined;
      const card = readCard(path);
      if (!card) return undefined;
      const hit = await revertGate.reverts.hit(cwd, card);
      if (!hit) return undefined;
      try {
        revertGate.wouldHold?.(revertHoldRow(path, hit));
      } catch {}
      return revertGate.enforce ? revertHoldText(path, hit) : undefined;
    },
  };
}
