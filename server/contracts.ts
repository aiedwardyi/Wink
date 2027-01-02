// Canonical harness contracts — ported from upstream
// (apps/server/src/provider/ProviderDriver.ts, Services/ProviderAdapter.ts,
// packages/contracts/src/{provider,providerInstance,providerRuntime}.ts),
// de-Effect-ed: Promises instead of Effect, listener callbacks instead of
// Stream. The shapes and names are kept so the two codebases stay mutually
// readable.

import { CLI_FAILURE, type SafetyEngine } from "../shared/chat-error.ts";
import type { ModelDestinations } from "../shared/local-models.ts";
import type { ToolDetail } from "../shared/tool-detail.ts";
import type { TurnTrace, UsageObserver } from "./turn-timing.ts";
import type { voiceTurn, VoiceTurn } from "./voice-answer.ts";

type DriverKind = string;
export type InstanceId = string;
export type ThreadId = string;
type TurnId = string;
export type CloudBackend = "box" | "vps";

export type ProviderErrorCode =
  | "missing_cli"
  | "invalid_credentials"
  | "inactive_subscription"
  | "quota_or_region_restriction"
  | "upstream_outage"
  | "model_catalog_outage";

/** Reasoning-effort levels, ascending. A union of everything any engine
 * accepts or stored selections may contain; each driver declares what it offers. */
export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Narrow untrusted API/config input before it becomes a model selection. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

// ── model selection ────────────────────────────────────────────────────
// "Which model" is a data value carried on the request, never a service
// binding (upstream ModelSelectionWire). instanceId is the routing key.
export interface ModelSelection {
  instanceId: InstanceId;
  model: string;
  /** Missing on existing records, where it continues to mean pinned. */
  mode?: "automatic" | "pinned";
  /** Optional: no effort means no flag, and the CLI keeps its own default. */
  effort?: EffortLevel;
}

// ── instance configuration envelope ────────────────────────────────────
// `driver` is any slug — NOT validated against known drivers; unknown
// drivers round-trip and surface as unavailable shadow snapshots so a
// config from a newer build downgrades safely.
interface InstanceConfig {
  account?: import("./account-policy.ts").AccountContext;
  driver: DriverKind;
  displayName?: string;
  accentColor?: string;
  environment?: Record<string, string>;
  enabled?: boolean;
  config?: unknown;
}

export type InstanceConfigMap = Record<InstanceId, InstanceConfig>;

// ── canonical runtime events ───────────────────────────────────────────
// Subset of upstream's 49-member ProviderRuntimeEvent union — the ~12 types
// the recipe says to start with, sharing one base. `raw` carries the
// native protocol message when a consumer needs to see behind the
// normalization.
interface RuntimeEventBase {
  [voiceTurn]?: VoiceTurn;
  eventId: string;
  provider: DriverKind;
  providerInstanceId?: InstanceId;
  threadId: ThreadId;
  createdAt: string;
  turnId?: TurnId;
  itemId?: string;
  requestId?: string;
  raw?: { source: string; payload: unknown };
}

export type RuntimeEvent = RuntimeEventBase &
  (
    | { type: "session.started"; sessionId: string | null; model?: string | null }
    | { type: "session.exited"; reason?: string }
    /** The engine shortened its own session at `point` tokens; prompt: the running turn's; chatBack: it got the chat back there, false for only a part of it. */
    | { type: "session.compacted"; sessionId: string | null; prompt?: { first: number; last: number }; point?: number; chatBack?: boolean }
    | { type: "turn.started" }
    | { type: "turn.notice"; notice: "codex-astra-update" | "codex-astra-fallback" }
    | { type: "turn.stage"; stage: "setup" | "prompt-sent" | "finishing" | "system" }
    | {
        type: "turn.retrying";
        /** 1-based: the retry about to be launched (1 = first relaunch). */
        attempt: number;
        delayMs: number;
        /** Why this failure was judged retry-worthy (classifyError's reason). */
        reason: string;
        /** Total tries, first launch included; unset means RETRY_MAX_ATTEMPTS. */
        maxAttempts?: number;
      }
    | {
        type: "turn.completed";
        ok: boolean;
        /** Actual model when an attempt can fall back to another one. */
        model?: string;
        stopReason?: string | null;
        cost?: number | null;
        denials?: string[];
        /** THIS turn's token total, as the provider reports it at the end.
         * The one figure the harness accumulates — thread.token-usage.updated
         * is a live indicator whose meaning differs per driver (a per-call
         * delta, a thread total, a per-step figure) and must never be summed. */
        usage?: { input: number; output: number; cachedInput?: number };
        /** Native prompt of the turn's first and latest main model calls,
         * cache reads and writes included. One call each, never a sum. */
        prompt?: { first: number; last: number };
        /** The model's context window, as the engine itself reports it. */
        contextWindow?: number;
        /** The provider took this turn's prompt into its session before the
         * turn ended, so the session holds it even when the turn did not. */
        promptAccepted?: boolean;
        /** Session that accepted the prompt before the driver could announce it. */
        acceptedSession?: { sessionId: string; model: string };
        /** Refused as too long: the session is given up, and what the turn carried waits for the next one. */
        tooLong?: true;
      }
    | {
        type: "item.started";
        itemType: "tool" | "reasoning";
        title?: string;
        summary?: string;
        /** digest of the full call, which `title` cuts */
        inputDigest?: string;
        /** Claude Code tool name, when the engine says the kind. */
        verb?: string;
        /** files the call is changing, when the engine names them before it finishes */
        writes?: string[];
      }
    | { type: "item.updated"; itemType: "tool" | "reasoning"; tokens?: number | null }
    | {
        type: "item.completed"; itemType: "tool"; ok: boolean; summary?: string; durationMs?: number; detail?: ToolDetail; writes?: string[]; errorCode?: string;
        /** a test, build, lint or typecheck run and its exit code, from engines that report one (drivers/shell-exit.ts): its short scrubbed name, a key for the whole command */
        shell?: { command: string; key: string; exitCode: number };
        /** the link of the pull request this call opened */
        pr?: string;
      }
    | { type: "item.completed"; itemType: "assistant_text"; text: string; summarized?: boolean; phase?: "commentary" | "partial_answer" | "final_answer"; /** the engine said the turn ends on these words */ last?: boolean; /** cut by a line the engine read */ beforeLine?: true; /** Voice turns only, where one text joins several steps: the last step's own words, or null when they cannot be told apart. */ final?: string | null }
    | { type: "content.delta"; streamKind: "assistant_text" | "reasoning_text"; delta: string }
    | {
        type: "request.opened";
        requestType: "permission" | "question";
        tool: string;
        summary: string;
        /** digest of the full call, which `summary` cuts */
        inputDigest?: string;
        choices?: string[];
        approvalScope?: "local-computer";
        /** the whole text `summary` was cut from; absent when nothing was cut */
        full?: string;
        /** the whole tool call the guard judges; `summary` is cut for display */
        action?: string;
        /** why a tool call carries no `action` */
        actionRefused?: "too-large" | "unreadable";
        /** asked by background work after its turn settled; nobody is there to see a card */
        background?: boolean;
        /** asked by an Auto turn nobody started, or by work such a turn left running */
        unattended?: boolean;
        /** asked by a webhook run or by background work it left running */
        webhook?: boolean;
      }
    | {
        type: "request.resolved";
        behavior: "allow" | "deny" | "answer";
        /** who decided: a person, auto mode, the ask's own timeout, the
         * harness (turn ended / settings changed), or nobody — the answerer
         * was already gone and the action never ran */
        source: "user" | "auto" | "timeout" | "system" | "unavailable" | "peer";
        approvalScope?: "local-computer";
      }
    | { type: "thread.token-usage.updated"; input: number; output: number; cachedInput?: number }
    /** The account's subscription windows as the provider last reported
     * them. Per account, not per thread: the harness keeps the newest
     * report per instance. Only sent when the provider actually says how
     * full a window is, never derived from token counts. */
    | { type: "account.rate-limits.updated"; windows: RateLimitWindow[]; observedAt?: string; singleWindow?: boolean; planType?: string }
    // `setup: true` marks a failure the user fixes by installing or
    // configuring something, not by retrying — the UI offers setup instead.
    // `signIn` offers that card for an account or permission error when
    // the snapshot has no authenticated field.
    // `usageLimit` marks the expected one: the account spent its
    // subscription window. `resetsAt` is epoch ms, null when unreported.
    // `signedOut` marks a confirmed sign-out of this account (Claude and Codex only).
    // `paymentDue` marks a subscription the CLI refuses until it is paid (Claude and Codex only).
    // `planSpent` marks a plan the provider itself reports as used up (Grok, Gemini and Muse only).
    // `accountRefused` marks a signed-in account its provider refuses; `message` is the provider's own line, shown as written (Gemini only).
    // `keyModelUnavailable` marks a model Google answered free-tier limit: 0 for on a Gemini API key.
    | { type: "runtime.error"; message: string; setup?: boolean; signIn?: boolean; signedOut?: boolean; accountRefused?: boolean; permissionDenied?: true; safetyRefusal?: SafetyEngine; paymentDue?: boolean; planSpent?: boolean; keyModelUnavailable?: string; folder?: string; usageLimit?: { resetsAt: number | null; model?: boolean; planModel?: boolean }; loginKey?: string; effectiveModel?: string }
  );

/** One subscription usage window (a 5-hour session, a week) as the provider
 * reports it. `usedPercent` is 0-100 and may exceed 100 on accounts that
 * allow overage; `resetsAt` is epoch milliseconds, null when the provider
 * gave a fill level but no reset time. */
export interface RateLimitWindow {
  /** provider's own window id, e.g. "five_hour" or "seven_day" */
  id: string;
  usedPercent: number;
  resetsAt: number | null;
  windowMinutes?: number;
  /** Spent in its most used pool while another pool of the same window still has room (Antigravity). */
  otherPoolLeft?: boolean;
  /** When it was read, for a window kept from an earlier report. */
  observedAt?: string;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;

/** What became of an answer to an ask. `allowed-once` grants only the
 * asked-about action — broadening ("always allow") stays a separate,
 * explicit step. `unavailable` is the fail-closed default: no answerer,
 * no action. */
export type RequestOutcome = "allowed-once" | "rejected" | "answered" | "unavailable";

// ── adapter contract (upstream ProviderAdapterShape, promise-flavored) ──
// The conversation runtime every provider is flattened into. streamEvents
// becomes onEvent(listener) → unsubscribe; sessions start implicitly on
// the first turn (the agentcal per-turn-process model) with resumeCursor
// carrying the provider-native continuation (e.g. a claude session id).
export interface SendTurnInput {
  ephemeral?: boolean;
  [voiceTurn]?: VoiceTurn;
  /** Check a claimed continuation again after the Codex handshake, before sending history. */
  canContinue?: () => boolean;
  expectedIdentity?: string;
  exactModel?: string;
  onPromptSent?: (prompt?: string) => void;
  /** The chat for a session that shortens itself, in parts; `prompt` is what the running turn measured. */
  chatBack?: (prompt?: { first: number; last: number }, reportedAt?: number) => string[];
  wakeChatBack?: SendTurnInput["chatBack"];
  /** Resting notes found and marks put on a reply while the turn runs; given() counts them as handed over and returns the way to take that back. */
  noteBack?: () => { text: string; given(): () => void } | undefined;
  trace?: TurnTrace;
  threadId: ThreadId;
  text: string;
  model?: string;
  effort?: EffortLevel;
  /** Claude only: launch with --setting-sources project. */
  leanStartup?: boolean;
  resumeCursor?: unknown;
  /** Model that opened the cursor, for a provider that can fall back before dispatch. */
  resumeModel?: string;
  /** Portable prompt used only when a remembered provider session cannot load. */
  resumeFallback?: { text: string; freshSystem?: () => string };
  /** The chat's line when the model refuses the text as too long, none when nobody looks for an answer.
   * `ran`: the turn already did something. `resumed`: an earlier session took the text. */
  tooLong?: (turn: { ran: boolean; resumed: boolean }) => string | undefined;
  /** Kept in the portable text too, in case the terminal cannot take earlier items. */
  nativeHistory?: { before: string; lines: readonly { role: "user" | "assistant"; text: string }[] };
  /** Prefix also carried in text for Codex app-servers without native injection. */
  nativeReplayPrefix?: string;
  /** A room turn: its native session ends with the turn. */
  hosted?: true;
  /** Prior turns for transcript-replay providers (API-backed drivers). */
  transcript?: Array<{ role: "user" | "assistant"; text: string }>;
  /** Bot persona (name/title/description) as a system prompt. */
  system?: string;
  /** Codex only: trusted system diff prefix, separate from user text. */
  systemUpdate?: string;
  /** Every saved note, also those `system` has no room for: a resumed session is never told one of these was removed. */
  savedNotes?: string;
  /** The bot's Ask for approval / Auto chip. Omitted keeps the driver's own mode. */
  approval?: "ask" | "auto";
  /** No file edits or shell, whatever the approval mode. Only for drivers with capabilities.readOnlyTurns. */
  readOnly?: true;
  /** A person wrote it, so it must not end without a word. Only for drivers with capabilities.ownToolsOnly. */
  typed?: boolean;
  /** A person is present for this turn. Only then does background work it
   * starts keep Auto approvals for desktop control after it settles. */
  attended?: boolean;
  /** The turn carries a webhook's outside text, so background work it starts does too. */
  webhook?: boolean;
  /** Per-bot integrations the driver may hand to the agent as tools. */
  integrations?: {
    /** A local stdio bridge owns the remote Composio transport. Keeping the
     * bridge harness-controlled lets it turn connection requests into trusted
     * chat cards consistently across provider CLIs. */
    composio?: { command: string; args: string[]; env: Record<string, string> };
    /** Cloud computer, reached through OpenMausBot's REST-to-MCP adapter.
     * `control` is the harness's loopback who-is-driving endpoint: the
     * adapter consults it so a person who takes the wheel in the panel
     * pauses the bot's hands mid-turn instead of typing over them. */
    computer?: {
      kind?: "box";
      boxId: string;
      token: string;
      control?: { url: string; token: string };
    };
    /** Direct stdio connection to a Cua Driver MCP server (host, sandbox, or
     * VPS). `scope` is set only for the user's host desktop; isolated and
     * remote computers intentionally omit it so host-only approval rules
     * cannot change their semantics. */
    localComputer?: {
      command: string;
      args: string[];
      env: Record<string, string>;
      platform?: "darwin" | "linux" | "win32";
      generation?: string;
      scope?: "local-computer";
    };
    /** Peer-agent comms: an MCP proxy (list_bots / ask_bot) that routes back
     * through the harness so this bot can message other bots. The harness
     * owns turns, permissions, and recursion limits; the proxy only forwards. */
    agents?: { command: string; args: string[]; env: Record<string, string> };
    /** Physical Android phone tools over authorized USB debugging. */
    phone?: { command: string; args: string[]; env: Record<string, string> };
    /** Optional browser MCP endpoint supported by the driver. */
    browser?: { command: string; args: string[]; env: Record<string, string> };
    /** dweb network daemon: an MCP proxy exposing dweb status, repo, and
     * opencode model access as tools. url is the dweb HTTP base. */
    dweb?: { url: string };
    /** Optional read-only bridge to this bot's Orbit terminal. The proxy
     * binds the bot id from its launch environment and exposes no writes. */
    terminal?: { command: string; args: string[]; env: Record<string, string> };
  };
  cwd?: string;
}

/** The turn a speculative prepare warms for; the driver rechecks it against the real SendTurnInput at take. */
export type PrepareTurn = Pick<SendTurnInput, "threadId" | "model" | "effort" | "resumeCursor" | "approval" | "integrations" | "cwd"> & {
  depth: 0 | 1 | 2;
  captured: import("./drivers/warm-pool.ts").Captured;
};

/** The focused bot's thread and settings; Claude re-opens that thread's closed session on them.
 *  `fresh` is the spawn shape of a thread whose next turn starts a new session; Claude starts it ahead of Send.
 *  `resume` is the stored session's shape, for a driver that kept no plan of it (after a restart). */
export type PrepareFocus = Pick<SendTurnInput, "threadId" | "model" | "effort" | "approval"> & {
  fresh?: Pick<SendTurnInput, "integrations" | "cwd" | "leanStartup">;
  resume?: Pick<SendTurnInput, "integrations" | "cwd" | "leanStartup" | "resumeCursor">;
};

export interface TurnStartResult {
  turnId: TurnId;
}

export interface ProviderAdapter {
  readonly provider: DriverKind;
  readonly capabilities: {
    sessionModelSwitch: "in-session" | "unsupported";
    /** True when sendTurn consumes SendTurnInput.transcript directly. */
    transcriptReplay?: boolean;
    /** False when session.started IDs cannot resume later turns. */
    resumeCursor?: boolean;
    /** True when a resumed session keeps following the system text it
     * started with, so the harness must send later changes in the turn text. */
    pinnedSystem?: boolean;
    /** True when turn.completed `usage.input` is the final prompt size, so it
     * can be compared against the model window. Opt-in: an agentic CLI reports
     * the invocation total instead (every tool round's cache read summed),
     * which reads as many times the window on a session nowhere near full. */
    turnInputIsPromptSize?: boolean;
    /** True when the driver mounts turn.integrations.agents as MCP tools —
     * the harness only offers agents tooling (and prompts about it) to
     * drivers that can actually hand it to the agent. */
    agentsMcp?: boolean;
    /** True when the driver mounts turn.integrations.computer (the box's
     * screenshot/click tools). Same rule as agentsMcp: a bot must never be
     * told it has a computer whose tools its driver cannot mount — it
     * burns turns hunting for tools that aren't there. */
    computerMcp?: boolean;
    /** True when the driver mounts turn.integrations.composio (the user's
     * connected apps). Same rule again: a key in the config says the user
     * HAS those connections, not that this driver can reach them. */
    composioMcp?: boolean;
    /** True when the driver can mount the first-party physical-phone MCP. */
    phoneMcp?: boolean;
    /** True when the driver can mount the built-in browser MCP. Same rule:
     * a bot must never be told it has a browser its driver cannot hand it. */
    browserMcp?: boolean;
    /** True when a turn has only its CLI's own tools: Wink's terminal and dweb stay out too. */
    ownToolsOnly?: boolean;
    /** True when the driver forwards the account's subscription windows
     * (account.rate-limits.updated). The Usage screen tells the user an
     * engine without it does not report a limit, rather than guessing one. */
    rateLimits?: boolean;
    /** True when this engine accepts images in the prompt — gates image
     * paste in the composer. Same rule as computerMcp: never offer an
     * attachment an engine cannot open (a bot told it has an image it
     * cannot read burns the turn). */
    images?: boolean;
    /** Effort levels this driver can pass to its CLI, ascending. Absent =
     * the driver cannot set effort, so the app never offers the control —
     * same rule as computerMcp: never show a knob the driver cannot turn. */
    effortLevels?: readonly EffortLevel[];
    /** True when the driver keeps a live session across turns and can take
     * a user message MID-TURN (delivered before the model's next call —
     * "steer"). */
    queueing?: boolean;
    /** Private Send now interrupts the step and drains the queued input. */
    interruptOnSend?: boolean;
    /** True when `steer` calls its `consumed` callback, so the caller can
     * tell a message the model took in from one a Stop or failure dropped. */
    steerConsumed?: boolean;
    /** True when the driver honours SendTurnInput.readOnly. */
    readOnlyTurns?: boolean;
    /** True only when local MCP calls can reach the human approval channel.
     * Full-auto/bypass provider instances must leave this false. */
    localComputerMcp?: boolean;
    /** False when this instance can never ask before an edit or command
     * (print mode, fullAuto, bypassPermissions), so the composer drops its
     * Ask for approval / Auto chip. Absent keeps the chip. */
    askApproval?: boolean;
  };
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  /** What this turn may do, from the same values the driver sets its flags with; the prompt states it. Only the box agent omits it (its box never asks); turn-access.test scans the rest. */
  access?(turn: import("./drivers/turn-access.ts").AccessTurn): import("./drivers/turn-access.ts").TurnAccess;
  interruptTurn(threadId: ThreadId, turnId?: TurnId, reason?: "sendNow"): Promise<void>;
  /** End this running turn as a clean finish, through the driver's own
   * interrupt. Absent = the turn runs on to its natural end. */
  endTurn?(threadId: ThreadId, turnId: TurnId): Promise<void>;
  /** Answer a pending ask. Resolves with what actually happened — never
   * throws for an ask that is no longer there: `unavailable` means nobody
   * could take the answer (the turn ended, the broker died, the driver
   * has no asks), and the caller treats it as a deny. Callers branch on the
   * outcome, not on prose. */
  respondToRequest(
    threadId: ThreadId,
    requestId: string,
    decision: { behavior: "allow" | "deny" | "answer"; message?: string },
  ): Promise<RequestOutcome>;
  /** Deliver a user message into the RUNNING turn on this thread. Resolves
   * false when there is no live turn to steer (the caller then sends it as
   * a normal turn). Only drivers with `capabilities.queueing` implement it.
   * After a true, `consumed` (with `capabilities.steerConsumed`) is called
   * once: true when the model took the message in, false when it never will.
   * `afterReply` is true only when the reply the steer joined had already
   * finished before the model took the steer in. `unproven` is true when the
   * engine did not say when it read the line, so a text begun after it may
   * not have seen it. `fromUser` marks the user's
   * own words, which a Claude turn that has shown nothing may restart on;
   * `peerTurn` skips that restart. `typed` marks a line from Wink's own
   * screens, which may move a running command to the background; until that
   * command's result was told, a line for another `approval` gets false. A
   * line for "ask" never joins a turn that runs on "auto". */
  steer?(threadId: ThreadId, text: string, consumed?: (taken: boolean, afterReply?: boolean, unproven?: boolean) => void, opts?: { fromUser?: boolean; peerTurn?: boolean; typed?: boolean; approval?: "ask" | "auto" }): Promise<boolean>;
  /** Lets a reply go out that still waits to hear whether the turn ends on it. */
  releaseReply?(threadId: ThreadId): void;
  /** Move the RUNNING turn on this thread to this effort. True only when the
   * turn's next model call carries it; false leaves the turn as it was. */
  applyEffort?(threadId: ThreadId, effort: EffortLevel): Promise<boolean>;
  /** True while this driver still owns the thread — the same `active` entry
   * sendTurn throws "a turn is already running on this thread" on. It
   * outlives the harness's own busy flag: a cancelled turn keeps the entry
   * until it settles, so this is the only honest answer to "can a new turn
   * start here". A driver must drop the entry BEFORE it emits
   * turn.completed, or the queue drain that runs on that event sees a thread
   * that is already free as still taken. */
  hasSession(threadId: ThreadId): boolean;
  /** True while the thread's live session still runs background work (a
   * backgrounded subagent or command) that would die with it. Absent = false. */
  hasBackgroundWork?(threadId: ThreadId): boolean;
  /** The pinned system that survives a native shortening without the turn reminders. */
  sessionSystem?(threadId: ThreadId, sessionId: string): string | undefined;
  /** True while a background task started by a webhook turn is still live on this thread. */
  hasWebhookBackgroundWork?(threadId: ThreadId): boolean;
  /** Ends the thread's native session and resolves once it has exited. Only team room asks call it. */
  endSession?(threadId: ThreadId): Promise<void>;
  stopAll(): Promise<void>;
  onEvent(listener: RuntimeEventListener): () => void;
}

// ── provider snapshot (upstream ServerProviderShape, reduced) ────────────
export interface ProviderSnapshot {
  /** "checking": the first probe has not answered yet; never saved. */
  state: "available" | "unavailable" | "checking";
  reason?: string;
  /** True for a failed CLI lookup, false when the CLI failed to answer. */
  cliMissing?: boolean;
  authenticated?: boolean;
  authChecked?: boolean;
  /** Its sign-in check is still out: the row reads "checking"; never saved. */
  signInPending?: boolean;
  retainedSignIn?: boolean;
  /** Email or account name of the sign-in, read from the CLI's own status or auth file. */
  account?: string;
  accountIdentity?: string;
  accountAuthenticated?: boolean;
  version?: string | null;
  /** How this instance is paid for, when the driver can tell: a reported
   * cost on a subscription is notional and the UI labels it as such. */
  billing?: "metered" | "subscription";
  planType?: string;
}

// ── engine install descriptor ───────────────────────────────────────────
// How a user gets this engine onto their machine. Declared by the driver so
// that adding a provider stays "one file in drivers/ plus a registration":
// onboarding, the model picker, and settings all render from this instead of
// hardcoding per-engine copy in the UI.
//
// Installing is rarely the whole job — most CLIs then need an interactive
// sign-in, which is why signInCommand exists and why the UI sends people to a
// terminal rather than trying to shell out silently.
export interface EngineInstall {
  /** One-liner per platform. Omit a platform that has no such command —
   * the UI falls back to docsUrl rather than offering something that
   * cannot work there (a curl|bash line is not a Windows command). */
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  /** Docs or download page. The only route for GUI-installed engines. */
  docsUrl?: string;
  /** Interactive sign-in run after installing, when install isn't enough. */
  signInCommand?: string;
  /** A printed URL with `?code=` is kept only on `authHosts` (device links). */
  login?: { args: string[]; deviceArgs?: string[]; deviceEnv?: Record<string, string>; env?: Record<string, string>; authHosts?: string[] };
  logout?: string[];
  /** `command` needs npm on PATH, so the UI can say so when Node is absent. */
  needsNode?: boolean;
}

// ── driver SPI (upstream ProviderDriver — a plain record, not a service) ─
// `create` owns ALL per-instance state; two create calls share nothing.
// Failures must reject, never throw synchronously — the registry downgrades
// a rejection to an unavailable shadow snapshot.
export interface ModelCatalog extends ModelDestinations {
  default: string;
  options: Array<{
    id: string;
    label: string;
    /** the open model underneath, when the name is Wink's own */
    builtOn?: string;
    effortLevels?: readonly EffortLevel[];
    custom?: boolean;
    loaded?: boolean;
    /** total context window in tokens, when the driver knows it — sizes
     * the model-facing rebuild (server/context-rebuild.ts). Unknown falls
     * back to a pattern table over the model id, then a conservative default. */
    contextWindow?: number;
  }>;
}

export interface DriverCreateInput<Config> {
  account?: import("./account-policy.ts").AccountContext;
  waitForLogin?(): Promise<unknown> | undefined;
  deferAccountAuth?: boolean;
  deferCatalog?: Promise<void>;
  cachedModels?: { key: string; models: ModelCatalog };
  instanceId: InstanceId;
  /** registry.incarnation(instanceId) for this instance; Captured.incarnation must equal it. Absent outside the registry (tests): the driver mints its own. */
  incarnation?: string;
  displayName: string | undefined;
  environment: Record<string, string>;
  enabled: boolean;
  config: Config;
}

// ── read-only side fork (quick helper) ─────────────────────────────────
export interface SideInput {
  threadId: ThreadId;
  text: string;
  /** the main turn's open tools and written files (side-live-state.ts); a fork sends it ahead of `text` */
  live?: string;
}

export type SideEvent =
  | { type: "session"; id: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; path?: string }
  /** files a Grep or Glob result listed */
  | { type: "found"; paths: string[] }
  | { type: "done"; ok: boolean; text: string; usage?: { input: number; output: number; cachedInput?: number } };

/** One live fork process. What `live` names is swept at boot if Wink dies first. */
export interface SideHandle {
  readonly live: { pid: number; procStart: number; cwd: string; tempDir: string; forkSessionId?: string; configDir?: string; mcpLogDir?: string };
  onEvent(listener: (event: SideEvent) => void): () => void;
  /** Ends stdin, kills the tree after `graceMs` (0 = now); resolves once it exited and its temp dir is gone. */
  close(graceMs?: number): Promise<void>;
}

/** A short answer without tools on the bot's own model; no model means the engine's text model. */
export type QuickText = { model?: string; effort?: string };
/** This engine cannot give a `quick` answer without tools: the bot's normal turn has to. */
export class NeedsTurn extends Error {}

export interface ProviderInstance {
  readonly account?: import("./account-policy.ts").AccountContext;
  accountBusy?(): boolean;
  matchesLogin?(): boolean | undefined;
  /** Whether this loaded account has completed a turn with a staged replacement. */
  confirmedModel?(model: string): boolean;
  /** The expected dispatch model for context planning when a replacement is temporarily unavailable. */
  modelForTurn?(requested: string): string;
  setAccountBlocked?(blocked: boolean): void;
  invalidateAccount?(): void;
  readonly instanceId: InstanceId;
  readonly driverKind: DriverKind;
  readonly displayName: string | undefined;
  /** True keeps its row out of every list, unless a bot runs on it. */
  hidden?(): boolean;
  readonly enabled: boolean;
  readonly models: ModelCatalog;
  readonly modelCacheKey?: string | null;
  /** Completes when a background catalog discovery started during create(). */
  readonly modelsReady?: Promise<void>;
  /** Refresh a live catalog without recreating the provider instance. */
  refreshModels?: () => Promise<void>;
  readonly subscriptionModels?: ReadonlySet<string>;
  /** Its server can change the model's window while Wink runs: asked before each turn is planned. */
  readonly refreshWindow?: () => Promise<void>;
  /** A turn found its server gone or back: hidden() and snapshot() already say so. */
  onServerChanged?(listener: () => void): void;
  /** Qualify a legacy bare slug with its live host. Null means a known host was lost. */
  resolveLocalModel?(model: string): Promise<string | null | undefined>;
  loginConfig?(): { cli: string; env: Record<string, string | undefined> };
  /** When CLI logout fails, returns whether the fallback finished signing out. */
  signOutWithoutCli?(failure: import("./engine-login.ts").LoginCapture["error"]): Promise<boolean>;
  /** A sign-in is starting. Resolves when it can proceed, with a callback for its outcome. */
  signingIn?(): Promise<(succeeded: boolean) => void>;
  /** Fresh subscription login proof for a wait, bounded by the existing auth check. */
  subscriptionIdentity?(): Promise<string | undefined>;
  canRecoverSignOut?(): boolean;
  /** Runs `work` alone on this login right after a sign-in check that ends after the call, with that check's answer; a check asked meanwhile starts after `work`.
   * Where checks and the logout share one line (Claude), a sign-out compares and logs out in `work`. */
  afterSignInCheck?<T>(work: (answer: Pick<ProviderSnapshot, "authenticated" | "account" | "accountIdentity" | "accountAuthenticated" | "reason">) => Promise<T>, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<T>;
  /** A focus refresh may wait on this login's verification without starting a new check. */
  joinSignInCheck?(signal: AbortSignal): Promise<Pick<ProviderSnapshot, "authenticated" | "account" | "reason">>;
  /** Its logout command succeeded: whatever sign-out was still pending is done. */
  signedOutByCli?(): void;
  /** A turn changed its sign-in (the CLI refused what is saved, or a turn went through), or a slow check answered: snapshot() now reads this, with no check. */
  onSignInChanged?(listener: (signIn: Pick<ProviderSnapshot, "authenticated" | "account" | "reason">) => void): () => void;
  readonly adapter: ProviderAdapter;
  /** `rescan` = the user asked (Check again, saved a CLI): probes that
   * would start WSL are allowed to, where a passive refresh may not.
   * `refresh` = a page refocus: re-check sign-in, never start WSL. */
  snapshot(opts?: { rescan?: boolean; refresh?: boolean }): Promise<ProviderSnapshot>;
  /** Cheap one-shot text call (upstream TextGeneration) — titles, summaries. */
  /** `ephemeral` asks the CLI not to keep a session transcript, `lean` to skip the owner's customizations, where it can.
   * `system` replaces the CLI's own long instructions, where it can. `onModel` names the model that answered, where the engine says so. */
  generateText?(prompt: string, opts?: { timeoutMs?: number; signal?: AbortSignal; ephemeral?: boolean; lean?: boolean; model?: string; fallbackModel?: string; system?: string; quick?: QuickText; onUsage?: UsageObserver; onModel?: (model: string) => void }): Promise<string>;
  /** Starts the process a `quick` text call with this same shape will answer from, ahead of its prompt. */
  keepText?(opts: { system?: string; quick: QuickText }): void;
  /** Runs the engine's CLI for work nobody pressed: throws while the sign-in that made such a run wait for one is unchanged. */
  unattended?<T>(run: () => Promise<T>): Promise<T>;
  /** the model and default deadline generateText runs on, for telemetry */
  readonly textModel?: string;
  readonly textTimeoutMs?: number;
  /** A read-only copy of the thread's live session answering one ask; null before the thread ever spawned. */
  fork?(input: SideInput): SideHandle | null;
  /** Isolated, tool-free permission review on this same provider. Kept
   * separate from generateText so the UI never infers a security capability
   * from a generic helper that may expose prompts in argv or lack approvals. */
  reviewPermission?(prompt: string, signal?: AbortSignal): Promise<string>;
  /** Opt-in handshake/CLI prepare for the focused bot only. Not used at boot. */
  prepare?(turn?: PrepareTurn, focus?: PrepareFocus): Promise<void>;
  /** The Captured this instance last computed itself (snapshot or capture), only while still current:
   *  same pool generation, non-empty identity, enabled, not disposed; otherwise null.
   *  Synchronous and memory only: no file, process or login read. Advisory: prepare, take and the prompt write recheck a fresh capture.
   *  The identity is an in-memory hash: never log it or put it in a response. */
  cachedCapture?(): import("./drivers/warm-pool.ts").Captured | null;
  dispose(): Promise<void>;
}

/** How an engine is presented in the picker rail.
 *  `subscription` — first-party cloud catalog; Custom is extra.
 *  `custom` — no subscription catalog; Custom is the product. */
type EngineAccess = "subscription" | "custom";

export interface ProviderDriver<Config = unknown> {
  readonly driverKind: DriverKind;
  readonly metadata: {
    displayName: string;
    supportsMultipleInstances?: boolean;
    access?: EngineAccess;
  };
  /** How to get this engine installed. Omit for engines that need no local
   * binary (API-key drivers), which is what makes it optional. */
  readonly install?: EngineInstall;
  /** Decode the opaque config envelope; throw on invalid (→ shadow). */
  decodeConfig(raw: unknown): Config;
  defaultConfig(): Config;
  readonly models: ModelCatalog;
  create(input: DriverCreateInput<Config>): Promise<ProviderInstance>;
}

export type AnyProviderDriver = ProviderDriver<any>;

let eventCounter = 0;
// Usage reads cliMissing as Not Installed, so every driver builds this one snapshot.
export const cliNotFound = (cli: string): ProviderSnapshot => ({ state: "unavailable", reason: `\`${cli}\` CLI not found`, cliMissing: true });
// An installed CLI that is slow or failing; only cliNotFound means Install.
export const cliNotAnswering = (cause: keyof typeof CLI_FAILURE = "silent"): ProviderSnapshot => ({ state: "unavailable", reason: CLI_FAILURE[cause], cliMissing: false });
export const newEventId = () => `ev-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`;
export const newId = () => crypto.randomUUID();
