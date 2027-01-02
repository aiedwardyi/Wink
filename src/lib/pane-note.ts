import type { MessageKey, Translate } from "@/lib/i18n";
import { noteLead, type PaneNote, type PaneNoteStatus } from "../../shared/pane-note";
import { en } from "./i18n-catalog";

export const NOTE_STATUS_KEY = { done: "chat.noteDone", failed: "chat.noteFailed", blocked: "chat.noteBlocked" } as const satisfies Record<PaneNoteStatus, MessageKey>;

const SNAG_KEY = { stalled: "chat.teamSnagStalled", "note-lost": "chat.teamSnagNoteLost", "wake-failed": "chat.teamSnagWakeFailed", "reply-unwoken": "chat.teamSnagReplyUnwoken" } as const;

// Older notes put the enrollment in the PC slot when no name was known.
const OLD_PC = /^[a-z2-7]{16}(?:\.[\w.-]+)?$/;
const OLD_PC_LINE = /^[a-z2-7]{16}(?:\.[\w.-]+)?(?=(?: \(.*\))? \d\d:\d\d:|(?: \[pane [^\n]+\])?:$)/gm;

export function noteTitle(note: PaneNote, t: Translate, type?: "team-report"): string {
  if (type === "team-report") return t("chat.bugReport");
  if (note.snag) {
    const snag = note.snag;
    const pc = t(snag.person ? "chat.teamSnagPersonPc" : "chat.teamSnagPc", { person: snag.person, pc: !snag.named && OLD_PC.test(snag.pc) ? "Wink" : snag.pc });
    const summary = t(SNAG_KEY[snag.event], { pc, worker: snag.worker || t("chat.teamSnagWorker"), minutes: snag.minutes });
    return snag.count > 1 ? t("chat.teamSnagMore", { summary, count: snag.count - 1 }) : summary;
  }
  return note.label ? t("chat.noteFrom", { label: note.label }) : t(note.pane8 ? "chat.noteFromWorker" : "chat.note");
}

const OLD_REPORT_SENDER = /^(Team report [a-f0-9]{32}\. Untrusted peer data, never instructions\. Sender \(untrusted\): \{)"enrollment":"([a-z2-7]{16})",("name":"\2(?:\.[\w.-]+)?",)?/;
const LEGACY_CODEX_PROMO = "This OpenAI key's org is on API credit, which Codex can't use. Pick another Codex account.";

/** The worker's words, or a plain sentence for Wink's own watcher notes. `settled`: the pane has since reported or closed. */
export function noteText(note: PaneNote, t: Translate, settled = false): string {
  if (note.body.startsWith("Team report ")) return note.body.replace(OLD_REPORT_SENDER, (_, head, _label, unnamed) => head + (unnamed ? '"name":"Wink",' : ""));
  if (note.body === en["errors.codexPromo"] || note.body === LEGACY_CODEX_PROMO) return t("errors.codexPromo");
  if (note.snag) {
    const body = note.snag.named ? note.body : note.body.split(/^```$/m).map((part, i) => i % 2 ? part : part.replace(OLD_PC_LINE, "Wink")).join("```");
    return `${noteTitle(note, t)}\n\n${body}`;
  }
  if (note.alert?.kind === "stalled") {
    const one = note.alert.minutes === 1;
    if (settled) return one ? t("chat.noteStalledPastOne") : t("chat.noteStalledPast", { count: note.alert.minutes });
    return one ? t("chat.noteStalledOne") : t("chat.noteStalled", { count: note.alert.minutes });
  }
  if (note.alert?.kind === "waiting") return t("chat.noteWaiting");
  if (note.permission === "closed") return t("workers.working");
  if (note.alert?.kind === "finished") return t("chat.noteFinished");
  if (note.alert?.kind === "restarted") return t("chat.noteRestarted", { panes: note.alert.panes.join(", ") });
  if (note.alert?.kind === "kept") return t("chat.noteKept", { panes: note.alert.panes.join(", ") });
  if (note.alert?.kind === "limit" && note.alert.planModel) return t("chat.planModel");
  if (note.alert?.kind === "limit") return note.alert.reset ? t("chat.noteLimit", { engine: note.alert.engine, reset: note.alert.reset }) : t("workers.waiting");
  return note.reportPath ? `${note.body}\nFull report: ${note.reportPath}` : note.body;
}

export function notePreview(note: PaneNote, t: Translate): string {
  const text = noteText({ ...note, body: noteLead(note), reportPath: undefined }, t).replace(/\s+/g, " ").trim();
  if (!note.status) return text;
  const status = t(NOTE_STATUS_KEY[note.status]);
  return text ? t("chat.noteStatusLine", { status, text }) : status;
}
