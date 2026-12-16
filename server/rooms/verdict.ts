import { summarize } from "../../shared/summarize.ts";
import { redactSecretsInText } from "../redact.ts";

export const voteInstruction =
  "(If the question asks to choose between options or for a yes or no, put your choice in **bold** alone on the first line of your final answer: only the option's own name from the question, with nothing added (**기차**, not 기차가 나아요), or **Yes** or **No** (**예** or **아니요** in Korean). Then an empty line and one short reason. More can follow below. For any other question or request, answer as usual with no choice line.)";

export type Verdict = {
  eligibleIds: string[];
  answers: { id: string; decision: string; reason: string }[];
  votes: { respondentId: string; answerId: string }[];
};

const MARKED = /^\*\*([^*\r\n]{1,100})\*\*[ \t]*\r?\n\s*([^\r\n]+)/;
// Engines sometimes forget the marks, or put the reason on the same line.
const PLAIN = /^(?:\*\*)?([^*\r\n]{1,100}?)(?:\*\*[\s:,–—-]+|[ \t]*\r?\n\s*)([^\r\n]+)/;
const YES_NO = new Map([["네", "yes"], ["예", "yes"], ["아니오", "no"], ["아니요", "no"], ["yes", "yes"], ["no", "no"]]);

const plainCase = (text: string) => text.normalize("NFC").toLowerCase().replace(/\s+/g, " ");

/** One key per answer, whatever its capitals, article, outer quotes or closing punctuation. */
function answerKey(decision: string) {
  let key = plainCase(decision);
  for (let before = ""; before !== key;) {
    before = key;
    key = key.replace(/(?<=.)[.!?,。！？]+$/u, "").replace(/^(["'“‘「『])(.+)["'”’」』]$/u, "$2").trim();
  }
  return YES_NO.get(key.split(",")[0]) ?? key.replace(/^the (?=\S)/, "");
}

/** 기차가 나아요 is 기차 with words added. 고양이 is not 고양: a bare particle at the end may belong to the name. */
function addsWords(name: string, key: string) {
  return key.startsWith(name) && /^(?:(?:이|가|은|는|을|를|로|으로) \S.*|이?(?:요|에요|예요|입니다))$/u.test(key.slice(name.length));
}

/** Whether the question itself names this answer, in whole words. Korean particles stay attached to theirs. */
function inQuestion(question: string, key: string) {
  for (let at = question.indexOf(key); at >= 0; at = question.indexOf(key, at + 1)) {
    if (!/[\p{L}\p{N}]$/u.test(question.slice(0, at)) && !/^[\p{Script=Latin}\p{N}]/u.test(question.slice(at + key.length))) return true;
  }
  return false;
}

/** The choice a reply opens with. One that looks something up first says so in an earlier text. */
function choice(texts: string[], form: RegExp) {
  const [, first = "", reason] = texts.map(text => form.exec(text.trim())).findLast(Boolean) ?? [];
  const decision = first.trim().replace(/(?<=.)[.。]$/u, "");
  return decision && reason ? { key: answerKey(decision), decision, reason: redactSecretsInText(reason.trim()) } : undefined;
}

export class Ballot {
  private readonly replies = new Map<string, string[]>();
  private readonly question: string;
  readonly eligibleIds: string[];
  constructor(ids: string[], question: string) {
    this.eligibleIds = [...new Set(ids)];
    this.question = plainCase(question);
  }

  record(id: string, texts: string[]) {
    if (this.eligibleIds.includes(id) && !this.replies.has(id)) this.replies.set(id, texts);
  }

  result(): Verdict | undefined {
    if (this.replies.size < 2) return;
    const marked = new Map([...this.replies].flatMap(([id, texts]) => { const found = choice(texts, MARKED); return found ? [[id, found]] : []; }));
    const keys = new Set([...marked.values()].map(found => found.key));
    const yesNo = keys.has("yes") || keys.has("no");
    // Beside a marked choice a plain first line counts when it names an answer, not when it only starts a reply.
    const named = (key: string) => keys.has(key) || (key === "yes" || key === "no" ? yesNo : keys.size > 0 && inQuestion(this.question, key));
    const read: { respondentId: string; key: string; decision: string; reason: string }[] = [];
    for (const respondentId of this.eligibleIds) {
      const texts = this.replies.get(respondentId);
      if (!texts) continue;
      const found = marked.get(respondentId) ?? choice(texts, PLAIN);
      if (!found || !named(found.key) || redactSecretsInText(found.decision) !== found.decision) return;
      read.push({ respondentId, ...found, reason: summarize(found.reason, 200) });
    }
    const votes = read.map(({ respondentId, key }) => ({ respondentId, answerId: read.find(other => addsWords(other.key, key))?.key ?? key }));
    const answers = [...new Set(votes.map(vote => vote.answerId))].map(id => {
      const { decision, reason } = read.find(reply => reply.key === id)!;
      return { id, decision, reason };
    });
    return { eligibleIds: this.eligibleIds, answers, votes };
  }
}
