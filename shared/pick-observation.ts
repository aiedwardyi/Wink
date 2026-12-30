const request = /^(?:(?:can|could|would|will|should|shall) (?:we|you|i)|please|pls|let['’]s|i(?:['’]d| would) (?:like|prefer)|i (?:prefer|want|wish|need))\b|\bshould (?:be|have)\b|(?:줘요?|주세요|주실래요|까요|부탁(?:해요|드립니다)?|면 좋겠어요)[.!。！]*$/i;
const command = /^(?:make|add|remove|fix|change|move|use|keep|show|try|put|bring|switch|turn|hide|replace|increase|reduce|lower|raise|update|stop|don['’]t)\b(?! (?:is|was|has|failed|worked|completed|succeeded)\b)/i;
const greeting = /^(?:hey|hi|ok(?:ay)?|thanks?(?: a lot)?|thank you|고마워요?|감사합니다|네)[,.!，。！]*$/i;
const laugh = /^(?:[^\p{L}\p{N}]|[ㄱ-ㅣ]|\b(?:lol|lmao|haha|hehe)\b)*$/iu;
const wordless = /^(?:\P{L}|[ㄱ-ㅣ]|\b(?:lol|lmao|haha|hehe)\b)*$/iu;

/** How a bot marks the answer it would pick itself. */
export const PICK_WORDS = "(?:my pick|recommended|추천|내 선택)";
export const PICK_MARK = new RegExp(`\\s*\\(${PICK_WORDS}\\)\\s*`, "i");

/** A question, also with a laugh behind its mark ("맞아요?ㅋㅋ"). */
export function asks(text: string): boolean {
  const at = Math.max(...["?", "？", "❓", "❔", "⁉", "⁈"].map((mark) => text.lastIndexOf(mark)));
  return at >= 0 && laugh.test(text.slice(at + 1));
}
/** Signs, numbers or a laugh, no word about anything. */
export const saysNothing = (text: string) => wordless.test(text);

const question = /^\s*(?:is|are|was|were|do|does|did|has|have|can|could|will|would|shall|should|what|why|how|when|where|who|which)\b/i;
const asksNext = /(?:[,，]|\s[-–])\s+(?=(?:(?:and|so|but|now|then)\s+)?(?:(?:can|could|would|will|should|shall) (?:we|you|i)|please|pls|let['’]s|why)\b)|\s\((?=(?:can|could|would|will|should|shall) (?:we|you|i)\b)/i;

/** What a sentence tells before the request it ends with: "It fits, can you do the next one?". Nothing when it asks about that itself. */
export function beforeRequest(sentence: string): string {
  const at = question.test(sentence) ? -1 : sentence.search(/(?:줘요?|주세요|주실래요|줄래요|까요)[.!?。！？]*\s*$/.test(sentence) ? /[,，]\s/ : asksNext);
  return at < 0 ? "" : sentence.slice(0, at);
}

const observed = (part: string) => !greeting.test(part) && !request.test(part) && !command.test(part) && !asks(part) && !saysNothing(part);

/** Keep a contiguous quote. A request alone says nothing about the result. */
export function observation(text: string): string {
  const parts = text.trim().split(/(?<=[,.!?，。！？])\s+|\n+/);
  const first = parts.findIndex(observed);
  if (first < 0) return "";
  const last = parts.findLastIndex(observed);
  const start = text.indexOf(parts[first]!);
  const end = text.lastIndexOf(parts[last]!) + parts[last]!.length;
  return text.slice(start, end);
}
