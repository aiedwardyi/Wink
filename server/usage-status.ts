// The usage_status tool: the Usage page's board as text a bot can read.
import { percentLeft, windowModel } from "../shared/usage-limits.ts";
import { en } from "../src/lib/i18n-catalog.ts";
import type { UsageBoard, UsageBoardAccount, UsageBoardEngineId, UsageBoardWindow } from "../src/lib/usage-board.ts";

const ENGINES = { claude: "Claude", codex: "Codex", grok: "Grok", gemini: "Gemini", muse: "Muse" } as const;
const GEMINI_POOLS = [["gemini:", en["usage.desk.geminiModels"]], ["3p:", en["usage.desk.claudeGptModels"]]] as const;
const MIN = 60_000;

function windowSpan(window: UsageBoardWindow) {
  if (window.kind === "session") return "5h";
  if (window.kind === "week") return "7d";
  if (window.windowMinutes === null) return window.id;
  return window.windowMinutes >= 2880 && window.windowMinutes % 1440 === 0 ? `${window.windowMinutes / 1440}d` : `${Math.round(window.windowMinutes / 60)}h`;
}

function span(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / MIN));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function windowText(window: UsageBoardWindow, now: number, clock: Intl.DateTimeFormat, model?: string) {
  const label = (model ? model + " " : window.id.includes("opus") ? "Opus " : "") + windowSpan(window);
  if (window.resetsAt !== null && window.resetsAt <= now) return `${label} ${percentLeft(window)}% left, reset passed (awaiting a fresh report)`;
  const head = `${label} ${percentLeft(window)}% left${window.usedPercent >= 100 ? ", Limit reached" : ""}`;
  if (window.resetsAt === null) return `${head}, reset time unknown`;
  return `${head}, resets ${clock.format(window.resetsAt)} (in ${span(window.resetsAt - now)})`;
}

function unavailable(account: UsageBoardAccount) {
  if (account.codexPromo) return "unavailable: API credit promo";
  if (account.signIn === "signed-out") return "unavailable: signed out";
  if (account.signIn === "free") return "free plan";
  if (account.signIn === "payment-due") return account.trialEnded
    ? [en["chatNotice.trialEnded"], account.paymentUrl].filter(Boolean).join(" ") : "unavailable: subscription payment past due";
  if (account.signIn === "verify" && account.verifyUrl) return `verify your account at ${account.verifyUrl}`;
  if (account.signIn === "cli-missing") return "unavailable: engine CLI not installed or not answering";
  if (account.signIn === "signing-in") return "unavailable: signing in";
  if (account.signIn === "unknown") return "unavailable: sign-in not confirmed yet";
  if (account.signIn === "draining") return "unavailable: signing out";
  return null;
}

function accountLine(engine: UsageBoardEngineId, account: UsageBoardAccount, now: number, clock: Intl.DateTimeFormat) {
  const name = `${account.name}${account.main ? " (Main)" : ""}`;
  const off = unavailable(account);
  if (off) return `- ${name}: ${off}`;
  if (account.credit) return `- ${name}: API credit, no plan limits`;
  if (!account.windows.length) return `- ${name}: no usage report yet`;
  const age = account.observedAt === null ? "" : `; reported ${span(now - account.observedAt)} ago`;
  const pools = engine === "gemini" ? account.poolWindows : undefined;
  const windows = pools?.length
    ? GEMINI_POOLS.flatMap(([prefix, lane]) => pools
      .filter(window => window.id.startsWith(prefix))
      .map(window => `${lane} ${windowText(window, now, clock)}`))
    : account.windows.map(window => windowText(window, now, clock, engine === "codex" ? windowModel(window.id, account.windows) : undefined));
  return `- ${name}: ${windows.join("; ")}${age}`;
}

export function usageStatusText(board: UsageBoard, timeZone: string) {
  const clock = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (!board.engines.length) return "No engine accounts on the Usage page yet.";
  const engines = board.engines.map((engine) =>
    [`${ENGINES[engine.engine] ?? engine.engine}:`, ...engine.accounts.map((account) => accountLine(engine.engine, account, board.at, clock))].join("\n"));
  return [`Usage page now (${clock.format(board.at)}, ${timeZone}). Percent is what is LEFT.`, ...engines,
    "Use Main, then the Settings order; switch only when one is out or the user asks."].join("\n");
}
