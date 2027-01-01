// The short answers of a question several bots get at once: what each is told, and how an open question is summed up.
import type { CouncilVerdict } from "../../shared/council.ts";
import { oneLineName } from "../../shared/room-routing.ts";
import { NeedsTurn, type ProviderInstance, type QuickText } from "../contracts.ts";
import { usageLimitFromError } from "../drivers/rate-limits.ts";
import { redactSecretsInText } from "../redact.ts";
import { CAP_MS } from "../side-chat.ts";
import type { Message } from "../store.ts";
import type { ShortAnswer } from "./question-replies.ts";
import { apart, backs, readVote } from "./verdict.ts";

// One text for every bot and both calls: a process kept ready serves only the text it started with.
export const COUNCIL_SYSTEM = "You take part in a group chat in Wink. The message says who you are, what was said and how to answer. You have no tools here.";
/** The newest lines a short answer reads; for anything older the bot looks it up. */
export const COUNCIL_LINES = 12;

const RULES = (name: string) =>
  `Answer the newest line above as ${JSON.stringify(name)}, in its language, from what you know and what is shown here. Other bots answer it at the same moment: give your own view and tag nobody.
First line: your choice alone in **bold**, in six words or fewer: the option's own name from the question, or **Yes** or **No** (**예** or **아니요** in Korean), or for an open question your own pick. If your choice hangs on a condition, put it in the bold too: **Yes, only if it is dry**. If you cannot prefer one, write **No clear pick** (**뚜렷한 선택 없음** in Korean).
Then an empty line and one reason in twelve words or fewer. You may add up to 50 more words below.
You cannot see this team's project from here: its files, code, settings, builds, tests, releases, logs, tickets, commits and who does what are unknown to you unless a line above says it. If the answer hangs on any of that, or on the web, your notes, an account or older lines, reply with exactly LOOKUP and nothing else. Never guess yes, no, a name or a cause there.
If the line asks you to do something instead of what you think, reply with exactly WORK and nothing else.
Taste, advice and general knowledge need neither.`;

export function councilPrompt(name: string, persona: string, transcript: string): string {
  return [persona, `[Newest lines in the group]\n${transcript}`, RULES(oneLineName(name))].join("\n\n");
}

/** The smartest way each engine answers within a few seconds. */
export function quickTextFor(driverKind: string, model: string): QuickText {
  if (driverKind === "claudeAgent" || driverKind === "codex") return { model, effort: "low" };
  if (driverKind === "museAgent") return { model, effort: "minimal" };
  return {};
}

export async function shortAnswer(instance: ProviderInstance, model: string, prompt: string, signal: AbortSignal): Promise<ShortAnswer> {
  const quick = quickTextFor(instance.driverKind, model);
  let text: string;
  let spoke = quick.model ?? instance.textModel;
  try {
    text = (await instance.generateText!(prompt, { ephemeral: true, lean: true, signal, timeoutMs: CAP_MS, system: COUNCIL_SYSTEM, quick, onModel: (served) => { spoke = served; } })).trim();
  } catch (error) {
    if (error instanceof NeedsTurn) return { turn: "asked" };
    const limit = error instanceof Error && usageLimitFromError(error, instance.adapter.capabilities.rateLimits === true);
    return limit ? { turn: "asked", limit: true } : { end: "failed" };
  } finally {
    instance.keepText?.({ system: COUNCIL_SYSTEM, quick });
  }
  // two replies of one call can run together
  const word = (/^\W*(?:LOOKUP|WORK)+\b/.exec(text) ?? /^\W*(?:lookup|work)+\W*$/i.exec(text))?.[0].toUpperCase();
  if (word) return { turn: word.includes("WORK") ? "work" : "lookup" };
  return text ? { text, engine: instance.driverKind, model: spoke && redactSecretsInText(spoke) } : { end: "failed" };
}

const ANSWER_CHARS = 700;

export function verdictPrompt(question: string, answers: readonly string[]): string {
  return `Several people answered one question. Find what more than half of them say in different words.

Question: ${question}

${answers.map((text, i) => `[${i + 1}]\n${text.length > ANSWER_CHARS ? `${text.slice(0, ANSWER_CHARS)}…` : text}`).join("\n\n")}

Answers that differ in what, which one, how much, when or under what condition do not say the same. One that only names the same option in looser words does.

Reply with exactly two lines, in the question's language, and nothing else:
VERDICT: what most of them say, in eight words or fewer
AGREE: the numbers of the answers that say it, like 1, 3
If no more than half say the same, reply with exactly NONE.`;
}

/** The reader only says who agrees; what they say and why are an answer's own words. Read back only when more than half agree, and never against what the picks already show. */
export function readVerdict(reply: string, question: string, answers: readonly { botId: string; text: string }[]): CouncilVerdict | undefined {
  const line = (name: string) => new RegExp(`^\\W*${name}\\W*:\\s*(.+)$`, "mi").exec(reply)?.[1]?.replace(/\*\*/g, "").trim() ?? "";
  const decision = line("VERDICT").replace(/(?<=.)[.。]$/u, "");
  const named = line("AGREE");
  const numbers = /^\d+(?:\s*,\s*\d+)*\.?$/.test(named) ? [...new Set(named.match(/\d+/g)!.map(Number))] : [];
  if (!decision || numbers.some((n) => !answers[n - 1]) || numbers.length * 2 <= answers.length || redactSecretsInText(decision) !== decision) return;
  const agree = numbers.map((n) => answers[n - 1]!.botId);
  const votes = answers.map(({ text }) => readVote([text], question));
  const keys = votes.map(({ pick }) => pick ?? "");
  const own = numbers.map((n) => votes[n - 1]!);
  const said = own.flatMap(({ pick }) => pick ?? []);
  if (said.some((key, i) => said.slice(i + 1).some((other) => apart(question, key, other)))) return;
  // the shortest claims no more than the others said
  const first = own.filter(({ pick }) => pick).sort((a, b) => a.pick!.length - b.pick!.length)[0];
  const shown = first?.pick ?? decision.toLowerCase();
  if (!numbers.every((n) => keys[n - 1] || backs(answers[n - 1]!.text, shown))) return;
  const most = keys.find((key) => key && keys.filter((other) => other === key).length * 2 > keys.length);
  if (most && !answers.every(({ botId }, i) => keys[i] !== most || agree.includes(botId))) return;
  return { decision: first?.decision ?? decision, reason: first?.reason ?? "", agree };
}

export async function openVerdict(instance: ProviderInstance, quick: QuickText, line: Message, answers: { botId: string; text: string }[], signal: AbortSignal): Promise<CouncilVerdict | undefined> {
  const question = redactSecretsInText(line.text ?? "");
  const reply = await instance.generateText!(verdictPrompt(question, answers.map(({ text }) => text)), { ephemeral: true, lean: true, signal, timeoutMs: CAP_MS, system: COUNCIL_SYSTEM, quick });
  return readVerdict(reply, question, answers);
}
