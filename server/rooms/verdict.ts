import type { CouncilVote } from "../../shared/council.ts";
import { summarize } from "../../shared/summarize.ts";
import { redactSecretsInText } from "../redact.ts";

export const voteInstruction =
  "(Several bots answer this question at once and the group counts the answers. Put your choice in **bold** alone on the first line of your final answer: only the option's own name from the question, with nothing added (**기차**, not 기차가 나아요), or **Yes** or **No** (**예** or **아니요** in Korean), or for an open question your own pick in six words or fewer. If it hangs on a condition, the condition stands in the bold too (**Yes, only if it is dry**). Then an empty line and one short reason. More can follow below. For a request to do something, answer as usual with no choice line.)";

/** Saved on the last answer of a question asked before each answer carried its own vote. */
export type Verdict = {
  eligibleIds: string[];
  answers: { id: string; decision: string; reason: string }[];
  votes: { respondentId: string; answerId: string }[];
};

const MARKED = /^\*\*([^*\r\n]{1,100})\*\*[ \t]*\r?\n\s*([^\r\n]+)/;
// Engines sometimes forget the marks, or put the reason on the same line.
const PLAIN = /^(?:\*\*)?([^*\r\n]{1,100}?)(?:\*\*[\s:,–—-]+|[ \t]*\r?\n\s*)([^\r\n]+)/;
const NO_PICK = /^(?:no clear pick|abstain|(?:뚜렷한 )?선택이? 없음|없음|기권|모르겠어요)$/;
const YES_NO = new Map([["네", "yes"], ["예", "yes"], ["아니오", "no"], ["아니요", "no"], ["yes", "yes"], ["no", "no"]]);

// "a few" is not "few", and an A inside a line is a name
const ARTICLE = /(?<![\p{L}\p{N}])(?:[Tt]he|[Aa]n|(?:a|(?<=^\P{L}*)A)(?! (?:or|and|vs|few|little)(?![\p{L}\p{N}]))) (?=\S)/gu;
// 1 mW is not 1 MW
const UNIT = /((?<=\d ?)[kKMGTPmunc]?(?:Wh?|Hz|i?[Bb](?:ps)?|V|A|g|m|s|[Ll]|Pa|J|N|Ω)(?![\p{Script=Latin}\p{N}])|(?<=\d ?)M(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])[a-z][A-Z][a-zA-Z]?(?![\p{L}\p{N}]))/u;

/** "1,000.00" is "1000". "1.000" stays: to many it is a thousand. */
const evenAmounts = (text: string) => text.replace(/(?<![\d.,:])([1-9]\d{0,2}(?:,\d{3})+|\d+)(\.\d+)?(?![\d:]|[.,]\d)/g, (written: string, whole: string, decimals = "") =>
  /^[1-9]\d{0,2}\.000$/.test(written) ? written : whole.replaceAll(",", "") + decimals.replace(/^\.0+$/, ""));

/** Without the articles, which one bot writes and the next leaves out. */
const plainCase = (text: string) => evenAmounts(text.normalize("NFC").replace(/\s+/g, " ").replace(ARTICLE, "").split(UNIT).map((part, i) => i % 2 ? part : part.toLowerCase()).join(""));

/** One key per answer, whatever its capitals, articles, outer quotes or closing punctuation. */
function answerKey(decision: string) {
  let key = plainCase(decision);
  for (let before = ""; before !== key;) {
    before = key;
    key = key.replace(/(?<=.)[.!?,。！？]+$/u, "").replace(/^(["'“‘「『])(.+)["'”’」』]$/u, "$2").trim();
  }
  return YES_NO.get(key) ?? key;
}

/** Whether the question itself names this answer, in whole words. Korean particles stay attached to theirs. */
function inQuestion(question: string, key: string) {
  for (let at = question.indexOf(key); at >= 0; at = question.indexOf(key, at + 1)) {
    if (!/[\p{L}\p{N}]$/u.test(question.slice(0, at)) && !/^[\p{Script=Latin}\p{N}+#]/u.test(question.slice(at + key.length))) return true;
  }
  return false;
}

/** Yes, no, or one of the question's own options: counted as it stands. */
const named = (question: string, key: string) => key === "yes" || key === "no" || inQuestion(question, key);

/** Whether every word of the answer stands in the text, in the same order. */
function holds(text: string, key: string) {
  let rest = text.split(" ");
  return key.split(" ").every((word) => {
    const at = rest.findIndex((other) => inQuestion(other, word));
    rest = rest.slice(at + 1);
    return at >= 0;
  });
}

/** One answer holds the other's words, so they may mean the same: "wait for the sale" beside "wait for the January sale". "React" beside "React Native" is an option of its own. */
function near(question: string, a: string, b: string) {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return (holds(long, short) || YES_NO.get(long.split(",")[0]!) === short) && !(named(question, long) && named(question.replaceAll(long, "|"), short));
}

const TAKES_BACK = /(?:^|[.!?。！？\n])[^\p{L}\p{N}]*(?:actually|correction|scratch that|on second thought|wait[,.!…-]|아니[,.!…]|정정|다시 생각)/iu;
const FINAL = /(?:^|[.!?。！？\n])\s*(?:\**(?:final answer|최종 ?답변|결론)\**\s*(?:[:：]|은|는|is\b)\s*|(?=\*\*(?:yes|no|예|네|아니요|아니오)\*\*[.!。]?\s*$))/iu;
const HANGS = /(?:(?<![\p{L}\p{N}])(?:(?:but |and )?only (?:if|when|before|after|once|until|during|while|with|for)|unless|provided|as long as|on (?:the )?condition|except)(?!\p{L})(?:[^.!?\n]|\.(?=\S))*|(?:[^.,!?\n]|[.,](?=\d))*(?:때만|때에만|경우에만|경우만|후에만|뒤에만|않는 한|조건으로|한해서)(?:[^.!?\n]|\.(?=\S))*)/iu;
const HANGS_FIRST = /^(?:if(?!\p{L})|(?:but |and )?only (?:on|in|at|by)(?!\p{L})|but (?:first|not)(?!\p{L})|(?:다만|단)[, ]|(?:\S+ ){0,4}\S*(?<!화|측|장|표|정|반|전)면[, ])(?:[^.!?\n]|\.(?=\S))*/iu;
const YES_HANGS_FIRST = /^(?:when|once|after|until|not until)(?!\p{L})(?:[^.!?\n]|\.(?=\S))*/iu;

/** The choice a reply opens with. One that looks something up first says so in an earlier text. */
function choice(texts: string[], form: RegExp) {
  const at = texts.findLastIndex((text) => form.test(text.trim()));
  const text = texts[at]?.trim() ?? "";
  const [head = "", first = "", reason] = form.exec(text) ?? [];
  const decision = first.trim().replace(/(?<=.)[.。]$/u, "");
  const more = text.slice(head.length);
  if (!decision || !reason || [reason, ...more.split(/\n+/), ...texts.slice(at + 1)].some((part) => TAKES_BACK.test(part.trim()))) return;
  return { at, pick: answerKey(decision), decision, reason: redactSecretsInText(reason.trim()), more };
}

function finalChoice(text: string) {
  const [, decision = "", rest = ""] = /^(\p{L}+)(?:[.,!。！\n]\s*(.*))?$/su.exec(text.replaceAll("**", "").trim()) ?? [];
  const pick = YES_NO.get(plainCase(decision));
  if (!pick || TAKES_BACK.test(text)) return;
  const [reason = "", ...more] = rest.split(/\n+/);
  return { pick, decision, reason: redactSecretsInText(reason.trim()), more: more.join("\n") };
}

function abstentionListed(question: string, key: string) {
  // "잘 모르겠으면," says when to abstain; the noodles in "냉면, 라면," are choices
  const unsure = "(?:\\b(?:if|when|unless)\\b[^,]*|(?:[으하되르들로이다러시]|려우|갈리)면|모[르를]\\S* (?:때|경우)\\S*)\\s*";
  const beside = `,(?![^,]*${unsure}(?:$|[?.!]))|[/|]|or\\b|아니면|중|이?랑|이?나|과|와`;
  const before = `(?:(?<!${unsure})[,/|•-]|\\d+[.)]|\\bor\\b|아니면|랑|나|과|와)`;
  const named = `\\s*["'“‘*「]*${key}["'”’*」]*\\s*`;
  // alone in a sentence or after a colon it is a choice only with another beside it: "Pick: abstain or train", not "Unsure? Abstain."
  const option = new RegExp(`${before}${named}(?=$|[?.!]|${beside})|^${named}(?=[?]|${beside})|:${named}(?=${beside})`);
  const asides: string[] = [];
  const lines = question.replace(/[(（](?!\d+[)）])([^()（）]*)[)）]/g, (_, aside: string) => (asides.push(aside), "()")).split("\n");
  return lines.some(line => new RegExp(`^${named}[.!]?$`).test(plainCase(line))) || [...lines, ...asides].flatMap(line => line.split(/(?<=[.!?。！？])(?<!\b\d+\.)\s+/)).some(line => {
    const part = plainCase(line).trim().replace(/^(?:@\S+\s+)+/, "");
    return !/^(?:if|when|unless|unsure|not sure)\b/.test(part) && option.test(part);
  });
}

/** What a pick hangs on, when the reply says it beside the pick: "Yes" and "only if it is dry" is no plain yes. */
function condition({ pick, reason, more }: { pick: string; reason: string; more: string }) {
  const first = HANGS_FIRST.exec(reason) ?? (pick === "yes" || pick === "no" ? YES_HANGS_FIRST.exec(reason) : null) ?? HANGS.exec(reason);
  // a long answer says "only when" about much else
  const later = more.length < 400 ? more.split(/\n+|(?<=[.!?])\s+/).map((part) => HANGS.exec(part.trim())).find((found) => found?.index === 0) : undefined;
  const said = (first ?? later)?.[0].trim().replace(/[,;:]$/, "");
  return said && redactSecretsInText(said[0]!.toLowerCase() + said.slice(1));
}

/** What a reply votes for. The question's own options and yes or no are read as plain text too; an own pick has to be marked. */
export function readVote(texts: string[], question: string): CouncilVote {
  const asked = plainCase(question);
  const unmarked = choice(texts, PLAIN);
  const plain = unmarked && (YES_NO.has(plainCase(unmarked.decision)) || inQuestion(asked, unmarked.pick)) ? unmarked : undefined;
  const marked = choice(texts, MARKED);
  const label = /^(\*\*)?([^*\r\n]{1,100})\1$/.exec(texts.at(-1)?.trim() ?? "")?.[2]?.trim() ?? "";
  const key = answerKey(label);
  const short = key && inQuestion(asked, key) ? { at: texts.length - 1, pick: key, decision: label, reason: "", more: "" } : undefined;
  const opening = marked && !(plain && plain.at > marked.at) ? marked : plain ?? short;
  const parts = texts.slice(opening?.at ?? 0).join("\n").split(FINAL);
  const found = parts.length > 1 ? finalChoice(parts.at(-1)!) : opening;
  if (!found || (NO_PICK.test(found.pick) && !abstentionListed(question, found.pick)) || redactSecretsInText(found.decision) !== found.decision) return {};
  const { pick, decision } = found;
  const reason = summarize(found.reason, 200);
  const hangs = hangsOn(pick) ? undefined : condition(found);
  if (!hangs) return { pick, decision, reason };
  const whole = `${decision}, ${hangs}`;
  return { pick: answerKey(whole), decision: whole, reason: found.reason.replace(/[.!]$/, "").length <= hangs.length ? "" : reason };
}

/** Only the same words are the same answer: whether others mean the same, only a reader can tell. The question's own options and yes or no are just counted. */
export function openPicks(votes: CouncilVote[], question: string): boolean {
  const asked = plainCase(question);
  const keys = votes.flatMap((vote) => vote.pick ?? []);
  if (votes.length < 2) return false;
  if (keys.length * 2 <= votes.length) return true;
  const most = keys.find((key) => keys.filter((other) => other === key).length * 2 > keys.length);
  if (most) return keys.some((key) => key !== most && near(asked, key, most));
  return keys.some((key, i) => !named(asked, key) || keys.slice(0, i).some((other) => other !== key && near(asked, other, key)));
}

const NOT = /(?<!\p{L})(?:not|never|no|without|\p{L}+n['’]t)(?!\p{L})|(?<!\p{L})[안못] |않|지 ?마|말[고자아]|없/u;
const WHEN = /\d+(?:[.,:]\d+)*|(?<!\p{L})(?:two|three|four|five|six|seven|eight|nine|ten|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|april|june|july|august|september|october|november|december|(?:march|may)(?= \d)|(?<=\d )(?:march|may)|today|tonight|tomorrow|now|later|morning|noon|afternoon|evening|night|spring|summer|autumn|winter|first|second|third|last|north|south|east|west|left|right)(?!\p{L})|[월화수목금토일]요일|오늘|내일|모레|지금|나중|아침|점심|저녁|오전|오후/gu;
const hangsOn = (key: string) => (HANGS.exec(key) ?? /(?<!\p{L})if .*/u.exec(key))?.[0].replace(/^(?:but|and) /, "") ?? "";
/** What an answer holds that no other wording changes: an amount with its sign and unit, and a letter that names one of several, like vitamin A or C++. */
const AMOUNT = /(?:[+±−<>≤≥=-] ?)*\d+(?:[.,:]\d+)*(?: ?(?:[%‰]|\p{Script=Hangul}+|[\p{Script=Latin}Ω]+(?:\/\p{Script=Latin}+)?))?/gu;
const CURRENCY = new RegExp(String.raw`(?:\b[a-z]+)?\p{Sc}|(?<![a-z])(?:${Intl.supportedValuesOf("currency").join("|")})(?![a-z])`, "giu");
const LABEL = /(?<![\p{L}\p{N}'’])\p{Script=Latin}(?:\d+|[+#]+)?(?![\p{L}\p{N}+#'’])/gu;
/** Where a limit, "a few" or a later moment stands on one side only, it is another answer. */
const BOUND = /(?<!\p{L})(?:at (?:most|least)|up to|(?:more|less|fewer) than|under|over|below|above) (?=\P{L}?\d)|(?<=\d\S*)(?:이상|이하|초과|미만)|(?<!화|측|장|표|정|반|전)면(?!\p{L})|(?<!\p{L})a few(?!\p{L})|(?<!\p{L})(?:both|neither|either|none)(?!\p{L})|(?<!\p{L})(?:after|before|once|until|unless) .*/gu;
const parts = (key: string, form: RegExp) => (key.match(form) ?? []).map((part) => part.replace(/\s/g, "")).join(" ");
const amounts = (key: string) => parts(key.replace(CURRENCY, ""), AMOUNT);

/** The one option of an "A or B" question whose words an answer uses, when it uses no other's. */
function optionOf(asked: string, key: string) {
  const options = asked.split(/[,?]| (?:or|vs\.?) |아니면/).filter((part) => part.trim());
  const used = options.flatMap((option, i) => key.split(" ").some((word) => word.length > 1 && inQuestion(option, word)) ? [i] : []);
  return used.length === 1 ? used[0] : undefined;
}

const yesNo = (key: string) => YES_NO.get(/^\p{L}+/u.exec(key)?.[0] ?? "");

/** Two answers no reader may call the same: yes beside anything else, another condition, a "not", another day, amount or limit, or two of the question's own options. */
export const apart = (question: string, a: string, b: string) => {
  if (a === b) return false;
  if (yesNo(a) !== yesNo(b) || hangsOn(a) !== hangsOn(b)) return true;
  if (!yesNo(a) && NOT.test(a) !== NOT.test(b)) return true;
  if (amounts(a) !== amounts(b) || parts(a, BOUND) !== parts(b, BOUND)) return true;
  if ([WHEN, CURRENCY, LABEL].some((form) => parts(a, form) && parts(b, form) && parts(a, form) !== parts(b, form))) return true;
  const asked = plainCase(question);
  const [one, other] = [optionOf(asked, a), optionOf(asked, b)];
  if (one !== undefined && other !== undefined && one !== other) return true;
  return named(asked, a) && named(asked, b) && !near(asked, a, b);
};

/** Whether a reply without a clear pick still says this one: in the same words, and not that it has none. */
export const backs = (text: string, shown: string) => {
  if (TAKES_BACK.test(text) || FINAL.test(text)) return false;
  const [said, key] = [plainCase(text), evenAmounts(shown)];
  if (amounts(said) !== amounts(key)) return false;
  if (/\d/.test(key) && [WHEN, CURRENCY, BOUND].some((form) => parts(said, form) !== parts(key, form))) return false;
  return !NO_PICK.test(answerKey(text.trim().split(/\r?\n/)[0]!.replaceAll("*", ""))) && holds(said, key) && NOT.test(said) === NOT.test(key);
};
