// Keeping secrets out of the native protocol log.
//
// The native tee writes every provider message verbatim, which is what makes
// protocol drift diagnosable — but the messages that set a session up carry
// the credentials the agent is handed: the box token and the comms token
// travel inside `session/new`'s mcpServers env, and a Composio consumer key
// travels in an MCP header. Those logs sit in ~/.orbit/native as
// ordinary files, are read by anyone debugging, and get pasted into issues.
//
// So the log keeps the SHAPE and loses the VALUES: a redacted entry still
// tells you a token was passed, under which name, and how long it was —
// enough to debug "the proxy got no token" without the token being there.

import { codeTail, messageCodes, messageFormats, roomLengths, winkFormats, winkHint, winkStarters } from "./wink-codes.mjs";

/** Key names whose value is a credential. Matched case-insensitively as a
 * substring, so KEY catches ANTHROPIC_API_KEY and x-api-key. */
const SECRET_KEY_PARTS = ["token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "auth_token"];

/** `key` alone is too broad — it matches `keyboard`, `keys`, `hotkey`. Only
 * treat it as a credential when it stands alone or is a suffix, which is how
 * every real one is spelled (API_KEY, consumer-key, xai_key). */
function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_KEY_PARTS.some((part) => lower.includes(part))) return true;
  return /(^|[_.-])keys?$/.test(lower);
}

const maskLength = (chars: number) => `«redacted ${chars} chars»`;
const mask = (value: string) => maskLength(value.length);
const REDACTION_MARKER = /^«redacted \d+ chars»$/;
const pemMask = (body: string) => {
  const trimmed = body.trim();
  return REDACTION_MARKER.test(trimmed) ? trimmed : mask(trimmed);
};

/** Walk limit, and what stands in for a subtree beyond it. */
const MAX_DEPTH = 12;
const TOO_DEEP = "«redacted: nested past the redaction depth limit»";

// ── content-shaped secrets ────────────────────────────────────────────
// What a bot's own reply, a tool title, or a permission card can carry —
// and, since the rebuild replays activity into every handed-over context,
// what would otherwise become permanent. High precision on purpose: a
// generic "long hex/base64" heuristic would rewrite real code in the
// transcript, so only shapes that are unmistakably credentials match.

const KEY_PREFIXES: RegExp[] = [
  ...messageFormats,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bAKIA[0-9A-Z]{16}\b/g, // aws access key id
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bya29\.[A-Za-z0-9._-]{16,}/g, // google oauth
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bxai-[A-Za-z0-9]{16,}/g, // xai
  /\b[sr]k_(?:live_|test_)?[A-Za-z0-9]{24,}/g, // elevenlabs / stripe
  /\bak_[A-Za-z0-9_-]{16,}/g, // composio
  /\b(?:hf|api_org)_[A-Za-z0-9]{34,}/g, // hugging face user / org
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // jwt
  /\b[a-f0-9]{8}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // mailbox pane grant
];
/** Each key shape once, without /g, so a test never carries lastIndex over. */
const KEY_SHAPES = KEY_PREFIXES.map((pattern) => new RegExp(pattern.source));
/** Shorter forms of the same prefixes, as Import Memory's base filter knows them. */
const SHORT_KEY_SHAPES = [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/, /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/, /\bxox[abposr][_-][A-Za-z0-9_-]{8,}/, /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/];
const PEM_MARK = /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

/** A credential only a machine reads (sk-…, ghp_…, github_pat_…, AKIA…, a JWT, a PEM line): never a fact a person keeps. */
export function hasMachineKey(text: string): boolean {
  return PEM_MARK.test(text) || KEY_SHAPES.some((shape) => shape.test(text)) || SHORT_KEY_SHAPES.some((shape) => shape.test(text));
}

/** The long shapes as they start in a file, where a JSON string may write a line break as \n and a web address a sign as %3D. One pass, so a long file cannot hold it up. */
const FILE_KEYS = new RegExp(`(?:(?<![A-Za-z0-9-])|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}))(?:${KEY_PREFIXES.map((pattern) => pattern.source.replace(/^\\b/, "")).join("|")})`, "g");
/** What a guide writes where a key goes, jwt.io's own example among them. */
const EXAMPLE_KEY = /example|x{4}|12345|abcde|IxMjM0NTY3ODkw/i;

/** Capitals and small letters in no order of words: an hf_ key may have no digit. */
const mixedCase = (part: string) => 4 * Math.min(part.replace(/[^A-Z]/g, "").length, part.replace(/[^a-z]/g, "").length) >= part.length;

const MAP_ADDRESS = /(?:maps\.googleapis\.com\/maps\/api\/|www\.google\.com\/maps\/embed)[^\s"'`<>]*[?&;]key=$/;
const FIREBASE_KEY = /(?:\bapiKey["']?\s*:|(?:\b|_)FIREBASE_API_KEY\s*=)\s*["'`]?$/;
const FIREBASE_BESIDE = /auth_?domain|messaging_?sender_?id|\bappId["']?\s*:\s*["'`]\d+:\d+:/i;

/** A website's own key, meant for every visitor, when the text says so: Google's paid AI keys look like its map and Firebase ones. */
function publicKey(key: string, text: string, at: number): boolean {
  if (key.startsWith("eyJ")) {
    try { return JSON.parse(atob(key.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")))?.role === "anon"; } catch { return false; }
  }
  if (!key.startsWith("AIza")) return false;
  const before = text.slice(Math.max(0, at - 400), at);
  if (MAP_ADDRESS.test(before)) return true;
  const end = at + key.length;
  return FIREBASE_KEY.test(before) && FIREBASE_BESIDE.test(`${before.split(/[{}]/).at(-1)} ${text.slice(end, end + 400).split(/[{}]/)[0]}`);
}

/** True when a file holds a key itself: names like `sk-estimator-doc-link` have a key's shape, but none has a long random part. */
export function holdsRealKey(text: string): boolean {
  for (const { 0: key, index } of text.matchAll(FILE_KEYS)) {
    if (EXAMPLE_KEY.test(key) || publicKey(key, text, index)) continue;
    // An aws id may hold a single digit, too few to look random.
    if (/^AKIA.*\d/.test(key) || key.split(/[-_.]/).some((part) => part.length > 12 && /[a-z]/i.test(part) && (looksRandom(part) || mixedCase(part)))) return true;
  }
  return false;
}

const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi;
const PEM_BLOCK = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;
/** The same block with its END still in flight. PEM_BLOCK cannot match it, so
 * both the stream masker and a completed full-text field hold from BEGIN
 * rather than letting a body no later chunk can match go out raw. Single-match
 * on purpose: a second unterminated BEGIN is swallowed into the first
 * placeholder's count, which loses a little shape but never a byte of key. */
const PEM_OPEN = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)(?![\s\S]*-----END [A-Z ]*PRIVATE KEY-----)([\s\S]*)$/;
/** The closing delimiter on its own, to end a block the masker is counting. */
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length; prose after a colon
 * ("password: leave blank…") has spaces and does not match. */
const KEY_VALUE =
  /\b((?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)(?:[_-]?key)?s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=!@#$%^*?-]{8,})\3/gi;
/** Room memory only: chat says "the code is ready", "my pin is on the fridge" and "#3B82F6". */
const PROSE_SECRET = /((?:\b(?:wifi[ \t]+password|password|passcode|passphrase)\b[ \t]*(?:is[ \t]+|[:=][ \t]*)|비밀번호(?:는|가)?[ \t]*(?:[:=][ \t]*)?))(["']?)((?!\$\{)[A-Za-z0-9._~+/=!@#$%^*?-]+)\2/gi;
/** 4+ chars with a digit or symbol; plain words ("stored", "opensesame") stay prose. */
const PROSE_VALUE = /^(?=.{4}).*[\d!@#$%^*?~+=]/;
/** "2026년", "8~16자", "12/28까지" and "1588-1234로 문의" are no passwords; "4471입니다" and "1234번이에요" are. */
const COUNTED = /^\d+(?:(?<=^\d{1,3})%(?![\w!@#$^*?~+=-])|(?:[~/.-]\d+)*(?:[만천억여] ?)?(?:[년월시분초원층호개건명자회차]|비트|바이트|글자|일 ?(?:동안|마다|뒤|후|넘)|번(?:이나| ?(?:바[꾸꿔꿨뀌]|틀|시도|만에|넘|이상)))|(?:[~/.-]\d+)+(?:일?(?:에(?!요)|까지|부터)| ?(?:오[전후]|이[전후]|기준|\([월화수목금토일])| ?번?(?:으?로)? ?(?:문의|전화|연락|문자|물어)))/;
const KOREAN_LEAD = /(?:비밀번호(?:[는가](?:[ \t]*[:=])?|[ \t]*[:=])|(?:password|token)["']?[ \t]*[:=])[ \t"'`*]*/;
/** "최대4096", "별관301" and "오피스365" are counts and names. */
const NUMBERED = /(?:약|총|최대|최소|평균|[본별신]관|회의실|강의실|내선|(?:고객|콜)센터)\d|[가-힣]{0,9}(?:오피스|소프트|한[글컴셀쇼]|엑셀|워드|포인트|윈도우)(?:365|20\d\d)/;
/** Hangul with three digits or signs hard on it: not "뭐예요???" or "안전100%". */
const KOREAN_VALUE = /[가-힣]{1,40}(?=[!^*?~+=]*[\d@#$%])(?!\d+%)[\d!@#$%^*?~+=]{3}(?:[\w.~+/=!@#$%^*?-]*[\w~+/=!@#$%^?-])?/;
/** Where the phrase that tells it ends: "매달1000원씩" and "특수문자!@#를 넣어요" go on. */
const KOREAN_END = /["'`*]*(?:[야고다요](?![가-힣])|[ \t]*(?:$|[.;!?…)\]}|<ㄱ-ㅣ]|&\w+=|(?:,|(?<=[ \t])\/)(?![ \t]*(?:[가-힣]+ ?)?\d)|\([^()\n]{1,60}\)[ \t]*(?:$|[.,])|입니|인데|맞(?!은)|이?(?:[에예]요|라고|[었였])|(?:이[야고다며]|임)(?![가-힣])|으?로 ?(?:바[꾸꿔꿨뀌]|변경|설정|하세|해[ 요줘]|했)|[을를]? ?(?:입력|쓰세)))/;
const KOREAN_SECRET = new RegExp(`(${KOREAN_LEAD.source})(?!${NUMBERED.source})(${KOREAN_VALUE.source})(?=${KOREAN_END.source})`, "gim");
const KOREAN_HINT = /[가-힣][\d!@#$%^*?~+=]{3}/;
/** For whole texts only: a live piece may stop before the word that shows it is no password. */
const hideKorean = (text: string) => KOREAN_HINT.test(text) ? text.replace(KOREAN_SECRET, (_m, lead: string, value: string) => lead + mask(value)) : text;
const ROOM_CODE = /(?<![\p{L}\p{N}_#])[2-9A-HJ-NP-Z]{6}(?:[2-9A-HJ-NP-Z]{2})?(?![\p{L}\p{N}_])/gu;

const CODE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\??\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ENV_REF = /^\$[A-Z_][A-Z0-9_]*$/;
/** Dotted words with nothing called after them pass only off one of these. */
const CODE_RECEIVER =
  /^(?:process|os|env|import|window|globalThis|self|this|localStorage|sessionStorage|config|settings|options|opts|props|ctx|req|request|res|args|params|secrets|vault|credentials|creds)\??\./;

/** Long digit runs, letter-digit churn, or scattered single-letter case runs. */
function looksRandom(value: string): boolean {
  if (/\d/.test(value) && (/\d{4}/.test(value) || (value.match(/(?=[A-Za-z]\d|\d[A-Za-z])/g)?.length ?? 0) >= 3)) return true;
  let singles = 0;
  for (const word of value.match(/[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]+|[A-Z]|\d+/g) ?? []) if (word.length === 1 && ++singles >= 2) return true;
  return false;
}

/** A KEY_VALUE value that reads a credential instead of holding one:
 * `localStorage.getItem(`, `process.env.API_KEY`, `$API_KEY`, `Hasher::new`. */
function isCodeValue(quote: string, value: string, text: string, end: number): boolean {
  if (ENV_REF.test(value)) return !looksRandom(value);
  if (quote) return false;
  if (text[end] !== "(" && text[end] !== "[" && !text.startsWith("::", end) && !CODE_RECEIVER.test(value)) return false;
  return CODE_NAME.test(value) && !looksRandom(value);
}

/** A config dump's own `key` field, both sides quoted. Bare `key` stays out of
 * KEY_VALUE: unquoted it is prose ("the primary key: customer_id"). No
 * secret-shaped name shares the burden here, hence the higher floor. */
const CONFIG_KEY_FIELD = /(["']key["']\s*:\s*)(["'])([A-Za-z0-9._~+/=-]{16,})\2/gi;

/** The same field with its closing quote still in flight. It matches nothing
 * above, so safeCut holds from where it opened rather than letting the head of
 * a value go out in pieces. */
const CONFIG_KEY_OPEN = /["']key["']\s*:\s*["'][A-Za-z0-9._~+/=-]*$/i;

/** Bound for delimiter prefixes whose regexes can grow without a terminator
 * (`-----BEGIN [A-Z ]*…`). Ordinary text uses secretPrefixStart instead. */
const STREAM_HOLD = 96;

/** Enough of an open block's tail to still match an END split across chunks. */
const PEM_TAIL_HOLD = 96;

const APP_MAKER_LIST = /<wink-(desktop|downloads)>[\s\S]*?(?:<\/wink-\1>|$)/g;
const STREAM_MATCHERS: RegExp[] = [APP_MAKER_LIST, PEM_BLOCK, ...KEY_PREFIXES, BEARER, KEY_VALUE, CONFIG_KEY_FIELD];

/** A literal every content pattern above needs; text with none has nothing to mask. */
const SECRET_HINT = /<wink-(?:desktop|downloads)>|-----BEGIN |sk-|gh[pousr]_|github_pat_|xox[abposr]-|AKIA|AIza|ya29\.|npm_|xai-|[sr]k_|ak_|hf_|api_org_|eyJ|\.[A-Za-z0-9_-]{43}|bearer|api[_-]?key|secret|token|passw|authorization|access[_-]?key|private[_-]?key|["']key["']/i;
const hasHint = (text: string) => SECRET_HINT.test(text) || winkHint.test(text);

const WORD_CHAR = /[A-Za-z0-9_]/;
const JWT_SEG_CHAR = /[A-Za-z0-9_-]/;
const BEARER_TOKEN_CHAR = /[A-Za-z0-9._~+/=-]/;
const KV_VALUE_CHAR = /[A-Za-z0-9._~+/=!@#$%^*?-]/;
const CONFIG_VALUE_CHAR = /[A-Za-z0-9._~+/=-]/;
const SECRET_KEY_NAME =
  /^(?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)(?:[_-]?key)?s?$/i;
const SECRET_NAME_STEMS = [
  "apikey", "api_key", "api-key", "secret", "token", "password", "passwd",
  "authorization", "authtoken", "auth_token", "auth-token",
  "accesskey", "access_key", "access-key",
  "privatekey", "private_key", "private-key",
];
const SECRET_NAME_SUFFIXES = ["", "s", "key", "_key", "-key", "keys", "_keys", "-keys"];
/** Every beginning of every such name, so a streamed word is looked up instead of compared with each. */
const SECRET_NAME_STARTS = new Set(SECRET_NAME_STEMS.flatMap((stem) => SECRET_NAME_SUFFIXES.flatMap((suffix) =>
  Array.from(stem + suffix, (_, i) => (stem + suffix).slice(0, i + 1)))));

const KEY_STARTERS: Array<readonly [string, RegExp]> = [
  ["sk-ant-", /[A-Za-z0-9_-]/],
  ["sk-proj-", /[A-Za-z0-9_-]/],
  ["sk-live-", /[A-Za-z0-9_-]/],
  ["sk-test-", /[A-Za-z0-9_-]/],
  ["sk-", /[A-Za-z0-9_-]/],
  ["github_pat_", /[A-Za-z0-9_]/],
  ["ghp_", /[A-Za-z0-9]/],
  ["gho_", /[A-Za-z0-9]/],
  ["ghu_", /[A-Za-z0-9]/],
  ["ghs_", /[A-Za-z0-9]/],
  ["ghr_", /[A-Za-z0-9]/],
  ["xoxa-", /[A-Za-z0-9-]/],
  ["xoxb-", /[A-Za-z0-9-]/],
  ["xoxp-", /[A-Za-z0-9-]/],
  ["xoxo-", /[A-Za-z0-9-]/],
  ["xoxs-", /[A-Za-z0-9-]/],
  ["xoxr-", /[A-Za-z0-9-]/],
  ["AKIA", /[0-9A-Z]/],
  ["AIza", /[0-9A-Za-z_-]/],
  ["ya29.", /[A-Za-z0-9._-]/],
  ["npm_", /[A-Za-z0-9]/],
  ["xai-", /[A-Za-z0-9]/],
  ["sk_live_", /[A-Za-z0-9]/],
  ["sk_test_", /[A-Za-z0-9]/],
  ["rk_live_", /[A-Za-z0-9]/],
  ["rk_test_", /[A-Za-z0-9]/],
  ["sk_", /[A-Za-z0-9]/],
  ["rk_", /[A-Za-z0-9]/],
  ["ak_", /[A-Za-z0-9_-]/],
  ["hf_", /[A-Za-z0-9]/],
  ["api_org_", /[A-Za-z0-9]/],
  ...messageCodes,
];
const LOG_STARTERS = [...KEY_STARTERS, ...winkStarters];
const LOG_MATCHERS = [...STREAM_MATCHERS, ...winkFormats];

function atWordBoundary(text: string, i: number): boolean {
  const prev = i === 0 ? "" : text[i - 1]!;
  const curr = text[i] ?? "";
  return WORD_CHAR.test(prev) !== WORD_CHAR.test(curr);
}

function charsetRun(s: string, re: RegExp): boolean {
  for (const c of s) {
    if (!re.test(c)) return false;
  }
  return true;
}

function couldBeJwt(s: string): boolean {
  if ("eyJ".startsWith(s)) return true;
  if (!s.startsWith("eyJ")) return false;
  let segs = 1;
  let n = 0;
  for (let i = 3; i < s.length; i++) {
    const c = s[i]!;
    if (c === ".") {
      if (n < 8 || segs >= 3) return false;
      segs += 1;
      n = 0;
      continue;
    }
    if (!JWT_SEG_CHAR.test(c)) return false;
    n += 1;
  }
  return true;
}

function couldBeKeyPrefix(s: string, log: boolean): boolean {
  if (log && s.length <= roomLengths[1] && /^[A-Z0-9]+$/.test(s)) return true;
  if (couldBeJwt(s)) return true;
  if (/^(?:[a-f0-9]{1,8}|[a-f0-9]{8}\.[A-Za-z0-9_-]{0,42})$/.test(s)) return true;
  for (const [starter, charset] of log ? LOG_STARTERS : KEY_STARTERS) {
    if (starter.startsWith(s)) return true;
    if (s.startsWith(starter) && charsetRun(s.slice(starter.length), charset)) return true;
  }
  return false;
}

function couldBeBearer(s: string): boolean {
  if (/^b(e(a(r(e(r)?)?)?)?)?$/i.test(s)) return true;
  const m = /^(Bearer)(\s+)(.*)$/i.exec(s);
  if (!m) return false;
  return charsetRun(m[3]!, BEARER_TOKEN_CHAR);
}

function couldBePemBegin(s: string): boolean {
  if (s.length === 0 || s.length > STREAM_HOLD) return false;
  if (/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(s)) return false;
  if (/^-{1,5}$/.test(s)) return true;
  if (/^-----B(E(G(I(N)?)?)?)?$/.test(s)) return true;
  if (/^-----BEGIN [A-Z ]*$/.test(s)) return true;
  return /^-----BEGIN [A-Z ]*P(R(I(V(A(T(E( (K(E(Y-{0,5})?)?)?)?)?)?)?)?)?)?$/.test(s);
}

function couldBeConfigKey(s: string): boolean {
  if (s[0] !== '"' && s[0] !== "'") return false;
  const rest = s.slice(1);
  if (rest.length === 0) return true;
  if (/^k(e(y)?)?$/i.test(rest)) return true;
  if (!/^key/i.test(rest)) return false;
  let i = 3;
  if (i >= rest.length) return true;
  // CONFIG_KEY_FIELD / CONFIG_KEY_OPEN use ["']key["'] — the two name quotes
  // are independent, so "key' and 'key" are still field prefixes.
  if (rest[i] !== '"' && rest[i] !== "'") return false;
  i += 1;
  while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
  if (i >= rest.length) return true;
  if (rest[i] !== ":") return false;
  i += 1;
  while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
  if (i >= rest.length) return true;
  const q2 = rest[i]!;
  if (q2 !== '"' && q2 !== "'") return false;
  i += 1;
  while (i < rest.length && CONFIG_VALUE_CHAR.test(rest[i]!)) i += 1;
  if (i >= rest.length) return true;
  return false;
}

function couldBecomeSecretKeyName(id: string): boolean {
  if (SECRET_KEY_NAME.test(id)) return true;
  if (id.endsWith("_") || id.endsWith("-")) return true;
  const lower = id.toLowerCase();
  if (SECRET_NAME_STARTS.has(lower)) return true;
  for (let i = 1; i < lower.length; i++) {
    if ((lower[i - 1] === "_" || lower[i - 1] === "-") && SECRET_NAME_STARTS.has(lower.slice(i))) return true;
  }
  return false;
}

function couldBeKeyValue(s: string): boolean {
  if (!/^[A-Za-z0-9_-]/.test(s)) return false;
  let i = 0;
  while (i < s.length && /[A-Za-z0-9_-]/.test(s[i]!)) i += 1;
  const id = s.slice(0, i);
  if (i >= s.length) return couldBecomeSecretKeyName(id);
  if (!SECRET_KEY_NAME.test(id)) return false;
  if (s[i] === '"' || s[i] === "'") i += 1;
  if (i >= s.length) return true;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return true;
  if (s[i] !== "=" && s[i] !== ":") return false;
  i += 1;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return true;
  if (s[i] === '"' || s[i] === "'") i += 1;
  if (i >= s.length) return true;
  while (i < s.length && KV_VALUE_CHAR.test(s[i]!)) i += 1;
  // A lone trailing ":" may still become "::", which isCodeValue lets through.
  return i >= s.length || (i === s.length - 1 && s[i] === ":");
}

/** Leftmost index of a suffix that could still complete into a secret match. */
function secretPrefixStart(text: string, log: boolean, from = 0): number {
  for (let i = from; i < text.length; i++) {
    const suffix = text.slice(i);
    if ("<wink-desktop>".startsWith(suffix) || "<wink-downloads>".startsWith(suffix) || couldBePemBegin(suffix) || couldBeConfigKey(suffix)) return i;
    if (!atWordBoundary(text, i)) continue;
    if (couldBeKeyPrefix(suffix, log) || couldBeBearer(suffix) || couldBeKeyValue(suffix)) return i;
  }
  return text.length;
}

/** How much of the buffer may be masked and emitted now. A match reaching the
 * unsettled tail can still grow, and masking it strands the rest of the secret
 * in a later chunk with no prefix left to match — so it stays whole in the hold
 * until a non-matching character or flush() ends it. */
function safeCut(text: string, log: boolean): number {
  // No match without a hint, and every prefix that has none yet is free of spaces: only the last word can still grow.
  const label = log && codeTail.exec(text);
  if (!label && !hasHint(text)) return secretPrefixStart(text, log, Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n")) + 1);
  let cut = Math.min(label ? label.index : text.length, secretPrefixStart(text, log));
  const spans = (log ? LOG_MATCHERS : STREAM_MATCHERS).flatMap((re) =>
    [...text.matchAll(re)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const),
  );
  const open = CONFIG_KEY_OPEN.exec(text);
  if (open) spans.push([open.index, text.length] as const);
  const openPem = PEM_OPEN.exec(text);
  if (openPem) spans.push([openPem.index, text.length] as const);
  // Regexes from different families can overlap, so one shift can expose another.
  // A match that reaches EOS can still grow; treat that as overlapping the cut.
  for (let moved = true; moved; ) {
    moved = false;
    for (const [start, end] of spans) {
      // end === text.length: match ends at EOS and could still grow in the next chunk.
      if (start < cut && (end > cut || end === text.length)) {
        cut = start;
        moved = true;
      }
    }
  }
  return cut;
}

/** An answer that starts over inside a key goes on with letters no prefix marks any more: hides them by the end of the dropped piece. */
export class RestartedKeyMasker {
  private itemId: string | undefined;
  private text = "";
  private cut = "";
  private held = false;

  push(itemId: string | undefined, delta: string): string {
    this.next(itemId);
    this.text += delta;
    if (!this.held) return delta;
    if (safeCut(this.cut + this.text, false) < this.cut.length) return "";
    this.held = false;
    return this.hide(this.text);
  }

  end(itemId: string | undefined, text = ""): { text: string; tail?: string } {
    this.next(itemId);
    return { text: this.hide(text), ...(this.held && { tail: this.hide(this.text) }) };
  }

  private next(itemId: string | undefined) {
    if (itemId && this.itemId && itemId !== this.itemId) {
      const whole = this.cut + this.text;
      const end = whole.slice(safeCut(whole, false));
      // A name alone, like "token: ", is no part of its value yet.
      this.cut = /[\s"'=:]$/.test(end) && !PEM_OPEN.test(end) ? "" : end;
      this.held = this.cut !== "";
      this.text = "";
    }
    this.itemId = itemId ?? this.itemId;
  }

  private hide(text: string): string {
    const whole = this.cut + text;
    const matches = [...STREAM_MATCHERS.flatMap((re) => [...whole.matchAll(re)]), ...whole.matchAll(new RegExp(PEM_OPEN, "g"))];
    const reach = Math.max(0, ...matches.filter((match) => match.index < this.cut.length).map((match) => match.index + match[0].length - this.cut.length));
    return reach ? maskLength(reach) + text.slice(reach) : text;
  }
}

/** Only a real stream end tears a masker down: an assistant_text item.completed
 * ends its text block, a turn boundary ends every stream. Mid-stream events
 * must not, or an open block's body reaches a fresh masker with no BEGIN to match. */
const STREAM_BOUNDARIES = new Set(["turn.completed", "turn.retrying", "session.exited"]);
export const endsContentStream = (type: string | undefined, itemType?: string): boolean =>
  !!type && (STREAM_BOUNDARIES.has(type) || (type === "item.completed" && itemType === "assistant_text"));

/** Flushes and drops the maskers this event ends. */
export function flushEndedMaskers(
  byKind: Map<string, StreamSecretMasker> | undefined,
  type: string | undefined,
  itemType?: string,
): Array<{ streamKind: string; tail: string }> {
  if (!byKind || !endsContentStream(type, itemType)) return [];
  // The piece a retry drops may end inside a key; its held end stays held.
  const kinds = type === "item.completed" ? ["assistant_text"] : [...byKind.keys()].filter((kind) => type !== "turn.retrying" || kind !== "assistant_text");
  const tails: Array<{ streamKind: string; tail: string }> = [];
  for (const streamKind of kinds) {
    const masker = byKind.get(streamKind);
    if (!masker) continue;
    byKind.delete(streamKind);
    const tail = masker.flush();
    if (tail) tails.push({ streamKind, tail });
  }
  return tails;
}

/** Length of a body after trim(), accumulated over chunks nobody keeps. */
class TrimmedLength {
  private started = false;
  private pending = 0;
  value = 0;

  add(text: string) {
    const first = text.search(/\S/);
    if (first < 0) {
      if (this.started) this.pending += text.length;
      return;
    }
    const trailing = text.search(/\s*$/);
    this.value += this.pending + (this.started ? first : 0) + (trailing - first);
    this.pending = text.length - trailing;
    this.started = true;
  }
}

/** Hold a raw suffix across SSE / NDJSON chunks so `sk-ant` + `-api03-…`
 * still redacts. Emits only the safe prefix; call flush() at stream end.
 *
 * A PEM body is the one secret longer than any hold, so once a block opens the
 * masker stops buffering it and starts COUNTING: it is going to be masked
 * whatever arrives, and holding it would buffer the rest of the response and
 * rescan all of it on every chunk. */
export class StreamSecretMasker {
  private readonly redact: (text: string) => string;
  constructor(target: "log" | "message" = "message") {
    this.redact = target === "log" ? maskLogKeys : maskKeys;
  }

  private hold = "";
  private pem: { open: string; body: TrimmedLength; tail: string } | null = null;
  /** Last emitted character — virtual lead so the next chunk sees the same \b context as a contiguous buffer. */
  private prevChar: string | null = null;

  push(chunk: string): string {
    if (this.pem) return this.pushOpenPem(chunk);
    const lead = this.prevChar ?? "";
    const offset = lead.length;
    const buffered = this.hold + chunk;
    const cutWin = safeCut(lead + buffered, this.redact === maskLogKeys);
    const cut = Math.max(0, cutWin - offset);
    this.hold = buffered.slice(cut);
    let out = "";
    if (cut > 0) {
      const redacted = this.redact(lead + buffered.slice(0, cut));
      out = offset === 0 ? redacted : redacted.slice(offset);
      this.prevChar = buffered[cut - 1]!;
    }
    return out + this.startOpenPem();
  }

  flush(): string {
    if (this.pem) {
      const out = this.closeOpenPem(this.pem.tail, "");
      this.hold = "";
      this.prevChar = null;
      return out;
    }
    const lead = this.prevChar ?? "";
    const redacted = this.redact(lead + this.hold);
    const out = lead ? redacted.slice(lead.length) : redacted;
    this.hold = "";
    this.prevChar = null;
    return out;
  }

  /** Stop holding an unterminated block once its body outgrows the tail we
   * need to still match an END delimiter split across chunks. */
  private startOpenPem(): string {
    const open = PEM_OPEN.exec(this.hold);
    if (!open || open[2].length <= PEM_TAIL_HOLD) return "";
    const head = this.hold.slice(0, open.index);
    this.hold = "";
    this.pem = { open: open[1], body: new TrimmedLength(), tail: "" };
    this.countBody(open[2]);
    if (!head) return "";
    const lead = this.prevChar ?? "";
    const redacted = this.redact(lead + head);
    const out = lead ? redacted.slice(lead.length) : redacted;
    this.prevChar = head[head.length - 1]!;
    return out;
  }

  private pushOpenPem(chunk: string): string {
    const buffered = this.pem!.tail + chunk;
    const end = PEM_END.exec(buffered);
    if (!end) {
      this.countBody(buffered);
      return "";
    }
    // Whatever follows the closing delimiter is ordinary text again.
    const closed = this.closeOpenPem(buffered.slice(0, end.index), `\n${end[0]}`);
    this.prevChar = end[0][end[0].length - 1]!;
    return closed + this.push(buffered.slice(end.index + end[0].length));
  }

  private countBody(text: string) {
    const pem = this.pem!;
    const drop = Math.max(0, text.length - PEM_TAIL_HOLD);
    pem.body.add(text.slice(0, drop));
    pem.tail = text.slice(drop);
  }

  private closeOpenPem(body: string, close: string): string {
    const pem = this.pem!;
    pem.body.add(body);
    this.pem = null;
    return `${pem.open}\n${maskLength(pem.body.value)}${close}`;
  }
}

function maskKeys(text: string): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Only strings take the hint exit; anything else still fails in replace below.
  if (!text || text.length < 8 || (typeof text === "string" && !hasHint(text))) return text;
  let out = text.replace(APP_MAKER_LIST, "[private $1]");
  out = out.replace(PEM_BLOCK, (_m, open: string, body: string, close: string) => `${open}\n${pemMask(body)}\n${close}`);
  out = out.replace(PEM_OPEN, (_m, open: string, body: string) => {
    const trimmed = body.trim();
    return trimmed ? `${open}\n${pemMask(body)}` : open;
  });
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = out.replace(BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
  out = out.replace(KEY_VALUE, (m: string, key: string, sep: string, quote: string, value: string, at: number, all: string) =>
    isCodeValue(quote, value, all, at + m.length) ? m : `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(CONFIG_KEY_FIELD, (_m, lead: string, quote: string, value: string) => `${lead}${quote}${mask(value)}${quote}`);
  return out;
}

function maskLogKeys(text: string): string {
  if (winkHint.test(text)) for (const format of winkFormats) text = text.replace(format, mask);
  return maskKeys(text);
}

export function redactSecretsInText(text: string): string {
  return hideKorean(maskKeys(text));
}

export function redactLogText(text: string): string {
  return hideKorean(maskLogKeys(text));
}

/** Private room memory: the shared masks plus prose credentials and invite codes. */
export function redactRoomMemory(text: string): string {
  // wkr1: is a public URI prefix; its wki_ credential is masked separately.
  const prose = hideKorean(text).replace(PROSE_SECRET, (m: string, lead: string, quote: string, value: string, at: number, all: string) =>
    !PROSE_VALUE.test(value) || (!quote && COUNTED.test(all.slice(at + lead.length))) || (value === "wkr1" && all[at + m.length] === ":") || isCodeValue(quote, value, all, at + m.length) ? m : `${lead}${quote}${mask(value)}${quote}`);
  return maskLogKeys(prose).replace(ROOM_CODE, (value: string) => /[2-9]/.test(value) && /[A-Z]/.test(value) ? mask(value) : value);
}

/** Deep copy with credential VALUES replaced. Handles the two shapes that
 * actually carry them: a plain object of env vars ({KEY: "v"}) and the ACP
 * wire shape (env: [{name, value}]). Anything unrecognised is copied as-is. */
export function redactSecrets(input: unknown, depth = 0): unknown {
  return redactTree(input, depth, maskKeys);
}

export function redactLog(input: unknown): unknown {
  const piece = input !== null && typeof input === "object" && "type" in input && input.type === "content.delta";
  return redactTree(input, 0, piece ? maskLogKeys : redactLogText);
}

function redactTree(input: unknown, depth: number, redact: (text: string) => string): unknown {
  if (typeof input === "string") return redact(input);
  if (input === null || typeof input !== "object") return input;
  // Past the cap the subtree is not walked, so it must not be COPIED either —
  // returning it whole hands back every credential nested below the limit.
  if (depth > MAX_DEPTH) return TOO_DEEP;

  if (Array.isArray(input)) {
    return input.map((item) => {
      // ACP env entries: {name: "OMB_COMMS_TOKEN", value: "…"}
      if (
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { name?: unknown }).name === "string" &&
        typeof (item as { value?: unknown }).value === "string"
      ) {
        const entry = item as { name: string; value: string };
        // Every other field rides the ordinary object pass — spreading
        // `item` here copied a sibling credential out untouched.
        const scrubbed = redactTree(item, depth + 1, redact);
        if (scrubbed === null || typeof scrubbed !== "object") return scrubbed;
        // SAFETY: `item` is a non-array object, so the object branch above
        // returned the record it built — the depth marker is a string, and
        // the guard on the line above already returned it.
        const out = scrubbed as Record<string, unknown>;
        // `name` goes back raw: the shape is what makes a redacted log debuggable.
        out.name = entry.name;
        // A non-secret-shaped name (a custom env var, a feature flag) does
        // not clear the value of suspicion — the same content pass every
        // other string in this tree gets is what catches a credential
        // someone stashed under an ordinary-looking name.
        out.value = isSecretName(entry.name) ? mask(entry.value) : redact(entry.value);
        return out;
      }
      return redactTree(item, depth + 1, redact);
    });
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string" && isSecretName(key)) {
      out[key] = mask(value);
      continue;
    }
    // any other string may still CONTAIN a credential (a command line, a
    // header value, a bot's reply) — the content pass catches those
    out[key] = redactTree(value, depth + 1, redact);
  }
  return out;
}
