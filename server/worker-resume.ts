import { homedir } from "node:os";
import { join } from "node:path";

import type { AccountContext } from "./account-policy.ts";
import type { AccountService } from "./accounts.ts";
import { CODEX_PANE_ENV, codexConfigArg, legacyCodexPaneVar } from "../electron/codex-pane-env.mjs";
import { CARD_NEXT } from "../electron/worker-selector.mjs";
import type { InstanceConfigMap } from "./contracts.ts";

const STATE_CHECK = "Your last step may not have finished. Check the real state first (git status, git log, remote branch, test output) and skip anything already done. Never redo a push, merge or release unless you confirm it did not happen; if unsure, report BLOCKED with what you found.";
const RESUME_CHECK = `Wink restarted and resumed this conversation. ${STATE_CHECK}`;
const CONTINUE = "Then continue the card.";
export const RESUME_NUDGE = `${RESUME_CHECK} ${CONTINUE}`;
const NO_CARD = `You have no card yet: only read, change nothing. ${CARD_NEXT}`;

function blockedNudge(question: string) {
  const asked = question.replace(/\s+/g, " ").trim();
  return `${RESUME_CHECK} You were BLOCKED on: ${asked}${/[.!?]$/.test(asked) ? "" : "."} Wait for an answer; do not continue the card.`;
}

function askedNudge(text: string) {
  return `Wink closed this terminal after your report and opened this conversation again. New message: ${text}`;
}

function movedNudge(label: string, waits: boolean, card?: string) {
  const lost = `The earlier conversation did not carry over${waits ? "" : ", so read the card's progress file first"}. `;
  return `${card ? `${card} ` : ""}Continuing with the ${label} account. ${card ? lost : ""}${STATE_CHECK} ${waits ? NO_CARD : CONTINUE}`;
}

export interface WorkerResume {
  engine: "claude" | "codex" | "grok" | "agy";
  nativeId: string;
  accountId: string;
  accountGeneration: number;
  template: { executable: string; args: string[] };
  unrouted?: true;
  /** The question a worker reported BLOCKED on and nobody has answered yet. */
  blocked?: string;
  /** What the bot wrote to a finished worker whose terminal Wink had closed. */
  asked?: string;
  /** Its command named no account, so a usage limit may move it. */
  movable?: true;
  /** Whether Codex was started with full access. */
  auto?: boolean;
  /** The conversation a Claude copy is made from. */
  forkOf?: string;
  /** The sign-ins it left at their limit, and when it left the last one. */
  left?: { at: number; ids: string[] };
  /** Label of the sign-in it moves to; fresh starts the card again without the conversation. */
  moved?: string;
  fresh?: true;
}

export function baseAccount(id: string, driver: string, environment: NodeJS.ProcessEnv): AccountContext {
  if (driver === "antigravityAgent") {
    const home = process.platform === "win32" ? environment.USERPROFILE : environment.HOME;
    return Object.freeze({ id, of: id, generation: 0, home: home || homedir() });
  }
  const [selector, folder] = driver === "codex" ? ["CODEX_HOME", ".codex"] : driver === "grokAgent" ? ["GROK_HOME", ".grok"] : ["CLAUDE_CONFIG_DIR", ".claude"];
  const home = Object.entries(environment).find(([key]) => key.toUpperCase() === selector)?.[1]
    || join(driver === "codex" || driver === "grokAgent" ? environment.HOME || environment.USERPROFILE || homedir() : homedir(), folder);
  return Object.freeze({ id, of: id, generation: 0, home });
}

export function createResumeAccount(registry: {
  describeCached(): Promise<readonly { instanceId: string; snapshot: { state: string; authenticated?: boolean } }[]>;
  get(id: string): { enabled: boolean; driverKind: string; account?: AccountContext } | null | undefined;
  accountAvailable(id: string): boolean;
}, accounts: AccountService, bases: () => InstanceConfigMap) {
  return async (id: string, generation: number) => {
    const row = (await registry.describeCached()).find((entry) => entry.instanceId === id);
    const live = registry.get(id);
    if (!row || !live || !live.enabled || row.snapshot.state !== "available" || row.snapshot.authenticated !== true
      || !registry.accountAvailable(id) || accounts.drains[id]) return undefined;
    if (generation !== 0) {
      const account = accounts.get(id);
      return account?.state === "ready" && account.generation === generation && live.account?.generation === generation ? account : undefined;
    }
    const base = bases()[id];
    return !live.account && base && base.enabled !== false ? baseAccount(id, live.driverKind, { ...process.env, ...base.environment }) : undefined;
  };
}

export const VALUES = new Set(["--model", "-m", "--effort", "--settings", "--setting-sources", "--permission-mode", "--allowedTools", "--allowed-tools",
  "--disallowedTools", "--disallowed-tools", "--tools", "--add-dir", "--mcp-config", "--system-prompt", "--append-system-prompt", "--agent", "--agents",
  "--betas", "--fallback-model", "--max-budget-usd", "--output-format", "--input-format", "--config", "--sandbox", "-s", "--ask-for-approval", "-a",
  "--enable", "--disable", "--image", "-i", "--cd", "-C"]);
const SWITCHES = new Set(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--strict-mcp-config", "--verbose", "--debug",
  "--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--no-alt-screen", "--no-daemon", "--search", "--disable-slash-commands", "--always-approve", "--trust"]);

/** Whether a helper saved with these options can open its conversation again. */
export function opensAgain(saved: Pick<WorkerResume, "engine" | "nativeId" | "template">) {
  try {
    resumeArgs({ ...saved, accountId: "", accountGeneration: 0 });
    return true;
  } catch {
    return false;
  }
}

export function resumeArgs(resume: WorkerResume) {
  if ((!resume.fresh && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(resume.nativeId))
    || resume.template.executable.toLowerCase() !== resume.engine) throw new Error("Invalid worker resume identity");
  const args: string[] = [];
  const input = resume.template.args;
  let prompt: string | undefined;
  let promptFlag: string | undefined;
  let legacyPaneEnv = false;
  let panePolicy = false;
  for (let i = 0; i < input.length; i++) {
    const arg = input[i];
    const key = arg.split("=", 1)[0];
    if (["--session-id", "--resume", "-r"].includes(key)) { if (!arg.includes("=")) i++; continue; }
    if (["--continue", "--last", "--fork-session", "--all"].includes(key) || (resume.engine === "claude" && arg === "-c")) continue;
    if (arg === "resume" && resume.engine === "codex") { if (input[i + 1] && !input[i + 1].startsWith("-")) i++; continue; }
    const config = resume.engine === "codex" ? codexConfigArg(arg, input[i + 1]) : undefined;
    if (config?.value !== undefined) {
      if (legacyCodexPaneVar(config.value)) legacyPaneEnv = true;
      else {
        panePolicy ||= CODEX_PANE_ENV.includes(config.value);
        args.push(...input.slice(i, i + config.count));
      }
      i += config.count - 1;
      continue;
    }
    if (resume.engine === "agy" && ["-i", "--prompt-interactive", "-p", "--print", "--prompt"].includes(key)) {
      if (prompt !== undefined) throw new Error("Ambiguous worker resume prompt");
      promptFlag = key;
      prompt = arg.includes("=") ? arg.slice(key.length + 1) : input[++i];
    } else if (VALUES.has(key) || (resume.engine === "codex" && key === "-c")) {
      args.push(arg);
      if (!arg.includes("=")) {
        if (input[i + 1] === undefined) throw new Error("Incomplete worker resume flags");
        args.push(input[++i]);
      }
    } else if (SWITCHES.has(key)) args.push(arg);
    else if (arg.startsWith("-r") && resume.engine === "claude") continue;
    else if (arg.startsWith("-")) throw new Error("Unsupported worker resume flags");
    else if (prompt !== undefined) throw new Error("Ambiguous worker resume prompt");
    else prompt = arg;
  }
  if (legacyPaneEnv) {
    if (!panePolicy) args.push(...CODEX_PANE_ENV.flatMap((setting) => ["-c", setting]));
    if (!args.includes("--no-daemon")) args.push("--no-daemon");
  }
  const waits = prompt?.includes(CARD_NEXT) === true;
  if (resume.fresh) {
    if (!prompt) throw new Error("A worker without a card cannot start again");
    return [...args, ...(promptFlag ? [promptFlag] : []), movedNudge(resume.moved ?? resume.engine, waits, prompt)];
  }
  const copy = resume.forkOf ? ["-r", resume.forkOf, "--fork-session", "--session-id", resume.nativeId] : ["-r", resume.nativeId];
  return [...(resume.engine === "codex" ? ["resume", resume.nativeId, ...args] : [...args, ...copy]),
    resume.moved ? movedNudge(resume.moved, waits) : resume.asked ? askedNudge(resume.asked) : resume.blocked ? blockedNudge(resume.blocked) : waits ? `${RESUME_CHECK} ${NO_CARD}` : RESUME_NUDGE];
}
