// Per-app consent for Windows host control: the first time a bot wants an app,
// its call waits here until the person answers.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export type AppDecision = "allow" | "once" | "deny";
export type AppAsk = { id: string; botId: string; threadId: string; app: string; label: string };

// Under the loopback request ceiling, so an unanswered ask comes back as a deny.
const ASK_TIMEOUT_MS = 240_000;

export const DECISION_ROUTE = "/api/computer-apps/answer";
/** Only the desktop window's own requests carry this; Electron main adds it, never a page or a tool. */
export const DECISION_HEADER = "x-wink-decision";

export function createAppGate({
  remembered,
  remember,
  asked,
  timeoutMs = ASK_TIMEOUT_MS,
}: {
  remembered: (botId: string) => readonly string[];
  remember: (botId: string, app: string) => void;
  /** Phase 2 renders this as the ask card. */
  asked: (ask: AppAsk) => void;
  timeoutMs?: number;
}) {
  const pending = new Map<string, AppAsk & { turn: string; settle: (decision: AppDecision) => void }>();
  const once = new Map<string, Set<string>>();

  return {
    /** `turn` is the live turn's hold: "Just once" lasts as long as it, and ending it denies what it still waits on. */
    ask(input: Omit<AppAsk, "id">, turn: string): Promise<boolean> {
      if (remembered(input.botId).includes(input.app) || once.get(turn)?.has(input.app)) return Promise.resolve(true);
      const ask = { ...input, id: randomUUID() };
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => settle("deny"), timeoutMs);
        timer.unref?.();
        function settle(decision: AppDecision) {
          clearTimeout(timer);
          pending.delete(ask.id);
          if (decision === "allow") remember(ask.botId, ask.app);
          if (decision === "once") once.set(turn, new Set([...(once.get(turn) ?? []), ask.app]));
          resolve(decision !== "deny");
        }
        pending.set(ask.id, { ...ask, turn, settle });
        asked(ask);
      });
    },
    answer(id: string, decision: AppDecision): boolean {
      const ask = pending.get(id);
      if (!ask) return false;
      ask.settle(decision);
      return true;
    },
    pending(): AppAsk[] {
      return [...pending.values()].map(({ settle: _, turn: __, ...ask }) => ask);
    },
    /** A turn's end or Stop: "Just once" lapses and open asks are denied. */
    endTurn(turn: string): void {
      once.delete(turn);
      for (const ask of [...pending.values()]) if (ask.turn === turn) ask.settle("deny");
    },
  };
}

/** The secret behind DECISION_HEADER. It lives in this process and Electron main only: never in an env, a config or a tool's MCP file. */
export function createDecisionProof(secret = randomBytes(24).toString("hex")) {
  const expected = Buffer.from(secret);
  return {
    secret,
    matches(header: string | string[] | undefined): boolean {
      const got = Buffer.from(typeof header === "string" ? header : "");
      return got.length === expected.length && timingSafeEqual(got, expected);
    },
  };
}

/** The person's answer. Bearer tokens open the API for tools too, so only the desktop window's proof decides. */
export function answerAsk(
  gate: Pick<ReturnType<typeof createAppGate>, "answer">,
  proof: Pick<ReturnType<typeof createDecisionProof>, "matches">,
  header: string | string[] | undefined,
  body: { id?: unknown; decision?: unknown } | null,
): { status: number; body: Record<string, unknown> } {
  if (!proof.matches(header)) return { status: 403, body: { error: "Answer from the Wink window on this PC" } };
  const decision = body?.decision;
  if (decision !== "allow" && decision !== "once" && decision !== "deny") return { status: 400, body: { error: "decision must be allow, once or deny" } };
  return gate.answer(String(body?.id ?? ""), decision) ? { status: 200, body: {} } : { status: 404, body: {} };
}
