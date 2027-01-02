export type UsageBoardEngineId = "claude" | "codex" | "grok" | "gemini" | "muse";

export type UsageBoardWindow = {
  id: string;
  kind: "session" | "week" | "other";
  usedPercent: number;
  resetsAt: number | null;
  windowMinutes: number | null;
  otherPoolLeft?: boolean;
};

// [bucket start in epoch minutes, 5h used %, week used %]; null means no reading in that bucket.
export type UsageBoardSample = [minute: number, session: number | null, week: number | null];

export type UsageBoardEvent = {
  seq: number;
  at: number;
  kind: "main" | "auto" | "limit" | "reset" | "moved";
  accountId?: string;
  window?: string;
  from?: string;
  to?: string;
  paneId?: string;
  label?: string;
};

export type UsageBoardRun = { botId: string; bot: string; paneId: string; label: string; state: "busy" | "idle" | "limit" | "starting" };

// `threads`: the chats a busy bot answers in on this account.
type UsageBoardBot = { botId: string; bot: string; busy: boolean; threads?: string[] };

export type UsageBoardAccount = {
  id: string;
  number: number;
  nickname: string | null;
  name: string;
  main: boolean;
  signIn: "ready" | "signing-in" | "signed-out" | "payment-due" | "free" | "verify" | "cli-missing" | "draining" | "unknown";
  // "verify": Google holds the account until it is verified at this link, Google's own.
  verifyUrl?: string;
  paymentUrl?: string;
  trialEnded?: true;
  // "complete": the report lists every window the plan enforces, so a missing session window means the plan has none.
  coverage: "complete" | "unknown";
  windows: UsageBoardWindow[];
  poolWindows?: UsageBoardWindow[];
  observedAt: number | null;
  history: { fine: UsageBoardSample[]; coarse: UsageBoardSample[] };
  bots: UsageBoardBot[];
  // null means unknown (host miss or old host), never "no workers".
  workers: UsageBoardRun[] | null;
  // Counts this boot's sign-in changes, so a client sees one login replace another without being told either.
  login?: number;
  // Runs on the saved OpenAI key: no plan windows, never Main.
  credit?: true;
  codexPromo?: true;
};

export type UsageBoardEngine = {
  engine: UsageBoardEngineId;
  base: string;
  mainId: string;
  // Absent until automatic picks ship; true keeps new work on Main.
  stayOn?: boolean;
  accounts: UsageBoardAccount[];
  // Account ids left out because another row of this engine is the same sign-in, or a base the user signed out; Connections hides them too.
  duplicates?: string[];
  events: UsageBoardEvent[];
};

export type UsageBoard = {
  version: 1;
  revision: number;
  cursor: string;
  // false: history points and events are only the changed ones; upsert them.
  full: boolean;
  at: number;
  runs: "known" | "unknown" | "old-host";
  engines: UsageBoardEngine[];
};

export type UsageBoardFrame = { kind: "usage.board"; revision: number };
