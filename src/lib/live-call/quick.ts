// A quick call: words said while it connects are kept, and words nothing dealt with go to the bot on hang-up.
import { bareYes } from "./consent";
import type { Posted } from "./controller";

export function failure(sent: Posted): string | undefined {
  if (sent.status >= 400) return `not sent: ${String(sent.data.error ?? sent.status)}`;
  if (sent.data.cancelled) return "not sent: cancelled";
  if (sent.data.dispatchFailed) return `not sent: ${sent.data.error ?? "dispatch failed"}`;
}

export type PlainMessage<T = string> = { threadId: T; text: string; sendId: string; call?: never };

// A lost receipt on hang-up is not permission to try again.
export async function sendPlain<T extends string | undefined>(
  post: (path: string, body: PlainMessage<T>) => Promise<Posted>, botId: string, threadId: T, text: string, sendId: string,
) {
  try {
    const sent = await post(`/api/bots/${encodeURIComponent(botId)}/messages`, { threadId, text, sendId });
    if (sent.status >= 500) return `not confirmed: ${sent.data.error ?? sent.status}`;
    return failure(sent) ?? (sent.data.queued ? "queued" : "sent");
  } catch (error) {
    return `not confirmed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// 16 kHz PCM16: the 15 s a socket gets to set up.
const EARLY_MAX_BYTES = 15 * 16_000 * 2;

/** Mic audio from the tap until the voice is ready, sent the moment it is. */
export class EarlyMic {
  readonly frames: ArrayBuffer[] = [];
  spoke = false;
  private loudFrames = 0;
  private bytes = 0;

  /** Words, not a click: one loud 40 ms frame is a tap on the glass. */
  get talked() {
    return this.loudFrames > 1;
  }

  add(pcm: ArrayBuffer, loud: boolean) {
    this.spoke ||= loud;
    if (loud) this.loudFrames += 1;
    this.frames.push(pcm);
    this.bytes += pcm.byteLength;
    while (this.bytes > EARLY_MAX_BYTES) this.bytes -= this.frames.shift()!.byteLength;
  }
}

const only = (words: string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`, "giu");
// Said to the voice, not the bot: a goodbye, thanks, a hello, an ack or a mutter.
const SMALL = only([
  "good ?bye|bye(?:[ -]bye)?|good ?night|see (?:you|ya)|talk (?:to you )?(?:later|soon)|later|take care|hanging up|gotta go|that'?s (?:all|it)|thanks(?: a lot| so much)?|thank you(?: (?:so|very) much)?|cheers",
  "hi|hello|hey|yes|yeah|yep|yup|okay|ok|sure|alright|all right|right|cool|great|good|nice|perfect|got it|sounds good|fine",
  "oops|whoops|oh|ah|uh|um|er|hmm+|mm+|ugh|huh|well|so|and|sorry|my bad",
  "안녕(?:히 계세요)?|여보세요|끊을게요?|끊어요?|끊는다|들어가(?:요|세요)?|나중에 봐|이따 봐|고마워요?|고맙습니다|감사(?:합니다|해요)?|수고(?:했어요?|하셨(?:습니다|어요)|해요?|하세요)?|그럼|이제|이만",
  "응|네|예|그래|알겠어요?|알았어요?|오케이|좋아요?|앗|아|어|음|흠|아이고|이런|미안(?:해요?)?|죄송(?:해요|합니다)?",
]);
// Telling the voice to stop also takes back what he said before it.
const BACK = only(["stop(?: it)?|wait|hold on|never ?mind|forget (?:it|that)|cancel(?: (?:it|that))?|no|nope|scratch that", "그만(?:해요?)?|잠깐만?|됐어요?|아니(?:야|요|다)?|취소(?:해요?)?|하지 ?마|신경 ?쓰지 ?마"]);
// The wider list of an OpenAI call.
const BACK_OPENAI = only(["stop(?: it)?|wait|hold on|never ?mind|forget (?:it|that)|(?:please )?cancel(?: (?:it|that))?(?: please)?|no|nope|scratch that", "그만(?:해(?: ?줘요?| ?주세요|요)?|하세요)?|잠깐만?요?|됐어요?|아니(?:야|요|다)?|취소(?:해(?: ?줘요?| ?주세요|요)?|할게요?)?|하지 ?마(?:세요|요)?|신경 ?쓰지 ?마(?:세요|요)?"]);
const blank = (text: string) => !/[\p{L}\p{N}]/u.test(text);

/** A retraction may share a transcript with the words it cancels. */
export function takesBack(text: string, back = BACK) {
  const last = text.replace(SMALL, " ").split(/[.!?。！？,，]+/u).findLast(part => !blank(part));
  return Boolean(last && blank(last.replace(back, " ")));
}

/** The same for the words of an OpenAI call. */
export const callsOff = (text: string) => takesBack(text, BACK_OPENAI);

/** Nothing in it but words for the voice: a hello, thanks, a yes. */
export const smallTalk = (text: string) => blank(text.replace(SMALL, " "));

/** It only calls something off and names nothing. */
export const onlyCancels = (text: string) => callsOff(text) && blank(text.replace(SMALL, " ").replace(BACK_OPENAI, " "));

/** An answer that ends by taking itself back: "Book it. Wait, never mind." A plain "No", "Yes. Cancel it." or "When it rings, stop." is the answer. */
export function unsaid(text: string) {
  const parts = text.split(/(?<=[.!?。！？])\s+/u);
  const said = parts.filter(part => !smallTalk(part));
  const kept = said.findLastIndex(part => !onlyCancels(part));
  if (kept === said.length - 1) return false;
  return kept >= 0 || (bareYes(parts[0]!) && EDIT.test(opening(said[0]!)));
}

const LEAD = new RegExp(`^[\\s\\p{P}]*(?:${SMALL.source}[\\s\\p{P}]*)*`, "iu");
const opening = (text: string) => text.replace(LEAD, "");
// Speech transcripts rarely carry a comma, so the opening words alone mark an edit.
const EDIT = /^(?:wait|hold on|no(?! (?:problem|worries|one|rush))|nope|scratch that|never ?mind|actually|i mean|(?:make|change) (?:it|that)|잠깐만?요?|잠시만?요?|아니(?:야|요|다)?)(?![\p{L}\p{N}])/iu;

/** The line takes back or changes the request before it. */
export function amends(text: string) {
  return callsOff(text.split(/[.!?。！？,，]+/u, 1)[0]!) || EDIT.test(opening(text)) || Boolean(afterCancel(text));
}

// With no comma, only a new order may follow: "Cancel that open Maps" is two things, "Cancel that meeting on Friday" is one.
const ORDER_EN = "(?:open|send|make|tell|find|give|write|create|add|remove|delete|remind|read|let'?s|put|get|ask|close|turn|buy|explain|summarize|translate|look|bring|(?:check|show|call|book|email|text|run|build|test|search|post|draft|print|play|schedule|review|start|move|update|change|order) (?:the|a|an|me|my|us|our|his|her|their|it|this|if|whether|how|what|when|where|who))";
const ORDER_KO = "(?:줘요?|주세요|해요?|봐요?|하자|할래요?|까요?|나요)";
const RUN_ON = new RegExp(`^(?:(?:wait|hold on|no|actually|아니(?:야|요|다)?|잠깐만?요?|잠시만?요?)[\\s\\p{P}]+)*(?:(?:(?:cancel|forget) (?:it|that)|scratch that) (?:(?:and|then|just|please|instead) )*(?=${ORDER_EN}(?![\\p{L}\\p{N}]))|(?:취소해(?: ?줘요?| ?주세요|요)|하지 ?마(?:세요|요)?) (?=.*${ORDER_KO}[\\s\\p{P}]*$))(.+)$`, "isu");
const CANCEL = /^(?:(?:wait|hold on|no|actually|아니(?:야|요|다)?|잠깐만?요?|잠시만?요?)(?![\p{L}\p{N}])[\s\p{P}]*)*(?:never ?mind(?! (?:the|that|about|what|how|if|my|his|her|their)(?![\p{L}\p{N}]))|forget it|됐어요?|신경 ?쓰지 ?마(?:세요|요)?|(?:(?:cancel|forget) (?:it|that)|scratch that|취소(?:해(?: ?줘요?| ?주세요|요)?)?)(?=\s*[.!?。！？,，]))(?![\p{L}\p{N}])[\s\p{P}]*(?:(?:and|then) )*(.+)$/isu;

/** "Never mind, open Maps" drops the request before it and asks for this instead. */
export function afterCancel(text: string) {
  const said = opening(text);
  const rest = (CANCEL.exec(said) ?? RUN_ON.exec(said))?.[1] ?? "";
  return blank(rest.replace(SMALL, " ").replace(BACK_OPENAI, " ")) || EDIT.test(rest) ? "" : rest;
}

/** His lines that no reply or send has dealt with yet, by line number. */
export class OpenLines {
  private lines: Array<{ n: number; text: string; id?: string }> = [];
  private readonly takesBack: (text: string) => boolean;

  constructor(back: (text: string) => boolean = takesBack) {
    this.takesBack = back;
  }

  add(n: number, text: string, id?: string) {
    this.lines.push({ n, text, id });
  }

  /** Lines up to `n` were answered or reached the bot. */
  settle(n: number) {
    this.lines = this.lines.filter((line) => line.n > n);
  }

  /** What goes to the bot on hang-up: nothing unless a line holds more than words for the voice, and a yes only beside one. */
  text() { return this.kept().map((line) => line.text).join(" "); }

  /** The saved lines that text is made of. */
  ids() { return this.kept().flatMap(({ id }) => id ?? []); }

  private kept() {
    let kept: typeof this.lines = [];
    let real = false;
    for (const line of this.lines) {
      const { text } = line;
      if (this.takesBack(text)) {
        kept = [];
        real = false;
        continue;
      }
      const rest = text.replace(SMALL, " ");
      if (!blank(rest.replace(BACK, " "))) real = true;
      else if (!bareYes(text)) continue;
      kept.push(line);
    }
    return real ? kept : [];
  }
}
