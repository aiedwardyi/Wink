// Import Memory's hold rule. A line from another AI's answer is held for Keep when it hands a value over, not when it
// only names a secret word ("tracks token usage", "set up 2FA"). Auto Notes, Dreaming and recall keep secretLike.
import { redactRoomMemory, redactSecretsInText } from "./redact.ts";
import { LABEL_WORDS, plainValue, VALUE_PATTERNS } from "./memory-pass.ts";

// a value after one of these can be plain letters ("password is sunflowerlake"), so the word alone holds the line
const PASSWORD_WORDS =
  /\b(?:passwords?|passcodes?|passwd|passphrases?|private keys?|(?:card|account|routing) numbers?|cvv|ssn|social security)\b|비밀\s*(?:번호|키)|비번|암호(?!화|학)|패스워드|패스코드|개인\s*키(?!보드)|계좌\s*번호|카드\s*번호|주민\s*(?:등록\s*)?번호|핀\s*번호/i;
const EVERYDAY = String.raw`\b(?:tokens?|pins?|secrets?|credentials?|api[ _-]?keys?|otp|2fa|mfa|one[- ]time|(?:verification|security) codes?)\b`;
const EVERYDAY_WORDS = new RegExp(`${EVERYDAY}|토큰|시크릿|(?:api|에이피아이)\\s*키|인증\\s*(?:번호|코드)|보안\\s*코드|일회용\\s*(?:코드|번호)`, "i");
// a word after "is" that reads as prose, not a value
const PROSE = String.raw`(?:a|an|the|not|no|never|always|usually|often|also|still|only|just|very|too|so|now|then|in|on|at|by|for|from|with|to|under|over|about|around|every|each|all|any|some|my|our|your|his|her|their|its|this|that|what|how|why|where|when|there|same|different|high|low|fine|ok|okay|good|bad|great|enough|higher|lower|cheaper|faster|better|worse|bigger|smaller|separate|important|optional|free|cheap|expensive|limited|unlimited|private|public|new|old|tight|huge|big|small|ready|done|gone|up|down|out|off|key|\w+(?:ed|ing|ly|ful|ive|ble|ous|al))\b`;
// after the word, a value handed over: "token: x", "API key for staging is x", "credentials are a / b", "the fresh one is x"
const HANDED_AFTER = new RegExp(`[:=：][ \\t]*\\S|\\b(?:is|are|was|were)[ \\t]+(?!${PROSE})\\p{L}`, "iu");
const EVERYDAY_EN = new RegExp(EVERYDAY, "i");
const LABEL_KO = /(?:토큰|시크릿|(?:api|에이피아이)\s*키|인증\s*(?:번호|코드)|보안\s*코드|일회용\s*(?:코드|번호))\s*(?:[:=：]\s*\S|(?:은|는|이|가)\s+[^\s\p{Script=Hangul}])/iu;
const UNIT = String.raw`(?:tokens?|words?|chars?|characters?|lines?|pages?|days?|weeks?|months?|years?|hours?|hrs?|minutes?|mins?|seconds?|secs?|people|users?|members?|times?|items?|steps?|points?|pts|messages?|requests?|calls?|files?|stars?|dollars?|usd|krw|won|euros?|yen|km|kg|lbs?|miles?|ms|[kmgt]b|개|명|원|만|천|억|년|월|일|번째|자|회|시간|분|초|살|달|주|줄|글자|단어|토큰)`;
// 3 to 9 digits standing alone; a count, money, a year or a PR number is not a code
const CODE = new RegExp(`(?<![\\w$€£₩#,:/+-]|\\d\\.)(?<!\\bPR )(?!(?:19|20)\\d\\d(?!\\d))\\d{3,9}(?![\\w%:/-]|[.,]\\d)(?![ \\t]*${UNIT}(?![\\w]))`, "iu");
// digits spaced or dashed ("4 4 6 2", "12 34 56", a card number) but not a date, or a word spelled out letter by letter
const SPACED = /(?<![\w.,/-])(?!\d{4}-\d\d-\d\d)\d{1,4}(?:[ -]\d{1,4}){2,}(?![\w,/-]|\.\d)|(?<!\S)(?:\S[ \t]+){5,}\S(?!\S)/u;
const DIGIT_WORD = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const SPELLED = new RegExp(`\\b${DIGIT_WORD}(?:[ -]+${DIGIT_WORD}){2,}\\b`, "i");
const HANDED = /;|\b(?:below|next line|here(?:'s| is| are))\b/i;
const INVITE = /\b(?:invites?|invitations?|rooms?|join|codes?)\b|초대|코드/i;
const LINKISH = /:\/\/|^www\.|[\w-]\.(?:com|org|net|io|dev|ai|app|co|kr)\b|\/|^[\w.+-]+@[\w-]+\.[\w.-]+$/i;
const VERSION = /^v?\d+(?:\.\d+)+[a-z]?$/i;
const DASHED_NAME = /^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)+$/;

// a word of 6+ characters mixing letters with digits or symbols, unless it is a link, an email, a version or a model id;
// or three capitalised words run together (HarborLanternQuartz)
function valueWord(raw: string): boolean {
  const word = raw.replace(/^[.,;:!?…"'“”‘’()[\]{}]+|[.,;:!?…"'“”‘’()[\]{}]+$/gu, "");
  if (/\p{Lu}\p{Ll}+\p{Lu}\p{Ll}+\p{Lu}\p{Ll}+/u.test(word)) return true;
  return [...word].length >= 6 && /\p{L}/u.test(word) && /[\d!@#$%^&*=~|<>{}_+]/.test(word) &&
    !LINKISH.test(word) && !VERSION.test(word) && !DASHED_NAME.test(word);
}

const labelled = (line: string) => {
  const at = line.search(EVERYDAY_EN);
  return at >= 0 && HANDED_AFTER.test(line.slice(at));
};

const handsValue = (line: string) => labelled(line) || LABEL_KO.test(line) || CODE.test(line) || SPACED.test(line) || SPELLED.test(line) ||
  line.split(/\s+/).some(valueWord) || LABEL_WORDS.test(line) || HANDED.test(line);

/** A line of an import to hold back for Keep. Key shapes and password-class words hold on sight; everyday words
 * (token, PIN, API key, 2FA) only with a value; a long run only when it is not a path, link or id; a room-code shape only beside invite words. */
export function importSecret(line: string): boolean {
  if (redactSecretsInText(line) !== line || /«redacted/i.test(line) || VALUE_PATTERNS.slice(0, 3).some((pattern) => pattern.test(line))) return true;
  if (PASSWORD_WORDS.test(line)) return true;
  if (EVERYDAY_WORDS.test(line) && handsValue(line)) return true;
  const run = new RegExp(VALUE_PATTERNS[3]!.source, "g");
  for (const found of line.matchAll(run)) if (!plainValue(found[0], line.slice(Math.max(0, found.index - 40), found.index), line)) return true;
  // what the room mask still changes here is an invite-code shape
  return redactRoomMemory(line) !== line && INVITE.test(line);
}
