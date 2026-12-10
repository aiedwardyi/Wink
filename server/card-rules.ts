export const EMPTY_PRIOR_WORK = "none found (searched: <terms>)";
export const UNDO_FORMS = ["revert <sha or PR>", "no earlier change caused this (searched: <terms>)", 'new code: "<user\'s words>" (<date>)'];

const FIX_WORDS = ["fix", "fixed", "fixes", "fixing", "bug", "bugs", "broke", "broken", "regression", "regressed"];
const REVIEW_OPENINGS = ["read-only", "read only", "review-only", "review only"];
const REVIEW_NOUNS = ["audit", "gate", "review", "vote", "triage", "take", "check", "critique", "consult", "opinion", "talk"];

// Loose on purpose: a build card held by mistake costs one line under ## Undo first.
const FIX_CARD = new RegExp(String.raw`\b(?:${FIX_WORDS.join("|")})\b`, "i");
// Apostrophes inside words or at the end of possessives do not open a quote.
const QUOTED_SPANS = /"(?:\\[\s\S]|[^"\\])*"|“[^”]*”|(?<![\p{L}\p{N}_])‘(?:[^’]|’(?=[\p{L}\p{N}_]))*’(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])'(?!\s)(?:\\[\s\S]|[^'\\]|'(?=[\p{L}\p{N}_]))*'(?![\p{L}\p{N}_])|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;
export const REVIEW_ONLY = new RegExp(String.raw`\b(?:${REVIEW_OPENINGS.join("|")})\b`, "i");
export const REVIEW_PURPOSE = new RegExp(String.raw`^(?:${REVIEW_OPENINGS.join("|")})\b[^.!?\n]*?\b(?:${REVIEW_NOUNS.join("|")})s?\b`, "i");

export function isFixCard(purpose: string): boolean {
  return FIX_CARD.test(purpose.replace(QUOTED_SPANS, " "));
}

const quotedList = (words: string[]) => words.map((word) => `\`${word}\``).join(", ");

export const CARD_RULES_TEXT = [
  `The launch checks readable Markdown files named with \`Read <path>.md and do it.\`. Fill ## Already built with a prior-work search or \`${EMPTY_PRIOR_WORK}\`, including for reviews and votes.`,
  `If Purpose contains any of these whole words outside quotes or code spans - ${quotedList(FIX_WORDS)} - fill ## Undo first with \`${UNDO_FORMS[0]}\`, \`${UNDO_FORMS[1]}\` or \`${UNDO_FORMS[2]}\`.`,
  `Skip Undo first when Purpose starts with ${quotedList(REVIEW_OPENINGS)} and names any of ${quotedList(REVIEW_NOUNS)} (singular or plural) before a period, exclamation point, question mark or newline. The title after its first | also qualifies if it contains any of those read-only or review-only forms.`,
].join("\n");
