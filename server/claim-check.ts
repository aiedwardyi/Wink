// A finished reply's state claims, joined to the tool rows that could back them; log-only.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { appendRotatingLog } from "./rotating-log.ts";
import type { Message } from "./store.ts";

/** state: a named thing's live state; amount: memory or disk; errand: the user sent to do something to a named thing; others: "all works" in text other people read */
export type ClaimKind = "state" | "amount" | "errand" | "others";
export interface Claim { kind: ClaimKind; line: string; targets: string[]; backed: boolean }

const FENCE = /(^|\n)(```|~~~)([^\n]*)\n([\s\S]*?)(\n\2[^\n]*|$)/g;
const CODEY = /[{};=<>$]|^\s*(?:#!|import |const |let |def |class |function |cd |git |npm |pnpm |ssh |curl |powershell )/m;
const SPLIT = /(?<=[.!?。！？])\s+|\n+/;
const QUESTION = /[?？]\s*$/;
const HEDGE = /\b(?:i think|i believe|probably|likely|maybe|might|may|only if|seems?|appears?|not sure|my guess|assum\w+|according to|last (?:seen|checked|i heard|i saw)|as of|(?:haven['’]?t|have not|hasn['’]?t|didn['’]?t|did not|wasn['’]?t) (?:been )?(?:check|test|verif|measur|confirm)\w*|not (?:yet )?(?:checked|tested|verified|measured|confirmed)|unchecked|untested|unverified|(?:say|says|said|reported|reports|claims|told me)|whether|(?:logged|noted|recorded) that)\b|아마|추정|것 같|같아요|같습니다|확인 ?(?:안|못)|아직 확인|봤을 때|확인했을 때/i;
const PLAN = /\b(?:will|i['’]ll|we['’]ll|it['’]ll|going to|once|after|when|until|unless|if|should|would|could|can you|want me to|let me|let['’]s|next|soon|later|tonight|tomorrow)\b|할게|하겠|예정|드릴게|으면|시면|되면/i;
// a state word after "is", "still" or "now"; "open it in Chrome" asks, "ChatGPT is open" claims
const LIVE = /\b(?:is|are|was|were|isn['’]t|aren['’]t|wasn['’]t|still|stays?|now|already|left|it['’]s|they['’]re|that['’]s|been)\s+(?:\w+\s+){0,2}?(?:open|closed|running|stopped|down|up|online|offline|hung|stuck|frozen|idle|blocked|hidden|installed|logged (?:in|out)|signed (?:in|out)|live|working|broken|fixed|passing|failing|merged|released|published|shipped|deployed|on v?\d+\.\d)\b|\b(?:hides|crashed|is blocking|went live|squash-merged)\b|열려|닫혀|켜져|꺼져|실행 ?중|돌아가|떠 ?있|멈췄|죽었|못 만들|안 돼|잘 ?돼|고쳤|작동/i;
// a fact that stays true once it happened, so any earlier tool row can back it
const FIXED = /\b(?:merged|released|published|shipped|deployed|pushed|committed|tagged)\b|배포(?:됐|했)|머지(?:됐|했)/i;
// "Live Verify blank pictures: Fixed": a named feature's judged state, backed only by a look this reply
const JUDGED = /^(.{3,80}?)(?::\s*|\s+(?:is|are|was|now)\s+(?:now\s+)?)(?:fixed|works|working|broken|passing|failing)\b/i;
const APPS = /\b(ChatGPT|Chrome|Docker|Ollama|Steam|Discord|Slack|Zoom|OBS|Edge|Firefox|VS ?Code|Outlook|Teams|Spotify|Notepad|Excel|Word|PowerPoint|Photoshop|Telegram|KakaoTalk|카카오톡|크롬)\b/g;
// a host on its own or after "//", never a file path's "/name.com"
const SITE = /(?<![\w@.\\-])(?<!(?:^|[^/])\/)((?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|co|kr|me|sh|xyz|tv|site))\b/gi;
const PR = /(?:#|\bPR\s?#?)(\d{3,6})\b/g;
const VERSION = /\bv?(\d+\.\d+\.\d+)\b/g;
const PC = /\b([A-Z][a-z]+)(?:['’]s)? PC\b|\b(?:[Oo]n|[Aa]t|[Ff]rom) (Home|Work|Laptop)\b|^(Home|Work|Laptop)\b(?= (?:has|is|was|PC)\b)|\byour (PC|computer)\b|(집|회사) ?(?:PC|컴)/g;
const AMOUNT = /\b(?:low|short|tight|out) (?:on|of) (?:memory|ram|disk|space|storage|vram)\b|\b(?:memory|ram|vram|disk|storage) (?:is |was )?(?:free|full|low|tight|short)\b|\bhas (?:\w+ ){0,3}(?:memory|ram|disk space|space) (?:free|left)\b|\b\d+(?:\.\d+)? ?(?:GB|MB|TB)\b(?: of (?:memory|ram|disk))? (?:free|left|available|in use|used)\b|메모리 ?(?:여유|부족|남)|용량 ?(?:부족|남)|\d+(?:\.\d+)? ?(?:GB|기가) ?남/i;
// "Home had 7.7 GB free at 13:3x", "your 02:16 ssh check": a reading that says when or whose, or a rule's floor
const READING = /\b(?:had|was|were|showed|read|measured|checked|check|reading|started)\b(?:[^.!?]|\.\d){0,40}\b\d{1,2}:\d|\b\d{1,2}:\d(?:[^.!?]|\.\d){0,50}\b(?:had|was|were|showed|reading|check)\b|\ban? (?:PC|machine|computer)\b|^\S+(?: \S+)? at \d{1,2}:\d{2}(?::\d{2})?:|\b(?:your|his|their|my|the) (?:\S+ )?(?:check|reading|report|screenshot)\b|\b(?:at least|floor|need|needs|wait(?:s|ing)? for|line|threshold|before each)\b/i;
const MEASURES = /get-ciminstance|freephysicalmemory|win32_operatingsystem|get-counter|nvidia-smi|\bfree -[bkmgh]|\bdf -|get-psdrive|get-volume|systeminfo|vm_stat|memory_pressure|wmic os/i;
const ERRAND_EN = /^(?:(?:at|on) \w+[,:]\s*|when you['’]re at \w+[,:]\s*|(?:please|now|then|first|next|just)[,:]?\s+|(?:you(?:['’]ll)? (?:need|have) to|go ahead and|for you to)\s+)?(?:quit|close|restart|reboot|kill|open|tap|press|click|sign (?:in|out)|log (?:in|out)|update|install|uninstall|unplug|plug in|turn (?:on|off)|free up|reopen|refresh)\b(?!:|\s+(?:v?\d|check|is|was|notes)\b)/i;
const ERRAND_KO = /(?:열기|열어\s?(?:주세요|보세요)|누르기|눌러\s?(?:주세요|보세요)|종료(?:해\s?주세요|하기)|재시작(?:해\s?주세요|하기)|꺼\s?주세요|켜\s?주세요|닫아\s?주세요|들어가\s?보세요)[\s.!]*$/;
const ALL = /\b(?:all|everything|every\w*|fully|completely|100%|nothing (?:else )?(?:is )?(?:broken|left))\b[^.!?\n]{0,60}\b(?:works?|working|done|fixed|tested|good|fine|ready|set|green|live)\b|\ball (?:good|set|done|green)\b|(?<!둘 )(?:다|전부|모두|모든 ?\S*) ?(?:잘 ?돼|됩니다|됐|정상|완료|문제 ?없)/i;
const HANDS_ON = /\b(?:tell (?:your|his|her|them|the)|send (?:this|it) to|forward (?:this|it)|you can tell)\b|전달해|보내 ?(?:주세요|드리세요)/i;
const DONE = /\b(?:done|works|working|ready|fixed|live|good to go)\b|됐어요|됩니다|잘 ?돼/i;
// a look that checks nothing outside: a chip, a write, a spawn, a note to self, another bot's word
const NOT_LOOK = /^(?:auto-approved |Write\b|Edit\b|MultiEdit\b|NotebookEdit\b|memory\.|ToolSearch\b|TodoWrite\b|Reply from\b|@\S+ replied|error:)|update_task_state|no_reply_needed|wake_me|delegate_bot|terminal_spawn|terminal_send|propose_|ask_user/i;
const NOTES = /[\\/]memory[\\/]|MEMORY\.md|[\\/]\.orbit[\\/]workspaces[\\/]/i;
const ENCODED = /-(?:e|ec|enc|encodedcommand)\s+([A-Za-z0-9+/=]{16,})/gi;
const PRONOUN = /^(?:it|it['’]s|its|they|they['’]re|그게|그거|이게)(?![\p{L}])/iu;
// "Most are fixed": a word that names no feature
const VAGUE = new Set("most some both neither none nothing everything all same rest other others helper helpers it this that these those which".split(" "));
const QUOTED = /"[^"\n]*"|“[^”\n]*”/g;

const lineOf = (line: string) => line.replace(/^\s*(?:>\s*)?(?:#+\s+|[-*+]\s+|\d+[.)]\s+)?/, "").replace(/\*\*|__|`/g, "").replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 $2").replace(/\s+/g, " ").trim();
// each line with the row it came from, so "It hides there" leans only on its own row
interface Line { line: string; at: number }
const split = (text: string): Line[] => text.split("\n").flatMap((row, at) => {
  // a table row reads as "subject: status"
  if (/^\s*\|/.test(row)) return /^\s*\|[\s:|-]+\|\s*$/.test(row) ? [] : [{ line: lineOf(row.split("|").map((cell) => cell.trim()).filter(Boolean).join(": ")), at }];
  return row.replace(/\*\*|__/g, "").split(SPLIT).map((part) => ({ line: lineOf(part), at }));
}).filter(({ line }) => line.length > 3);

/** The reply's own lines, and the lines it hands on: a prose block or quote is copy for someone else. */
export function replyLines(text: string): { own: Line[]; handed: Line[] } {
  const handed: string[] = [];
  const body = text.replace(FENCE, (_match, lead: string, _fence, lang: string, inner: string) => {
    if (!lang.trim() && inner.trim() && !CODEY.test(inner)) handed.push(inner);
    return lead;
  });
  const own = body.split("\n").filter((line) => {
    if (!/^\s*>/.test(line)) return true;
    handed.push(line);
    return false;
  }).join("\n");
  return { own: split(own), handed: handed.flatMap((block, at) => split(block).map((line) => ({ ...line, at: -1 - at }))) };
}

function targetsOf(line: string): string[] {
  const found = new Set<string>();
  for (const [, app] of line.matchAll(APPS)) found.add(app.toLowerCase().replace(/\s/g, ""));
  for (const [, site] of line.matchAll(SITE)) found.add(site.toLowerCase().replace(/^www\./, ""));
  for (const [, pr] of line.matchAll(PR)) found.add("#" + pr);
  for (const [, version] of line.matchAll(VERSION)) found.add(version);
  for (const match of line.matchAll(PC)) found.add("pc:" + (match.slice(1).find(Boolean) ?? "").toLowerCase());
  found.delete("github.com");
  return [...found];
}

/** What one tool row looked at, lowercased, its encoded PowerShell read as text; "" when it is no look. */
export function lookOf(row: Message): string {
  const tool = row.kind === "activity" ? row.tool : undefined;
  if (!tool || tool.approval || NOT_LOOK.test(tool.name)) return "";
  const input = tool.detail?.input ?? "";
  if (NOTES.test(input) && !/\bssh\b/.test(input)) return "";
  const text = [tool.name, tool.summary ?? "", input, ...(tool.detail?.output ?? [])].join("\n");
  return text.replace(ENCODED, (match, code: string) => {
    try { return " " + Buffer.from(code, "base64").toString("utf16le") + " "; } catch { return match; }
  }).toLowerCase();
}

const hostsIn = (look: string) => new Set([...look.matchAll(SITE)].map(([, host]) => host.replace(/^www\./, "")));

function touched(target: string, look: string): boolean {
  if (!look) return false;
  if (target.startsWith("pc:")) {
    const name = target.slice(3);
    // the bot's own PC is the one its commands run on; another needs an ssh to it
    return new RegExp(`\\bssh\\b[^\\n|;&]*\\b${name}\\b`).test(look) || /^(?:your|pc|computer|집|home)$/.test(name) && /get-process|tasklist|get-ciminstance|nvidia-smi|\bps\b/.test(look);
  }
  if (target.startsWith("#")) return new RegExp(`(?:#|pull/|pr (?:view|checks|diff|merge) |issues/)${target.slice(1)}\\b`).test(look);
  if (/\.[a-z]+$/.test(target) && !/^\d/.test(target)) return hostsIn(look).has(target);
  return look.includes(target);
}

const STOP = new Set("the and your this that with from into about there their they them what which have has had been were was are for not but all its it's now still just also only then than when where while after before again your you our".split(" "));
const termsOf = (subject: string) => (subject.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{3,}/gu) ?? []).filter((word) => !STOP.has(word));

/** Each state claim in a finished reply, marked backed when this reply's tool rows touched its target; a fixed fact may lean on earlier rows. */
export function checkClaims(text: string, rows: readonly Message[], options: { room?: boolean; before?: () => readonly Message[] } = {}): Claim[] {
  const { own, handed } = replyLines(text);
  if (!own.length && !handed.length) return [];
  let looks: string[] | undefined;
  const now = () => (looks ??= rows.map(lookOf).filter(Boolean));
  const past = (target: string) => {
    const needle = target.replace(/^#|^pc:/, "");
    // a plain mention first, so a long chat costs one includes per row
    const mentions = (row: Message) => row.kind === "activity" && [row.tool?.summary, row.tool?.detail?.input, ...(row.tool?.detail?.output ?? [])].some((part) => part?.toLowerCase().includes(needle));
    return (options.before?.() ?? []).findLast((row) => mentions(row) && touched(target, lookOf(row))) !== undefined;
  };
  const seen = (target: string, fixed: boolean) => now().some((look) => touched(target, look)) || fixed && past(target);
  const claims: Claim[] = [];
  const handsOn = own.some(({ line }) => HANDS_ON.test(line));
  for (const [lines, forOthers] of [[own, Boolean(options.room)], [handed, true]] as const) {
    let last = { at: NaN, targets: [] as string[] };
    for (const { line: said, at } of lines) {
      const line = said.replace(QUOTED, " ").replace(/\s+/g, " ").trim();
      let targets = targetsOf(line);
      if (!targets.length && PRONOUN.test(line) && last.at === at) targets = last.targets;
      if (targets.length) last = { at, targets };
      if (!line || QUESTION.test(line) || HEDGE.test(line)) continue;
      if ((forOthers || handsOn && HANDS_ON.test(line)) && !PLAN.test(line) && (ALL.test(line) || HANDS_ON.test(line) && DONE.test(line))) {
        claims.push({ kind: "others", line, targets, backed: false });
        continue;
      }
      if (AMOUNT.test(line) && !READING.test(line)) {
        claims.push({ kind: "amount", line, targets, backed: now().some((look) => MEASURES.test(look)) });
        continue;
      }
      if (ERRAND_EN.test(line) || ERRAND_KO.test(line)) {
        // steps on a website are help in a 1:1; they claim the site's state only in text others act on
        const named = forOthers ? targets : targets.filter((target) => !/\.[a-z]+$/.test(target) || /^\d/.test(target));
        if (named.length) claims.push({ kind: "errand", line, targets: named, backed: named.every((target) => seen(target, false)) });
        continue;
      }
      if (PLAN.test(line)) continue;
      if (targets.length && LIVE.test(line)) {
        const fixed = FIXED.test(line) && !/\b(?:open|running|down|online|offline|stuck|works|working|broken|fixed|failing|passing)\b/i.test(line);
        claims.push({ kind: "state", line, targets, backed: targets.every((target) => seen(target, fixed)) });
        continue;
      }
      const judged = JUDGED.exec(line);
      const head = judged?.[1].trim().replace(/^(?:the|a|an|my|your|our|his|her)\s+/i, "").split(/\s+/)[0].toLowerCase() ?? "";
      const terms = judged && !VAGUE.has(head) && !/^(?:i|we)\b/i.test(judged[1]) ? termsOf(judged[1]) : [];
      if (terms.length) claims.push({ kind: "state", line, targets: terms, backed: now().some((look) => terms.some((term) => look.includes(term.length >= 6 ? term.slice(0, 5) : term))) });
    }
  }
  return claims;
}

export const CLAIM_LOG = join("diag", "claim-check.jsonl");
const CLAIM_LOG_MAX_BYTES = 8 * 1024 * 1024;

export interface FinishedReply { threadId: string; messageId?: string; botId?: string; room?: boolean; quick?: boolean; text: string; rows: readonly Message[]; before?: () => readonly Message[] }

/** Checks a finished reply and logs one line on this PC: kinds, targets, backing and the check's time, never the reply's words. */
export function logReplyClaims(dataDir: string, reply: FinishedReply): Claim[] {
  const start = performance.now();
  const { text, rows, before, ...entry } = reply;
  const found = checkClaims(text, rows, { room: reply.room, before });
  const ms = Math.round((performance.now() - start) * 1000) / 1000;
  const claims = found.map(({ kind, targets, backed }) => ({ kind, targets, backed }));
  try {
    mkdirSync(join(dataDir, "diag"), { recursive: true });
    appendRotatingLog(join(dataDir, CLAIM_LOG), JSON.stringify({ at: new Date().toISOString(), ...entry, ms, claims, unbacked: claims.filter((claim) => !claim.backed).length }) + "\n", CLAIM_LOG_MAX_BYTES);
  } catch (error) {
    console.error("claim check: log failed", error);
  }
  return found;
}
