// Which language a group message is in: the Translate button and the server's check of an answer share one rule.
type MessageLanguage = "en" | "ko";

const lettersIn = (text: string) => text.match(/\p{L}/gu) ?? [];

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

/** The words a translation has to change: no code, links, paths or ㅋㅋ. */
const translatable = (text: string, lang: MessageLanguage) =>
  text.replace(/```[\s\S]*?```|`[^`\n]+`|[ㄱ-ㅎㅏ-ㅣ]+/g, " ").split(/\s+/).filter((word) => !isKept(word) && !(lang === "ko" && isLabel(word))).join(" ");

/** The words to translate, names left out, are in another language: not only code, links, emoji or the reader's own language. */
export const needsTranslation = (text: string, lang: MessageLanguage): boolean => !alreadyInLanguage(translatable(text, lang), lang);

/** The answer is still in the source's language. Pass both without people's names, which stay as they are. */
export function leftUntranslated(source: string, answer: string, lang: MessageLanguage): boolean {
  const asked = translatable(source, lang);
  if (alreadyInLanguage(asked, lang)) return false;
  const got = translatable(answer, lang);
  return lettersIn(got).join("") === lettersIn(asked).join("") || alreadyInLanguage(got, lang === "en" ? "ko" : "en");
}
