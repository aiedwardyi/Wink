import { speakable } from "../speech-text.ts";

type Language = "en" | "ko";
export type Phrase = { lang: Language; text: string; pause: number };
const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const months = "January February March April May June July August September October November December".split(" ");
const hours = "열두 한 두 세 네 다섯 여섯 일곱 여덟 아홉 열 열한".split(" ");
const koDigits = "영일이삼사오육칠팔구";

function english(n: number): string {
  if (n < 20) return small[n];
  for (const [amount, name] of [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1000, "thousand"], [100, "hundred"], [10, ""]] as const) {
    if (n < amount) continue;
    const high = Math.floor(n / amount);
    const head = name ? english(high) + " " + name : tens[high];
    return head + (n % amount ? " " + english(n % amount) : "");
  }
  return "";
}
function korean(n: number): string {
  if (n < 10) return koDigits[n];
  for (const [amount, unit] of [[1e12, "조"], [1e8, "억"], [1e4, "만"], [1000, "천"], [100, "백"], [10, "십"]] as const) {
    if (n < amount) continue;
    const high = Math.floor(n / amount);
    return (high === 1 && amount <= 1e4 ? "" : korean(high)) + unit + (n % amount ? korean(n % amount) : "");
  }
  return "";
}


const ordinal = new Map(Object.entries({ one:"first", two:"second", three:"third", five:"fifth", eight:"eighth", nine:"ninth", twelve:"twelfth", twenty:"twentieth", thirty:"thirtieth" }));
const units = new Map(Object.entries({
  gb:["gigabyte","기가바이트"], mb:["megabyte","메가바이트"], kb:["kilobyte","킬로바이트"], tb:["terabyte","테라바이트"],
  min:["minute","분"], sec:["second","초"],
  kg:["kilogram","킬로그램"], km:["kilometer","킬로미터"], cm:["centimeter","센티미터"], ms:["millisecond","밀리초"],
  "%":["percent","퍼센트"], "$":["dollar","달러"], "₩":["won","원"], "€":["euro","유로"], "£":["pound","파운드"],
}));

export function spoken(text: string, lang: Language) {
  const ko = lang === "ko";
  const say = ko ? korean : english;
  const digits = (s: string) => Array.from(s, d => say(+d)).join(" ");
  return text
    .replace(/\b(\d{4})[-/](\d\d?)[-/](\d\d?)\b/g, (raw, y, m, d) => {
      if (+m < 1 || +m > 12 || +d < 1 || +d > 31) return raw;
      if (ko) return say(+y)+" 년 "+(+m === 6 ? "유" : +m === 10 ? "시" : say(+m))+" 월 "+say(+d)+" 일";
      const day = say(+d).replace(/\w+$/, w => ordinal.get(w) ?? w+"th");
      return months[+m-1]+" "+day+" "+(+y >= 2010 && +y < 2100 ? "twenty "+say(+y%100) : say(+y));
    })
    .replace(/\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*(am|pm)\b)?/gi, (_, h, m, period) => {
      const pm = period ? period.toLowerCase() === "pm" : +h >= 12;
      if (ko) return (pm ? "오후 " : "오전 ")+hours[+h%12]+" 시"+(+m ? " "+say(+m)+" 분" : "");
      return say(+h)+(+m ? (+m < 10 ? " oh " : " ")+say(+m) : period ? "" : +h <= 12 ? " o'clock" : " hundred")+
        (period ? pm ? " P M" : " A M" : "");
    })
    .replace(/\b[vV]?(\d+(?:\.\d+){2,})/g, (_, v: string) => v.split(".").map(digits).join(ko ? " 점 " : " point "))
    .replace(/~\s*(?=\d)/g, ko ? "약 " : "about ")
    .replace(/(\d)\s*[-–—]\s*(?=\d)/g, ko ? "$1에서 " : "$1 to ")
    .replace(/([$€£₩])?(\d+(?:,\d{3})*)(?:\.(\d+))?(?:\s*(%|[kmgt]b\b|kg\b|[ck]m\b|ms\b|min\b|sec\b|기가|시|분|초|년|월|일|원))?/gi,
      (_, currency, integer, fraction, unit) => {
        const raw = integer.replaceAll(",","");
        const n = Number(raw);
        if (!Number.isSafeInteger(n)) return digits(raw);
        if (ko && unit === "시" && n <= 12) return hours[n%12]+" 시";
        const name = currency || unit?.toLowerCase();
        const label = units.get(name)?.[ko ? 1 : 0] ?? unit;
        const plural = !ko && units.get(name) && !["%", "₩"].includes(name) && (n !== 1 || fraction);
        const decimal = fraction ? (ko ? " 점 " : " point ")+digits(fraction) : "";
        return say(n)+decimal+(label ? " "+label+(plural ? "s" : "") : "");
      });
}

const sentenceEnd = /(?<!\b(?:e\.g|i\.e|etc|vs|Dr|Mr|Mrs|Ms|No|approx)\.)(?<=[.!?]["')\]]*)\s+/;
const joinEn = /\s+(?=(?:and|but|so|because|which|when|while|where|or|if|though|although|that|until|since|before|after)\b)/gi;
const joinKo = /(?<=(?:고|며|면서|지만|니까|거나|아서|어서|해서|와서|는데|으면|면))\s+/g;

function clauses(text: string, lang: Language, parts: Phrase[]) {
  const limit = lang === "ko" ? 80 : 160;
  while (text.length > limit * 0.6) {
    const places = [...text.matchAll(/(?<=[,;:])\s+/g)].map(m=>m.index);
    let cut = places.filter(i=>i<=limit).at(-1);
    if (!cut && text.length > limit) {
      const joins = [...text.matchAll(lang === "ko" ? joinKo : joinEn)].map(m=>m.index);
      cut = joins.filter(i=>i<=limit).at(-1) ?? Math.min(places[0] ?? Infinity, joins[0] ?? Infinity);
    }
    // One endless run of words or digits is still read: cut it between two words, with no added pause.
    const forced = text.length > 300 && !(cut && cut <= 300);
    if (forced) cut = Math.max(0, text.lastIndexOf(" ", 300)) || 300;
    if (!cut || !Number.isFinite(cut)) break;
    parts.push({ lang, text: text.slice(0,cut), pause: forced ? 0 : 180 });
    text = text.slice(cut).trimStart();
  }
  parts.push({ lang, text, pause: 400 });
}

export function phrases(input: string): Phrase[] {
  const result: Phrase[] = [];
  const lines = speakable(input, true).replace(/[’‘´\x60]/g,"'").replace(/[“”]/g,'"')
    .replace(/[‑–—]/g,"-").replaceAll("。",".").replaceAll("！","!").replaceAll("？","?")
    .replaceAll("e.g.,","for example,").replaceAll("i.e.,","that is,").split("\n");
  for (const line of lines) {
    for (const sentence of line.split(sentenceEnd)) {
      if (!/[\p{L}\p{N}]/u.test(sentence)) continue;
      const lang = /[가-힣]/.test(sentence) ? "ko" : "en";
      clauses(spoken(sentence,lang),lang,result);
    }
    if (result.length) result[result.length-1].pause = 600;
  }
  if (result.length) result[result.length-1].pause = 0;
  return result;
}
