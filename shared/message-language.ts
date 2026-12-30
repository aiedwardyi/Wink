// Which language a group message is in: the Translate button and the server's check of an answer share one rule.
type MessageLanguage = "en" | "ko";

const lettersIn = (text: string) => text.match(/\p{L}/gu) ?? [];
const lettersAndNumbers = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");

export function alreadyInLanguage(text: string, lang: MessageLanguage): boolean {
  const letters = lettersIn(text);
  const hangul = letters.filter((letter) => /\p{Script=Hangul}/u.test(letter)).length;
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
export const needsTranslation = (text: string, lang: MessageLanguage): boolean => !alreadyInLanguage(translatable(text, lang), lang);

/** Some lines in Korean, some in another language: the writer may have said it all in both. saysNothingNew tells.
 * Pass it without people's names. Quotes and labels are not the writer's own words. */
export function mayBeInBoth(text: string): boolean {
  let korean = false, other = false;
  for (const line of prose(text).split("\n")) {
    if (/^\s*>/.test(line)) continue;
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

/** The translation says only what the message's own lines in that language say already: its writer wrote it all in both.
 * The bars are measured on real answers: the same fact in other words shares over a quarter of its words with those lines.
 * In a short message another fact on the same topic does too, so there it takes more.
 * A number, a time or a "do not" counts as said only where those lines have it too. */
export function saysNothingNew(translation: string, message: string, lang: MessageLanguage): boolean {
  const own = message.split("\n").filter((line) => /[가-힣]/.test(line) === (lang === "ko")).join("\n");
  const exact = (words: string) => words.toLowerCase().match(EXACT[lang]) ?? [];
  const known = new Set(meaning(own, lang)), knownExact = new Set<string>(exact(own));
  const written = lettersAndNumbers(message);
  const added = sentencesIn(translation).filter((sentence) => !written.includes(lettersAndNumbers(sentence)));
  if (!added.length) return true;
  if (exact(added.join("\n")).some((word) => !knownExact.has(word))) return false;
  const shared = (about: Set<string>, words: Set<string>) => [...about].filter((word) => words.has(word)).length / (about.size || 1);
  const knownPart = (text: string) => {
    const about = new Set(meaning(text, lang));
    return about.size > 1 ? shared(about, known) : 0;
  };
  const newDenial = (sentence: string) => {
    const about = new Set(meaning(sentence, lang));
    const same = sentencesIn(own).filter((line) => shared(about, new Set(meaning(line, lang))) >= (lang === "ko" ? 0.4 : 0.6));
    return DENIAL[lang].test(sentence) && same.length > 0 && !same.some((line) => DENIAL[lang].test(line));
  };
  if (added.some(newDenial)) return false;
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
