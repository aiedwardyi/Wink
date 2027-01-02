// Finds a person's name written in the other alphabet: 서연 as "Seo-yeon", Edward as "에드워드".

const ONSETS = ["g|k", "kk|gg|k|g", "n", "d|t", "tt|dd|d|t", "r|l|n|", "m", "b|p", "pp|bb|b|p", "sh|s", "ss|s", "", "j|ch|z", "jj|j|ch", "ch|c", "k|c", "t", "p|ph|f", "h|"];
const VOWELS = ["a|ah", "ae|ai|ay|e", "ya|yah|ia", "yae|ye", "eo|u|uh|o|e", "e|ae|eh|ay", "yeo|you|yu|yo|yuh|eo|u", "ye|yea|yae", "o|oh", "wa|oa", "wae|we", "oe|oi|we", "yo|yoh", "u|oo|ou|woo|wu", "wo|weo", "we", "wi|wee|ui", "yu|yoo|you|u", "eu|u|oo|e", "ui|ee|eui|i|e", "i|ee|y|yi|ie|ea"];
const CODAS = ["", "k|g|c|ck", "k|g", "k", "n", "n", "n", "t|d", "l|r|ll", "k|lk", "m|lm", "l|p", "l", "l", "p", "l", "m", "p|b", "p", "t|s", "t|s", "ng", "t|j", "t|ch", "k", "t", "p", "h|t|"];

const LOAN_ONSETS = ["g|k|c", "g|k|c", "n|nn|kn", "d|t|dd", "d|t", "r|l|rr|ll|wr", "m|mm", "b|v|p|bb", "b|p", "s|sh|c|z|ss|th", "s|ss", "", "j|z|g|s", "j|z", "ch|c|tch", "k|c|ck|ch|q|x|cc", "t|th|tt", "p|f|ph|pp|ff", "h|wh|j"].map((spellings) => spellings.split("|"));
const LOAN_CODAS = new Map([[1, ["k", "c", "ck", "g"]], [4, ["n", "nn"]], [8, ["l", "ll", "r"]], [16, ["m", "mm"]], [17, ["p", "b", "pp"]], [19, ["t", "tt", "s", "th"]], [21, ["ng", "n"]]]);
const isVowel = (letter: string) => letter === "a" || letter === "e" || letter === "i" || letter === "o" || letter === "u" || letter === "y" || letter === "w";
const SILENT_ONSET = 11, EU = 18;

const syllables = (hangul: string) => [...hangul].map((letter) => {
  const code = letter.charCodeAt(0) - 0xac00;
  return { onset: Math.floor(code / 588), vowel: Math.floor((code % 588) / 28), coda: code % 28 };
});
const words = (text: string) => text.match(/[가-힣]+/g) ?? [];

function inLatin(name: string, text: string, source: string): boolean {
  return words(name).some((word) => {
    // A surname has many spellings and moves around; the given name is the telling part.
    const spelling = syllables(word.length > 2 ? word.slice(-2) : word)
      .map(({ onset, vowel, coda }) => `(?:${ONSETS[onset]})(?:${VOWELS[vowel]})(?:${CODAS[coda]})`).join("[\\s-]?");
    return (text.match(new RegExp(`(?<![a-z])${spelling}(?![a-z])`, "gi")) ?? [])
      .some((found) => /^[A-Z]/.test(found) && !source.toLowerCase().includes(found.toLowerCase()));
  });
}

/** Marks where a name may be up to after one of `spellings`, from every place marked in `places`. */
function follow(name: string, places: Uint8Array, spellings: readonly string[]): Uint8Array {
  const next = new Uint8Array(name.length + 1);
  for (let at = 0; at <= name.length; at++) {
    if (places[at]) for (const spelling of spellings) if (name.startsWith(spelling, at)) next[at + spelling.length] = 1;
  }
  return next;
}

/** The same for one syllable: its onset, a run of vowels, an h or r nobody hears, its coda. All places at once: trying each split in turn can take hours. */
function afterSyllable(name: string, places: Uint8Array, { onset, vowel, coda }: ReturnType<typeof syllables>[number]): Uint8Array {
  const start = onset === SILENT_ONSET ? places : follow(name, places, LOAN_ONSETS[onset]!);
  const voweless = onset === SILENT_ONSET || vowel === EU;
  const next = new Uint8Array(name.length + 1);
  let vowels: boolean = false, h: boolean = false;
  for (let at = 0; at <= name.length; at++) {
    const inVowels: boolean = vowels, afterH = h;
    vowels = (voweless && start[at] === 1) || (at > 0 && (inVowels || start[at - 1] === 1) && isVowel(name[at - 1]!));
    h = vowels || (inVowels && name[at - 1] === "h");
    if (h || (afterH && name[at - 1] === "r")) next[at] = 1;
  }
  const codas = LOAN_CODAS.get(coda);
  return codas ? follow(name, next, codas) : next;
}

function inHangul(name: string, text: string, source: string): boolean {
  const parts = name.toLowerCase().match(/[a-z]{3,}/g) ?? [];
  return words(text).some((word) => {
    if (source.includes(word)) return false;
    const heard = syllables(word);
    // One syllable is too common a word to be a name, unless it is addressed as one.
    const single = /^.[님씨]$/.test(word);
    return parts.some((part) => {
      let places: Uint8Array = Uint8Array.of(1);
      for (const [index, syllable] of heard.entries()) {
        places = afterSyllable(part, places, syllable);
        if (!places.includes(1)) return false;
        if ((index > 0 || single) && (places[part.length] || (part.endsWith("e") && places[part.length - 1]))) return true;
      }
      return false;
    });
  });
}

/** `text` holds the name in the other alphabet, in a spelling the source did not use. */
export function respellsName(name: string, text: string, source: string): boolean {
  return inLatin(name, text, source) || inHangul(name, text, source);
}
