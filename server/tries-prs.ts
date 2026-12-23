// PR-check tries on an ask's PR: a failed check is a MISS, the same check green after a new commit a HIT, and green again on the same commit NO-READING.
// A check is known by its workflow and name; same-named checks in one look are one reading, failed if any failed, none while any is still running.
import type { MapCheck } from "../shared/map-flow.ts";
import { lastTries, saveTry } from "./tries.ts";
import type { TryResult } from "./tries-read.ts";

type Look = { name: string; workflow?: string; state: MapCheck["state"]; url?: string };

const KEPT = 500;

/** One look at a PR: its head commit and each check's state. */
export interface PrChecks { botId: string; threadId: string; pr: string; head: string; checks: Look[] }
interface Seen { head: string; pass: boolean; open?: { episode: string; tries: number } }
interface PrTriesDeps {
  context(botId: string, threadId: string): { project: string; model: string } | undefined;
  log?(line: string): void;
}

/** A check's link with no sign-in, query or fragment, which an outside CI may sign. */
function plainLink(url: string | undefined): string {
  try {
    const link = new URL(url ?? "");
    return link.protocol === "https:" || link.protocol === "http:" ? `${link.origin}${link.pathname}` : "";
  } catch { return ""; }
}

/** One reading per check name: failed if any same-named check failed, passed if all passed; none while one runs or none gave a reading. */
function readings(checks: Look[]): Array<{ name: string; pass: boolean; url: string }> {
  const named = new Map<string, Look[]>();
  for (const check of checks) {
    if (!check.name) continue;
    const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    named.set(name, [...named.get(name) ?? [], check]);
  }
  return [...named].flatMap(([name, same]) => {
    if (same.some(check => check.state === "pending")) return [];
    const read = same.filter(check => check.state === "pass" || check.state === "fail");
    if (!read.length) return [];
    const failed = read.find(check => check.state === "fail");
    return [{ name, pass: !failed, url: plainLink((failed ?? read[0]!).url) }];
  });
}

export function createPrTries(deps: PrTriesDeps) {
  const seen = new Map<string, Seen>();
  let chain = Promise.resolve();

  // After a restart, the newest saved row for this check stands for the last look.
  const recover = (chat: string, pr: string, name: string, rows: Awaited<ReturnType<typeof lastTries>>): Seen | undefined => {
    const row = rows.findLast(each => {
      if (each.kind !== "pr" || !each.sha || each.chat !== chat) return false;
      try { const [was, check] = JSON.parse(each.episode) as unknown[]; return was === pr && check === name; } catch { return false; }
    });
    return row && { head: row.sha!, pass: row.got === "pass", ...row.got === "fail" ? { open: { episode: row.episode, tries: row.try } } : {} };
  };

  const look = async (input: PrChecks) => {
    let rows: Awaited<ReturnType<typeof lastTries>> | undefined;
    for (const check of readings(input.checks)) {
      const key = JSON.stringify([input.botId, input.threadId, input.pr, check.name]);
      const last = seen.get(key) ?? recover(input.threadId, input.pr, check.name, rows ??= await lastTries(input.botId));
      const pass = check.pass, same = last?.head === input.head;
      const next: Seen = { head: input.head, pass, ...last?.open ? { open: last.open } : {} };
      seen.delete(key);
      seen.set(key, next);
      if (seen.size > KEPT) seen.delete(seen.keys().next().value!);
      let result: TryResult | undefined;
      if (!pass && !(same && !last.pass)) result = same ? "NO-READING" : "MISS";
      else if (pass && last?.open) result = same ? "NO-READING" : "HIT";
      if (!result) continue;
      const open = next.open ??= { episode: JSON.stringify([input.pr, check.name, input.head]), tries: 0 };
      open.tries++;
      if (pass) delete next.open;
      const about = deps.context(input.botId, input.threadId);
      if (!about) continue;
      await saveTry({
        ts: new Date().toISOString(), bot: input.botId, chat: input.threadId, runId: check.url || `${input.pr}@${input.head}`, episode: open.episode, try: open.tries,
        expected: "pass", got: pass ? "pass" : "fail", fixed: result === "HIT", status: "completed", files: [], sha: input.head,
        project: about.project, kind: "pr", check: check.name, result, model: about.model, evidence: check.url || `${input.pr} ${check.name}`,
      }, deps.log);
    }
  };

  return {
    /** Called after each look at an ask's PR; saves in the background, one look at a time. */
    seen(input: PrChecks): void {
      chain = chain.then(() => look(input)).catch(error => deps.log?.(`Tries: could not read PR checks: ${error instanceof Error ? error.message : String(error)}`));
    },
    settled: () => chain,
  };
}
