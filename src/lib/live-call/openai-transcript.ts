import { z } from "zod";
import { LIVE_VAD, spokenText, type CallLine } from "../../../shared/live-call";
import { backchannel, echoOf } from "./guard";
import { bareNo, bareYes, consentOf } from "./consent";
import { OpenLines, afterCancel, amends, callsOff, onlyCancels, smallTalk, unsaid } from "./quick";

type Speaker = "user" | "voice";
type Fragment = { start: number; end: number; text: string; who: Speaker; id: string; at: number; saved?: true };
type Range = { from: number; through: number };
/** `last`: where words end that no handover covers yet. */
type Request = { through: number; text: string; correctedThrough?: number; last?: number };
/** `dropped`: the words that called it off took a waiting request with them. */
type Pending = { requests: Request[]; withdrawn: number; cancelled?: number; dropped?: boolean };
/** `screen`: a question waits there, the caller already answered it aloud, or it ended on the screen. `shown`: its place on the session clock. */
type Answer = { from: number; asks: boolean; screen?: "open" | "answered" | "over"; shown?: number };
const KEEP_MS = 60_000;
export const PAUSE_MS = 4_000;
// A sentence with a breath after it is saved as a line, so a long talk is never at risk as a whole.
const BREATH_MS = 1_000;
// The voice is heard about 1.9 s after its place on the session clock, so its echo comes back that late.
const ECHO_MS = 2_000;
// In the real calls every handover and reply came within 1.7 s of the last word's arrival. Words left alone for longer were not for the bot.
const LEFT_ALONE_MS = 3_000;
// "Do not" with nothing after it: the next words are what not to do.
const HANGING = /(?:\bnot|\bnever|n['’]t)$/iu;
const QUIET = /^(?:please\s+)?(?:stop(?: talking| speaking)?|be quiet|go quiet|그만|말\s*그만(?:해|해줘)?|조용히(?:\s*해줘)?)[.!?…\s]*$/iu;

// "Not Friday, no." answers. Only a word that calls something off takes the rest back.
const LAST_NO = /(?<![\p{L}\p{N}])(?:no|nope|아니(?:요|야|다)?)[\s\p{P}]*$/iu;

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
  z.object({ type: z.literal("error"), error: z.object({ client_event_id: z.string().nullish() }).optional().catch(undefined) }),
  z.object({ type: z.enum(["session.started", "session.closed", "session.error"]) }),
]);

const syllable = (char: string | undefined) => char && char >= "가" && char <= "힣" ? (char.charCodeAt(0) - 0xac00) % 28 : 0;
const RIEUL = 8, BIEUP = 17, SSANG_SIOT = 20;
// Endings that close a sentence as they stand. Ones that also lead on ("있는데요", "하고요", "바쁘니까") or are plain words ("필요", "지난주보다") are left out.
const KO_END = /(?:(?<![필중수주개소데고구서])요|죠|(?<=[가-힣])(?<![마보])다|줘|(?:이|거|뭐|아니|건|얘)야|(?:없|싶|않|같|좋|맞|몰)[어아라]|냐|(?:하|가|(?<![초후])보|놀|먹|말)자|(?:해|가|와|봐|거)라|거든|잖아|지 ?마)$/u;

/** Whether the words end a sentence. OpenAI often writes Korean without its full stop. */
function finished(text: string) {
  const said = text.trim();
  if (/[.!?…。！？]["'”’)]*$/u.test(said)) return true;
  if (KO_END.test(said)) return true;
  const last = said.at(-1);
  const before = syllable(said.at(-2));
  if (last === "게" || last === "래") return before === RIEUL && !/(?:빨|달|몰)래$/.test(said);
  if (last === "까") return before === RIEUL || (said.at(-2) === "니" && syllable(said.at(-3)) === BIEUP);
  return Boolean(last && "어네니지".includes(last)) && before === SSANG_SIOT;
}

const ASKS = /(?:[?？]["'”’)\s]*|(?:까요?|나요)[.\s]*)$/u;
// The voice's own "Anything else?" is not about the request.
const OFFER = /\b(?:anything|something|what) else\b|\bhow can i\b|\bwhat can i\b|더 (?:도와|필요|궁금)|다른 (?:거|건|것|일)|무엇을 도와|뭘 도와/iu;
// "Noted.", "Tuesday, understood.", "I'll check that.": the voice shows it listens or promises to act. That neither answers the caller nor splits what they say.
const ACK = /(?<![\p{L}\p{N}])(?:mm+[- ]?hmm*|uh[- ]?huh|hmm+|mm+|okay|ok|all right|alright|right|sure|sure thing|yes|yeah|yep|i see|i hear you|i understand|i got (?:it|that)|got (?:it|that|you)|gotcha|noted|understood|go on|go ahead|on it|one moment|will do|of course|absolutely|makes sense|that makes sense|sounds good|good|great|perfect|nice|cool|thanks|thank you|네|넵|예|음+|응|아|그렇군요|그렇죠|좋아요|계속(?: 말씀)?하세요|듣고 있어요|알겠습니다|알겠어요)(?![\p{L}\p{N}])/giu;
const PROMISE = /^(?:(?:okay|ok|sure|all right|alright|got it|yes|right|네|예|좋아요)[\s\p{P}]+)*(?:(?:i[’']?ll|i will|let me|i[’']?m (?:listening|here|on it|checking|looking))(?![\p{L}\p{N}])[^.!?]*|[^.!?]*(?:게요|겠습니다|겠어요))[.!\s]*$/iu;
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const asks = (text: string) => ASKS.test(text) && !OFFER.test(text);

// The voice only wants to hear it once more.
const AGAIN = /\b(?:again|repeat)\b|다시/iu;

/** A yes or no and nothing more. */
export const bareAnswer = (text: string) => bareYes(text) || bareNo(text) || onlyCancels(text);

/** The voice only wants a detail: "To Mina or Sam?", "Sure. Which day?". "Twelve orders went out. Is that all?" has answered. */
function asksBack(text: string) {
  const before = text.split(/(?<=[.!?。！？])\s+/u).slice(0, -1);
  return asks(text) && before.length < 2 && before.every(part => part.split(/\s+/).length <= 3);
}

export class VoiceTranscript {
  private readonly parts: Fragment[] = [];
  private readonly seen = new Set<string>();
  private readonly boundaries: number[] = [];
  private readonly skipped: number[] = [];
  private readonly interruptions: number[] = [];
  private readonly offsets: number[] = [];
  private late = "";
  private cancelled = -1;
  private sentThrough = -1;
  private latest = 0;
  private through = -1;
  private from = -1;
  private answer: Answer = { from: -1, asks: false };

  private get interrupted() { return this.interruptions.at(-1) ?? -1; }

  mute() {
    this.late = "";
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

  /** Whether words that landed after the mute take back or change the waiting request. They are never kept. */
  revokes(text: string, start: number, turns: readonly Range[]) {
    const through = turns.at(-1)?.through;
    if (through === undefined || start <= through) {
      this.late = "";
      return false;
    }
    this.late += text;
    const heard = joined(this.parts.filter(p => p.who === "user" && p.start > through));
    if (amends(heard) && /[.!?。！？]$/.test(heard)) return false;
    const said = spokenText(heard + this.late);
    return QUIET.test(said) || amends(said);
  }

  add(event: z.infer<typeof fragment>, who: Speaker, at = 0) {
    const { delta: text, start_ms: start, end_ms: end, event_id: id } = event;
    if (end < start || this.seen.has(id)) return;
    this.seen.add(id);
    this.latest = Math.max(this.latest, end);
    const prev = this.parts.findLastIndex(p => p.start < start || (p.start === start && p.end <= end));
    this.parts.splice(prev + 1, 0, { start, end, text, who, id, at });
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
      if (mode === "live" && part.end < until - KEEP_MS) break;
      if (part.start > until || (mode === "request" && part.start === until && part.who === "voice")) continue;
      if (part.start <= after || part.start < since) break;
      if (part.who !== who) {
        if (mode !== "live" && who === "user" && this.nods(part)) continue;
        // A remark only separates two fragments if it overlaps neither.
        if (!line.length || part.end <= before) boundary = Math.max(boundary, part.start);
        continue;
      }
      if (part.end <= boundary) break;
      if (before - part.end > PAUSE_MS && !this.leadsOn(i, line.at(-1))) break;
      line.push(part);
      before = part.start;
      boundary = -1;
    }
    line.reverse();
    if (mode !== "live" && line.length && this.splitByMute(line[0]!)) return [];
    return who === "user" ? callerLine(line) : line;
  }

  private nods(part: Fragment) {
    let from = this.parts.indexOf(part), to = from;
    while (this.parts[from - 1]?.who === "voice") from--;
    while (this.parts[to + 1]?.who === "voice") to++;
    const text = joined(this.parts.slice(from, to + 1));
    if (/[?？]/.test(text)) return false;
    if (PROMISE.test(text)) return true;
    const rest = words(text.replace(ACK, " "));
    if (rest.length > 6) return false;
    const heard = new Set(rest.length ? words(joined(this.parts.slice(Math.max(0, from - 60), to + 2).filter(p => p.who === "user"))) : []);
    return rest.every(word => heard.has(word));
  }

  /** Whether the voice already said something after the caller's words. */
  spokeSince(through: number) {
    return this.parts.some(p => p.who === "voice" && p.start >= through && p.text.trim());
  }

  /** A long pause still belongs to the sentence when its words before the pause do not end one. */
  private leadsOn(index: number, next: Fragment | undefined) {
    if (next?.who !== "user" || !/^\s/.test(next.text)) return false;
    return !finished(joined(this.parts.slice(Math.max(0, index - 15), index + 1).filter(p => p.who === "user")));
  }

  private splitByMute(first: Fragment) {
    const cut = this.interruptions.findLast(end => end <= first.start);
    if (cut === undefined || cut <= this.sentThrough || first.start - cut > PAUSE_MS) return false;
    const prefix = joined(this.parts.filter(p => p.who === "user" && p.start > this.sentThrough && p.end <= cut && cut - p.end <= PAUSE_MS));
    if (HANGING.test(prefix) && !this.offsets.some(offset => offset >= cut && offset <= first.start)) return true;
    if (this.parts.some(p => p.who === "voice" && p.start >= cut && p.end <= first.start)) return false;
    if (/^\p{Ll}/u.test(first.text.trimStart())) return true;
    // A capital letter cannot undo a negation in the speech prefix.
    if (first.start - cut > LIVE_VAD.prefixPaddingMs) return false;
    return consentOf(prefix) === "no";
  }

  begin(offset: number, muted: boolean) {
    const previous = Math.max(this.through, this.skipped.at(-1) ?? -1);
    if (offset <= previous) return false;
    this.offsets.push(offset);
    if (muted) {
      this.skipped.push(offset);
      return false;
    }
    this.from = previous;
    this.through = offset;
    return { from: previous, through: offset };
  }

  withdraw(cancelled = -1) {
    this.cancelled = cancelled;
  }

  /** The bot's answer goes to the voice now, so a question near its end is the bot's. */
  answered(text: string, screen?: "open", shown?: number) {
    this.answer = { screen, shown, from: this.latest, asks: text.trim().split(/(?<=[.!?。！？])\s+/u).slice(-3).some(asks) };
  }

  /** The question on the screen was tapped, dismissed or answered in the chat (`wrote`), which may be the caller's spoken answer landing. */
  questionOver(wrote: boolean) {
    const { screen } = this.answer;
    if (screen === "open" || (screen === "answered" && !wrote)) this.answer = { screen: "over", from: this.latest, asks: false };
  }

  /** The words of this handover that have arrived and no request took yet. */
  heard(turn: Range) {
    return joined(this.parts.filter(p => p.who === "user" && p.start > Math.max(turn.from, this.sentThrough) && p.start <= turn.through));
  }

  /** Whether the words of an empty handover went out with the request before it. */
  alreadySent(turn: Range) {
    if (this.sentThrough < 0 || turn.through - this.sentThrough > PAUSE_MS) return false;
    return !this.heard({ from: -1, through: turn.through });
  }

  get anySent() { return this.sentThrough >= 0; }

  sent(through: number) {
    this.sentThrough = through;
    this.answer.asks = false;
    if (this.answer.screen) this.answer.screen = "answered";
    this.through = Math.max(this.through, through);
    this.boundaries.push(through);
  }

  /** `endedAt`: when the caller pressed End, so words the voice heard and left alone stay out. */
  pending(turns: readonly Range[], ending: boolean, endedAt = 0) {
    const pending: Pending = { requests: [], withdrawn: -1 };
    for (const turn of turns) this.collect(pending, turn.from, turn.through);
    this.collect(pending, this.through, Infinity, ending, endedAt - LEFT_ALONE_MS);
    return pending;
  }

  /** The words before a detail the voice asked for, which are part of the same request. */
  private beforeQuestion(line: Fragment[], after: number): Fragment[] {
    const first = line[0];
    const asked = first && this.parts.findLast(p => p.who === "voice" && p.start < first.start && p.start > Math.max(after, this.answer.from) && p.text.trim());
    if (!asked) return [];
    const question = this.line("voice", asked.start, after);
    const last = this.parts.findLast(p => p.who === "user" && p.start < question[0]!.start && p.start > after && p.text.trim());
    if (!last || question[0]!.start - last.end > PAUSE_MS || !asksBack(joined(question))) return [];
    const before = this.line("user", last.start, after, -1, "end");
    if (!before.length || smallTalk(joined(before))) return [];
    return [...this.beforeQuestion(before, after), ...before];
  }

  /** Said before the question on the screen was there, so it was for something else. */
  private readonly early = (part: Fragment) => part.start < (this.answer.shown ?? 0);

  /** Whether the line answers a question the caller just heard. */
  private answers(line: Fragment[], after: number) {
    if (this.answersScreen(line)) return true;
    // The voice may still point at the question that is over. A yes to that would answer something else.
    if (this.answer.screen === "over") return false;
    const asked = this.parts.findLast(p => p.who === "voice" && p.start < line[0]!.start && p.start > after && p.text.trim());
    if (!asked) return false;
    const said = joined(this.line("voice", asked.start, after));
    return (asks(said) && !(this.answer.screen === "answered" && AGAIN.test(said))) || (this.answer.asks && asked.start >= this.answer.from && !line.every(this.early));
  }

  /** A yes or no said once the question was on the screen answers it, whatever the voice says. */
  private answersScreen(line: Fragment[]) {
    const text = joined(line.filter(part => !this.early(part)));
    return this.answer.screen === "open" && line[0]!.start >= this.answer.from && (bareYes(text) || consentOf(text) === "no");
  }

  private collect(pending: Pending, from: number, until: number, ending = false, heardSince = -Infinity) {
    const { requests } = pending;
    let closing = ending;
    let after = Math.max(from, this.sentThrough, this.skipped.findLast(offset => offset <= until) ?? -1);
    const cuts = this.interruptions.filter(end => after < end && end <= until);
    if (cuts.length) {
      // Words cut off by a mute can only change a waiting request. New ones start after it.
      if (requests.length) this.revise(pending, after, cuts[0]!, from, until);
      after = cuts.at(-1)!;
      closing = false;
    }
    const said = this.parts.findLast(p => p.who === "voice" && p.start <= until && p.text.trim());
    const voice = said ? joined(this.line("voice", said.start, -1)) : "";
    const reply = this.parts.findLast(p => p.who === "voice" && p.start <= until && p.text.trim() && !this.nods(p));
    const lines = new OpenLines(callsOff);
    const delegated = until !== Infinity;
    const heard = delegated ? [this.line("user", until, after, -1, "request")] : this.followUps(after, Infinity, reply);
    // A reply can answer a question, but cannot undo an edit to a pending handoff.
    if (requests.length && reply && reply.start > after && reply.start < until) {
      const before = Math.min(reply.start, heard[0]?.[0]?.start ?? until);
      heard.unshift(...this.followUps(after, before));
    }
    for (const line of heard) {
      const last = line.at(-1);
      // Words left alone start nothing new, but still take back or change what waits.
      const old = !delegated && Boolean(last && last.at < heardSince);
      if (!last || (old && !requests.length)) continue;
      const text = spokenText(joined(line));
      const answered = reply && reply.start < until && reply.start >= last.end;
      const echo = voice && !answered && line[0]!.start <= said!.end + ECHO_MS && echoOf(text, voice, true) !== "no";
      if (!QUIET.test(text) && (!text || echo)) continue;
      if (delegated && !requests.length && !QUIET.test(text)) {
        const before = this.beforeQuestion(line, after);
        if (before.length || this.answers(line, after)) {
          // What the voice asked about is taken back with it.
          if (!unsaid(text.replace(LAST_NO, "")) && !(before.length && onlyCancels(text))) {
            requests.push({ through: until, text: [spokenText(joined(before)), text].filter(Boolean).join(" ") });
            return;
          }
          pending.dropped = true;
        }
      }
      const fresh = this.edit(pending, line, text, from, until, Boolean(lines.text()));
      if (fresh !== text) lines.settle(line[0]!.start);
      if (!fresh || old || (answered && (fresh === text || !delegated))) continue;
      if (delegated ? !backchannel(fresh) && !bareYes(fresh) : !bareYes(fresh) || !line.every(this.early)) lines.add(line[0]!.start, fresh);
    }
    let text = lines.text();
    if (!text) return;
    const previous = requests.at(-1);
    if (closing && previous?.through === from) {
      text = requests.pop()!.text + " " + text;
    }
    requests.push({ through: until, text, last: delegated ? undefined : heard.at(-1)?.at(-1)?.start });
  }

  /** Takes back or changes the request before this line, and returns the words that ask for something new. */
  private edit(pending: Pending, line: Fragment[], text: string, from: number, until: number, asked: boolean) {
    const { requests } = pending;
    const previous = requests.at(-1);
    const fresh = previous || line.some(p => p.start === this.cancelled) ? afterCancel(text) : "";
    if (fresh || QUIET.test(text) || callsOff(text)) {
      pending.withdrawn = until === Infinity ? from : until;
      pending.cancelled = line[0]!.start;
      if (requests.length || !onlyCancels(text)) pending.dropped = true;
      requests.length = 0;
      return fresh;
    }
    if (!previous || asked || !amends(text)) return text;
    previous.text += " " + text;
    if (until === Infinity) previous.correctedThrough = line.at(-1)!.start;
    else previous.through = until;
    return "";
  }

  private revise(pending: Pending, after: number, cut: number, from: number, until: number) {
    for (const line of this.followUps(after, cut)) {
      const text = spokenText(joined(line));
      if (text) this.edit(pending, line, text, from, until, false);
    }
    const edited = pending.requests.some(request => request.correctedThrough !== undefined || request.through === until);
    const next = this.parts.find(p => p.who === "user" && p.start >= cut);
    // Half an edit is not the caller's order.
    if (!edited || !next || !this.splitByMute(next)) return;
    pending.withdrawn = until === Infinity ? from : until;
    pending.requests.length = 0;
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

  /** The lines not taken yet, in order, up to the first with a word that came after `until`. */
  take(startedAt: number, until = Infinity) {
    const lines: CallLine[] = [];
    let line: Fragment[] = [];
    let nods: Fragment[] = [];
    let open = false;
    const flush = () => {
      const last = line.at(-1);
      open ||= line.some(part => part.at > until);
      if (last && !open) {
        const text = spokenText(joined(line));
        if (text) lines.push({ who: last.who, text, at: startedAt + last.end });
        for (const part of line) part.saved = true;
      }
      line = nods;
      nods = [];
      if (line.length) flush();
    };
    this.boundaries.sort((a, b) => a - b);
    let turn = 0;
    for (const [index, part] of this.parts.entries()) {
      while (turn < this.boundaries.length && part.start > this.boundaries[turn]!) {
        flush();
        turn++;
      }
      if (part.saved) {
        flush();
        continue;
      }
      const last = line.at(-1);
      if (last?.who === "user" && part.who === "voice" && this.nods(part)) {
        nods.push(part);
        continue;
      }
      if (last && (last.who !== part.who || (part.start - last.end > PAUSE_MS && !this.leadsOn(index - 1, part)) ||
          (part.start - last.end > BREATH_MS && finished(joined(line))))) flush();
      line.push(part);
    }
    flush();
    return lines;
  }

  /** Whether words are still to be taken. */
  get unsaved() { return this.parts.some(part => !part.saved); }

  clear() {
    this.offsets.length = 0;
    this.late = "";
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
