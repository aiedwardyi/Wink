import { z } from "zod";
import { LIVE_VAD, spokenText, type CallLine } from "../../../shared/live-call";
import { backchannel, echoOf } from "./guard";
import { bareYes, consentOf } from "./consent";
import { OpenLines, takesBack } from "./quick";

type Speaker = "user" | "voice";
type Fragment = { start: number; end: number; text: string; who: Speaker; id: string };
type Range = { from: number; through: number };
type Request = { through: number; text: string; correctedThrough?: number };
type Pending = { requests: Request[]; withdrawn: number };
const KEEP_MS = 60_000;
const PAUSE_MS = 4_000;
const QUIET = /^(?:please\s+)?(?:stop(?: talking| speaking)?|be quiet|go quiet|그만|말\s*그만(?:해|해줘)?|조용히(?:\s*해줘)?)[.!?…\s]*$/iu;

const timestamp = z.number().nonnegative();
const fragment = z.object({
  type: z.enum(["session.input_transcript.delta", "session.output_transcript.delta"]),
  event_id: z.string().min(1),
  delta: z.string().min(1),
  start_ms: timestamp,
  end_ms: timestamp,
});
export const liveEvent = z.discriminatedUnion("type", [
  fragment,
  z.object({
    type: z.literal("session.delegation.created"),
    offset_ms: timestamp,
    delegation: z.object({ id: z.string().min(1), target: z.literal("client").optional() }),
  }),
  z.object({ type: z.enum(["session.started", "session.closed", "session.error", "error"]) }),
]);

export class VoiceTranscript {
  private readonly parts: Fragment[] = [];
  private readonly seen = new Set<string>();
  private readonly boundaries: number[] = [];
  private readonly skipped: number[] = [];
  private readonly interruptions: number[] = [];
  private sentThrough = -1;
  private latest = 0;
  private through = -1;
  private from = -1;

  private get interrupted() { return this.interruptions.at(-1) ?? -1; }

  mute() {
    let until = this.interrupted;
    for (const part of this.parts) {
      if (part.who === "user" && part.start > this.through) until = Math.max(until, part.end);
    }
    if (until > this.interrupted) this.interruptions.push(until);
  }

  // Only timing survives a muted fragment.
  omit(start: number, end: number, muted: boolean) {
    if (end < start || (!muted && start >= this.interrupted && end > this.interrupted)) return;
    if (end > this.interrupted) this.interruptions.push(end);
    return true;
  }

  add(event: z.infer<typeof fragment>, who: Speaker) {
    const { delta: text, start_ms: start, end_ms: end, event_id: id } = event;
    if (end < start || this.seen.has(id)) return;
    this.seen.add(id);
    this.latest = Math.max(this.latest, end);
    const prev = this.parts.findLastIndex(p => p.start < start || (p.start === start && p.end <= end));
    this.parts.splice(prev + 1, 0, { start, end, text, who, id });
    const last = this.parts.at(-1)!;
    const line = this.line(last.who, last.end, -1);
    const after = start > this.through ? this.through : this.from;
    const caller = who === "user" ? this.line("user", last.start, after, this.interrupted) : [];
    return {
      caption: { id: line[0]?.start ?? last.start, who: last.who, text: joined(line) },
      quiet: caller.some((p) => p.id === id) && QUIET.test(joined(caller)),
    };
  }

  private line(who: Speaker, until: number, after: number, since = -1, mode: "live" | "request" | "end" = "live"): Fragment[] {
    const line: Fragment[] = [];
    let before = until;
    let boundary = -1;
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const part = this.parts[i]!;
      if (mode === "live" && part.end < this.latest - KEEP_MS) break;
      if (part.start > until || (mode === "request" && part.start === until && part.who === "voice")) continue;
      if (part.start <= after || part.start < since) break;
      if (part.who !== who) {
        // A remark only separates two fragments if it overlaps neither.
        if (!line.length || part.end <= before) boundary = Math.max(boundary, part.start);
        continue;
      }
      if (part.end <= boundary) break;
      const continuation = who === "user" && /^\s/.test(line.at(-1)?.text ?? "");
      if (!continuation && before - part.end > PAUSE_MS) break;
      line.push(part);
      before = part.start;
      boundary = -1;
    }
    line.reverse();
    if (mode !== "live" && line.length && this.splitByMute(line[0]!)) return [];
    return who === "user" ? callerLine(line) : line;
  }

  private splitByMute(first: Fragment) {
    const cut = this.interruptions.findLast(end => end <= first.start);
    if (cut === undefined || cut <= this.sentThrough || first.start - cut > PAUSE_MS) return false;
    if (this.parts.some(p => p.who === "voice" && p.start >= cut && p.end <= first.start)) return false;
    if (/^\p{Ll}/u.test(first.text.trimStart())) return true;
    // A capital letter cannot undo a negation in the speech prefix.
    if (first.start - cut > LIVE_VAD.prefixPaddingMs) return false;
    const prefix = this.parts.filter(p => p.who === "user" && p.start > this.sentThrough && p.end <= cut && cut - p.end <= PAUSE_MS);
    return consentOf(joined(prefix)) === "no";
  }

  begin(offset: number, muted: boolean) {
    const previous = Math.max(this.through, this.skipped.at(-1) ?? -1);
    if (offset <= previous) return false;
    // A delegation spanning a gap in capture cannot establish the caller's full words.
    if (muted || previous < this.interrupted) {
      this.skipped.push(offset);
      return false;
    }
    this.from = previous;
    this.through = offset;
    return { from: previous, through: offset };
  }

  sent(through: number) {
    this.sentThrough = through;
    this.through = Math.max(this.through, through);
    this.boundaries.push(through);
  }

  pending(turns: readonly Range[], ending: boolean) {
    const pending: Pending = { requests: [], withdrawn: -1 };
    for (const turn of turns) this.collect(pending, turn.from, turn.through);
    this.collect(pending, this.through, Infinity, ending && turns.length > 0);
    return pending;
  }

  private collect(pending: Pending, from: number, until: number, closing = false) {
    const { requests } = pending;
    const after = Math.max(from, this.sentThrough, this.skipped.findLast(offset => offset <= until) ?? -1);
    if (this.interruptions.some(end => after < end && end <= until)) return;
    const reply = this.parts.findLast(p => p.who === "voice" && p.start <= until && p.text.trim());
    const voice = reply ? joined(this.line("voice", reply.start, -1)) : "";
    const lines = new OpenLines();
    const delegated = until !== Infinity;
    const heard = delegated ? [this.line("user", until, after, -1, "request")] : this.followUps(after, Infinity, reply);
    // A reply can answer a question, but cannot undo an edit to a pending handoff.
    if (requests.length && reply && reply.start > after && reply.start < until) {
      const before = Math.min(reply.start, heard[0]?.[0]?.start ?? until);
      heard.unshift(...this.followUps(after, before));
    }
    for (const line of heard) {
      const last = line.at(-1);
      if (!last) continue;
      const text = spokenText(joined(line));
      const quiet = QUIET.test(text);
      const answered = reply && reply.start < until && reply.start >= last.end;
      if (!quiet && (!text || (!answered && voice && echoOf(text, voice, true) !== "no"))) continue;
      const previous = requests.at(-1);
      if (quiet || takesBack(text)) {
        pending.withdrawn = delegated ? until : from;
        requests.length = 0;
        lines.settle(line[0]!.start);
      } else if (previous && takesBack(text.split(/[.!?。！？,，]+/u, 1)[0]!) && !lines.text()) {
        previous.text += " " + text;
        if (delegated) previous.through = until;
        else previous.correctedThrough = last.start;
      } else if (!answered && (!delegated || (!backchannel(text) && !bareYes(text)))) {
        lines.add(line[0]!.start, text);
      }
    }
    let text = lines.text();
    if (!text) return;
    const previous = requests.at(-1);
    if (closing && previous?.through === from) {
      text = requests.pop()!.text + " " + text;
    }
    requests.push({ through: until, text });
  }

  private followUps(after: number, before: number, reply?: Fragment) {
    const heard: Fragment[][] = [];
    while (true) {
      const last = this.parts.findLast(p => p.who === "user" && p.start < before && p.start > after);
      if (!last || (reply && reply.start >= last.end)) break;
      const line = this.line("user", last.start, after, -1, "end");
      if (!line.length) break;
      heard.push(line);
      before = line[0]!.start;
    }
    return heard.reverse();
  }

  drain(startedAt: number) {
    const lines: CallLine[] = [];
    let line: Fragment[] = [];
    const flush = () => {
      const last = line.at(-1);
      const text = spokenText(joined(line));
      if (last && text) lines.push({ who: last.who, text, at: startedAt + last.end });
      line = [];
    };
    this.boundaries.sort((a, b) => a - b);
    let turn = 0;
    for (const part of this.parts) {
      while (turn < this.boundaries.length && part.start > this.boundaries[turn]!) {
        flush();
        turn++;
      }
      const last = line.at(-1);
      const continuation = part.who === "user" && /^\s/.test(part.text);
      if (last && (last.who !== part.who || (!continuation && part.start - last.end > PAUSE_MS))) flush();
      line.push(part);
    }
    flush();
    this.clear();
    return lines;
  }

  clear() {
    this.boundaries.length = 0;
    this.skipped.length = 0;
    this.interruptions.length = 0;
    this.seen.clear();
    this.parts.length = 0;
  }
}

function joined(parts: Fragment[]) {
  return parts.map((p) => p.text).join("").trim();
}

function callerLine(parts: Fragment[]) {
  const text = parts.map((p) => p.text).join("");
  let offset = 0;
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1]!;
    const next = parts[i]!;
    offset += prev.text.length;
    // Keep continuations like "Don't" + " stop" and "Stop" + " sending reminders" together.
    if (prev.end >= next.start || /^\s/.test(next.text)) continue;
    const prefix = text.slice(0, offset).trim();
    if (QUIET.test(text.slice(offset).trim()) ||
        (QUIET.test(prefix) && !QUIET.test(prefix + next.text))) return parts.slice(i);
  }
  return parts;
}
