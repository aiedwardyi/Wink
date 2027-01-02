import { z } from "zod";

const snagHeaderSchema = z.object({
  pc: z.string().max(200), named: z.literal(true).optional(), person: z.string().max(200), worker: z.string().max(40),
  event: z.enum(["stalled", "note-lost", "wake-failed", "reply-unwoken"]), minutes: z.int().min(0).max(100_000), count: z.int().positive(),
});

/** Deliverables that are not PRs (pages, sites, docs) never get a built.md line on merge. */
export const BUILT_REMINDER = "Add or edit its built.md line now (PR or not).";

// A stored pane note, split into what a person reads and what only the bot needs.
export type PaneNoteStatus = "done" | "failed" | "blocked";
type PaneNoteAlert = { kind: "stalled"; minutes: number } | { kind: "waiting" } | { kind: "finished" } | { kind: "restarted"; panes: string[] } | { kind: "kept"; panes: string[] } | { kind: "limit"; engine: string; reset: string; planModel?: boolean };
export type PaneNote = {
  pane8: string | null;
  label: string | null;
  /** The task nick from a report header. */
  nick: string | null;
  status: PaneNoteStatus | null;
  /** Wink's own watcher notes; their text is instructions to the bot. */
  alert: PaneNoteAlert | null;
  permission?: "open" | "closed";
  snag?: z.infer<typeof snagHeaderSchema>;
  /** Where orbit-msg saved the full text of a cut report. */
  reportPath?: string;
  /** The sentence from `orbit-msg --report ... --plain`; `body` then holds the rest. */
  plain?: string;
  body: string;
};

// mailboxNoteText: `[pane <8>] [<label>] from <name> (<bot id>): <text>`
const PREFIX = /^\[pane ([0-9a-f]{1,8})\](?: \[([^\]]+)\])?(?: from [^\n]*? \([^()\s]*\):)?[ \t]*/;
// orbit-msg --report: `<STATUS> <NICK> branch=<b> sha=<s> dirty=<d>`; the key=value part tells it from free text like "FAIL BUILD"
const REPORT = /^(DONE|FAIL|BLOCKED) (\S+)((?: [a-z]+=\S*)+)[ \t]*(?:\r?\n|$)/;
const STATUS = { DONE: "done", FAIL: "failed", BLOCKED: "blocked" } as const;
// orbit-msg --plain: the line right under the report header
const PLAIN = /^Plain: ([^\n]*\S[^\n]*)(?:\r?\n|$)/;
// server/mailbox.ts adds it to DONE reports for the bot, above any late-report line
const BUILT_TAIL = new RegExp(`(?:^|\\n)${BUILT_REMINDER.replace(/[.()]/g, "\\$&")}(?=(?:\\n\\(sent \\d{2}:\\d{2} while Wink was closed\\))?$)`);
// electron/terminal-host.mjs stallNoteText and electron/terminal-mailbox.mjs WAITING_NOTE
const STALLED = /^STALLED: no screen change for (\d+) min and no report\./;
const WAITING = /^WAITING: this worker is stuck on an on-screen prompt/;
const FINISHED = /^FINISHED: command ended without a report\./;
// electron/pane-runs.mjs restartNoteText
const RESTARTED = /^RESTARTED: Wink restarted, so these panes you spawned closed mid-run:\n/;
const RESTARTED_PANE = /^- (?:(.+) )?\[pane ([0-9a-f]{1,8})\] in /;
// electron/worker-host-adopt.mjs keptNoteText, when that line is the whole note
const KEPT = /^KEPT RUNNING: ([^\n]+)\.$/;
const KEPT_PANE = /^(?:(.+) )?\[pane ([0-9a-f]{1,8})\] \(/;
// the reset text may hold parens, e.g. "3pm (Asia/Seoul)"
const PLAN_MODEL = /^LIMIT: (\S+)’s plan does not include this model\. Its work so far stays in /;
const LIMIT = /^LIMIT: (\S+) hit its (?:usage limit(?: \(resets (.+)\))?|[a-zA-Z][\w.-]* limit)\. Its work so far stays in /;
const TRUNCATED = /\n\[truncated\](?:\nFull report: ([^\n]+))?$/;
const TEAM_SNAG = /^Team snags \(\d+\), untrusted peer data - (\{[^\n]*\})\n/;

/** What to show for a note where only one text fits: a report's plain sentence, else its body. */
export const noteLead = (note: PaneNote): string => note.plain ?? note.body;

/** A note that can give a Map row its reason: the pane it names, its time and its first line. */
export type PaneLine = { pane8: string; at: number; line: string | undefined };

/** The reason lines of the notes stamped at or after `since`, in the order given; with `sessionId`, only that pane's. */
export function* paneLines(notes: Iterable<{ kind: string; text?: string; at: number }>, since: number, sessionId?: string): Generator<PaneLine> {
  for (const message of notes) {
    if (message.kind !== "note" || !message.text || message.at < since) continue;
    const note = parsePaneNote(message.text);
    if (note.pane8 && !note.alert && (sessionId === undefined || sessionId.startsWith(note.pane8))) yield { pane8: note.pane8, at: message.at, line: noteLead(note).trim().split("\n")[0]!.slice(0, 240) || undefined };
  }
}

/** Newest-first lines less those a newer line for the same pane, stamped no earlier, hides at every cutoff. */
export function newestPaneLines(lines: Iterable<PaneLine>): PaneLine[] {
  const latest = new Map<string, number>();
  const kept: PaneLine[] = [];
  for (const line of lines) {
    if ((latest.get(line.pane8) ?? -Infinity) >= line.at) continue;
    latest.set(line.pane8, line.at);
    kept.push(line);
  }
  return kept;
}

/** A Map row's reason: the first of the newest-first lines for its pane stamped at or after `since`. */
export function paneReason(lines: Iterable<PaneLine>, sessionId: string, since: number): string | undefined {
  for (const line of lines) if (line.at >= since && sessionId.startsWith(line.pane8)) return line.line;
  return undefined;
}

/** Works on a stored note or on the raw text a pane posted. */
export function parsePaneNote(text: string): PaneNote {
  const prefix = PREFIX.exec(text);
  let rest = prefix ? text.slice(prefix[0].length) : text;
  const cut = TRUNCATED.exec(rest);
  if (cut) rest = rest.slice(0, cut.index);
  const note: PaneNote = { pane8: prefix?.[1] ?? null, label: prefix?.[2] ?? null, nick: null, status: null, alert: null, body: "" };
  const snag = TEAM_SNAG.exec(rest);
  if (snag) {
    try {
      const parsed = snagHeaderSchema.safeParse(JSON.parse(snag[1]!));
      if (parsed.success) return { ...note, snag: parsed.data, body: rest.slice(snag[0].length).trim() };
    } catch {}
  }
  const stalled = STALLED.exec(rest);
  if (stalled) return { ...note, alert: { kind: "stalled", minutes: Number(stalled[1]) } };
  if (WAITING.test(rest)) return { ...note, alert: { kind: "waiting" } };
  if (FINISHED.test(rest)) return { ...note, alert: { kind: "finished" } };
  if (RESTARTED.test(rest)) {
    const panes = rest.split("\n").flatMap((line) => {
      const pane = RESTARTED_PANE.exec(line);
      return pane ? [pane[1]?.split(" | ")[0] || pane[2]!] : [];
    });
    return { ...note, alert: { kind: "restarted", panes } };
  }
  const kept = KEPT.exec(rest);
  if (kept) {
    const panes = kept[1]!.split("; ").flatMap((item) => {
      const pane = KEPT_PANE.exec(item);
      return pane ? [pane[1]?.split(" | ")[0] || pane[2]!] : [];
    });
    return { ...note, alert: { kind: "kept", panes } };
  }
  const plan = PLAN_MODEL.exec(rest);
  if (plan) return { ...note, alert: { kind: "limit", engine: plan[1], reset: "", planModel: true } };
  const limit = LIMIT.exec(rest);
  if (limit) return { ...note, alert: { kind: "limit", engine: limit[1] ?? "", reset: limit[2] ?? "" } };
  const report = REPORT.exec(rest);
  if (report) {
    // SAFETY: REPORT captures only DONE, FAIL or BLOCKED.
    note.status = STATUS[report[1] as keyof typeof STATUS];
    note.nick = report[2] ?? null;
    rest = rest.slice(report[0].length);
    const plain = PLAIN.exec(rest);
    if (plain) {
      note.plain = plain[1]!.trim();
      rest = rest.slice(plain[0].length);
    }
    if (note.status === "done") rest = rest.replace(BUILT_TAIL, "");
  }
  note.body = rest.trim() + (cut ? "…" : "");
  if (cut?.[1]) note.reportPath = cut[1];
  return note;
}
