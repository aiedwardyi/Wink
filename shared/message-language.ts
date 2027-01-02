// Which language a group message is in: the Translate button and the server's check of an answer share one rule.
import { EVERYONE_MENTION } from "./room-routing.ts";

type MessageLanguage = "en" | "ko";

const everyone = new RegExp(`(?<![\\p{L}\\p{N}_])@${EVERYONE_MENTION.name}(?!\\w)`, "gu");

const lettersIn = (text: string) => text.match(/\p{L}/gu) ?? [];
/** The words and numbers alone: 1.2 is not 12 and -5 is not 5, but 1,000 is 1000. */
const lettersAndNumbers = (text: string) =>
  text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").match(/(?<![\p{L}\p{N}])[-\u2212](?=\d)|\d+(?:[.:]\d+)*|[\p{L}\p{N}]/gu)?.join("").replaceAll("\u2212", "-") ?? "";

export function translationNames(source: string | null, names: readonly string[] = []) {
  const known = new Set(names.filter((name) => name.trim() && (source === null || source.includes(name))));
  const candidates = [...known].sort((a, b) => b.length - a.length);
  const pattern = candidates.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const match = pattern ? new RegExp(`@(?:${pattern})[님씨]?(?!\\w)|(?<![\\p{L}\\p{N}_])(?:${pattern})[님씨]?(?![\\p{L}\\p{N}_])|${everyone.source}`, "gu") : everyone;
  const without = (text = source ?? "", author?: string): string => {
    if (author && !known.has(author) && text.includes(author)) return translationNames(text, [...known, author]).without();
    return text.replace(match, "");
  };
  return { without };
}

export function alreadyInLanguage(text: string, lang: MessageLanguage, original?: string): boolean {
  const letters = lettersIn(text);
  const hangul = letters.filter((letter) => /\p{Script=Hangul}/u.test(letter)).length;
  if (lang === "ko" && original && original !== text) {
    if (hangul && alreadyInLanguage(original, lang)) return true;
    if (!hangul && !/\p{L}/u.test(translatable(text, lang))) return true;
  }
  return lang === "en" ? hangul === 0 : hangul >= letters.length / 2;
}

/** A link, @mention, address, path or file name: a translation keeps it as it is. */
const isKept = (word: string) =>
  /:\/\/|\\|^www\.|^[("'[]*@|^[^@]+@[^@]+\.|^(?:[a-z]:|~|\.{1,2})?\/[^/]|\.[a-z][a-z0-9]{1,4}(?![a-z0-9])/i.test(word) || word.split("/").length > 2;
/** OK, LGTM, GitHub: Korean writes these the same way. */
const isLabel = (word: string) => /^[^a-zA-Z]*[A-Z]{2,4}[^a-zA-Z]*$|[a-z][A-Z]/.test(word);

/** No code and no ㅋㅋ. */
const prose = (text: string) => text.replace(/```[\s\S]*?```|`[^`\n]+`|[ㄱ-ㅎㅏ-ㅣ]+/g, " ");

/** The words a translation has to change: no code, links, paths or ㅋㅋ. */
const translatable = (text: string, lang: MessageLanguage) =>
  prose(text).split(/\s+/).filter((word) => !isKept(word) && !(lang === "ko" && isLabel(word))).join(" ");

/** The words to translate, names left out, are in another language: not only code, links, emoji or the reader's own language. */
export const needsTranslation = (text: string, lang: MessageLanguage, original?: string): boolean => !alreadyInLanguage(translatable(text, lang), lang, original && translatable(original, lang));

/** Enough words to say something: a name, a label, a link or a time is not. */
function saysSomething(side: string): boolean {
  const words = side.trim().split(/\s+/).filter((word) => /\p{L}/u.test(word) && !isKept(word));
  if (/\p{Script=Hangul}/u.test(words.join(""))) return words.length > 1 || /[다요죠][^\p{L}\p{N}]*$|[.!?。]$/u.test(words[0]!);
  return words.length > 1 && words.some((word) => /^\P{L}*\p{Ll}/u.test(word)) || /^\p{Lu}\p{Ll}{2,}[.!?]+$/u.test(words.join(" "));
}

/** The line goes on in the other language here. */
function changesLanguage(before: string, after: string, seam: string): boolean {
  const left = before.slice(before.lastIndexOf("\n") + 1).trimEnd().split(/(?<=[.!?。])\s+/).at(-1)!, right = after.trimStart().split(/\n|(?<=[.!?。])\s+/, 1)[0]!;
  const inPath = seam === "/" && `${left} ${right}`.split(/\s+/).some((word) => /[\\/]/.test(word) && !word.includes("://"));
  return !inPath && /\p{Script=Hangul}/u.test(left) !== /\p{Script=Hangul}/u.test(right) && saysSomething(left) && saysSomething(right);
}

// A slash or hyphen inside a path, date or word belongs to it.
const languageLines = (text: string) => text.replace(/(?<=[ \t])[/-](?=[ \t])|(?<=\p{L}[.!?。])[/-]|[|\u2013\u2014]/gu, "\n")
  .replace(/[ \t]*[([（]([^()[\]（）\n]+)[)\]）](?=[^\p{L}\p{N}\n]*$|[.!?。])/gmu, (whole, inside: string, at: number, all: string) => changesLanguage(all.slice(0, at), inside, "(") ? `\n${inside}\n` : whole)
  .replace(/(?<=[.!?。])[ \t]+|(?<=[^\s\d])[:：][ \t]*(?=[^\s\d\\/])|(?<=[^\s\d])\/(?=[^\s\d/])/gu, (seam, at: number, all: string) => changesLanguage(all.slice(0, at), all.slice(at + seam.length), seam) ? "\n" : seam);

/** Some lines in Korean, some in another language: the writer may have said it all in both. saysNothingNew tells.
 * Pass it without people's names. Quotes and labels are not the writer's own words. */
export function mayBeInBoth(text: string): boolean {
  let korean = false, other = false;
  for (const line of languageLines(prose(text).replace(/^[ \t]*>.*$/gm, "")).split("\n")) {
    const words = line.split(/\s+/).filter((word) => !isKept(word));
    if (/\p{Script=Hangul}/u.test(words.join(""))) korean = true;
    else if (/\p{L}/u.test(words.filter((word) => !isLabel(word)).join(""))) other = true;
  }
  return korean && other;
}

const SMALL_WORDS = new Set("a an the and or but if of to in on at for with by from as is are was were be been being it its this that these those i you he she we they me my your his her our their them us do does did has have had will would can could should may might not no so than then there here what which who when where how all also just only into out up down over about s t ll re ve d m".split(" "));
/** What a sentence is about: its English words without the small ones, or its Korean syllables in pairs, since Korean endings change. */
function meaning(text: string, lang: MessageLanguage): string[] {
  if (lang === "en") return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => !SMALL_WORDS.has(word));
  const syllables = text.match(/[가-힣]/g) ?? [];
  return syllables.slice(1).map((syllable, index) => syllables[index]! + syllable);
}

/** "Not" is a small word that turns a sentence around. */
const DENIAL: Record<MessageLanguage, RegExp> = {
  en: /\b(?:not|no|never|none|nothing|nobody|neither|nor|without|cannot)\b|n[’']t\b/i,
  ko: /않|못|마세요|마십시오|마시[고는]|말아|말고|마라|말 것|없|아니|금지|(?:^|\s)안[\s되된될됩됐돼]/,
};

/** Numbers and times: with another one a sentence asks for something else. */
const EXACT: Record<MessageLanguage, RegExp> = {
  en: /\d+|\b(?:noon|midnight|morning|afternoon|evening|night|today|tonight|tomorrow|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/g,
  ko: /\d+|정오|자정|아침|오전|오후|저녁|밤|오늘|내일|모레|어제|[월화수목금토일]요일/g,
};

const sentencesIn = (text: string) => text.split(/(?<=[.!?。])\s+|\n+/).filter(lettersAndNumbers);

/** One line in two languages comes back as the same words twice: "Done (Done)". */
const translatedSentences = (translation: string) => sentencesIn(languageLines(translation)).flatMap((sentence) => {
  const halves = sentence.split(/[(（:：/]/).filter(lettersAndNumbers);
  return halves.length === 2 && lettersAndNumbers(halves[0]!) === lettersAndNumbers(halves[1]!) ? halves : [sentence];
});

/** Every sentence of it stands in the message word for word. */
export function onlyRepeats(translation: string, message: string): boolean {
  const written = new Set(sentencesIn(languageLines(message)).map(lettersAndNumbers));
  return translatedSentences(translation).every((sentence) => written.has(lettersAndNumbers(sentence)));
}

/** Part of the message is missing from it. */
export const leavesOut = (translation: string, message: string): boolean => translatedSentences(translation).length < sentencesIn(languageLines(message)).length;

/** The message's own lines in the reader's language. `without` takes people's names out of a line. */
export const readersHalf = (message: string, lang: MessageLanguage, without = (line: string) => line): string =>
  languageLines(message).split("\n").filter((line) => /[가-힣]/.test(without(line)) === (lang === "ko")).join("\n");

/** The translation says only what the message's own lines in that language say already: its writer wrote it all in both.
 * The bars are measured on real answers: the same fact in other words shares over a quarter of its words with those lines.
 * In a short message another fact on the same topic does too, so there it takes more.
 * A number, a time or a "do not" counts as said only where those lines have it too. */
export function saysNothingNew(translation: string, message: string, lang: MessageLanguage): boolean {
  const own = readersHalf(message, lang);
  const exact = (words: string) => words.toLowerCase().match(EXACT[lang]) ?? [];
  const known = new Set(meaning(own, lang)), knownExact = new Set<string>(exact(own));
  const denies = (sentence: string) => DENIAL[lang].test(sentence);
  const written = sentencesIn(languageLines(message));
  const added = sentencesIn(languageLines(translation)).filter((sentence) => !written.some((line) => lettersAndNumbers(line).includes(lettersAndNumbers(sentence)) && denies(line) === denies(sentence)));
  if (!added.length) return true;
  if (exact(added.join("\n")).some((word) => !knownExact.has(word))) return false;
  const shared = (about: Set<string>, words: Set<string>) => [...about].filter((word) => words.has(word)).length / (about.size || 1);
  const knownPart = (text: string) => {
    const about = new Set(meaning(text, lang));
    return about.size > 1 ? shared(about, known) : 0;
  };
  const turnsAround = (sentence: string) => {
    const about = new Set(meaning(sentence, lang));
    const same = sentencesIn(own).filter((line) => {
      const words = new Set(meaning(line, lang));
      return Math.max(shared(about, words), shared(words, about)) >= (lang === "ko" ? 0.4 : 0.6);
    });
    return same.length > 0 && !same.some((line) => denies(line) === denies(sentence));
  };
  if (added.some(turnsAround)) return false;
  const all = added.join("\n"), whole = knownPart(all);
  if (new Set(meaning(all, lang)).size <= (lang === "ko" ? 16 : 8)) return whole >= 0.6;
  const lines = [added.length, sentencesIn(own).length];
  return whole >= 0.5 && Math.max(...lines) <= Math.min(...lines) * 1.25 || added.every((sentence) => knownPart(sentence) >= 0.25);
}

/** The answer is still in the source's language. Pass both without people's names, which stay as they are. */
export function leftUntranslated(source: string, answer: string, lang: MessageLanguage): boolean {
  const asked = translatable(source, lang);
  if (alreadyInLanguage(asked, lang)) return false;
  const got = translatable(answer, lang);
  return lettersIn(got).join("") === lettersIn(asked).join("") || alreadyInLanguage(got, lang === "en" ? "ko" : "en");
}
