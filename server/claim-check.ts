// A finished reply's state claims, joined to the tool rows that could back them; log-only. A row backs a claim only with what it read back, never the words its own command typed.
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Message } from "./store.ts";

/** state: a named thing's live state; amount: memory or disk; errand: the user sent to do something to a named thing; others: "all works" in text other people read; absence: "found no X", "I don't know X" */
export type ClaimKind = "state" | "amount" | "errand" | "others" | "absence";
/** what a claim is about, the only part of its target the log keeps */
export type TargetClass = "app" | "site" | "pr" | "version" | "pc" | "memory" | "disk" | "feature" | "name" | "code";
/** unknown, never counted unbacked: "silent", every row that named the target read nothing back past the bot's own words; "cold", a fixed fact the reply did not read, its chat not in memory */
export interface Claim { kind: ClaimKind; line: string; targets: string[]; on: TargetClass[]; backed: boolean; unknown?: "silent" | "cold" }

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
// "#42" or "PR 7"; never "#4.2" or "#12:30"
const PR = /(?:#|\bPR\s?#?)(\d{1,6})\b(?![.:]\d)/g;
const VERSION = /\bv?(\d+\.\d+\.\d+)\b/g;
const PC = /\b([A-Z][a-z]+)(?:['’]s)? PC\b|\b(?:[Oo]n|[Aa]t|[Ff]rom) (Home|Work|Laptop)\b|^(Home|Work|Laptop)\b(?= (?:has|is|was|PC)\b)|\byour (PC|computer)\b|(집|회사) ?(?:PC|컴)/g;
const AMOUNT = /\b(?:low|short|tight|out) (?:on|of) (?:memory|ram|disk|space|storage|vram)\b|\b(?:memory|ram|vram|disk|storage) (?:is |was )?(?:free|full|low|tight|short)\b|\bhas (?:\w+ ){0,3}(?:memory|ram|disk space|space) (?:free|left)\b|\b\d+(?:\.\d+)? ?(?:GB|MB|TB)\b(?: of (?:memory|ram|disk))? (?:free|left|available|in use|used)\b|메모리 ?(?:여유|부족|남)|용량 ?(?:부족|남)|\d+(?:\.\d+)? ?(?:GB|기가) ?남/i;
// "Home had 7.7 GB free at 13:3x", "your 02:16 ssh check": a reading that says when or whose, or a rule's floor
const READING = /\b(?:had|was|were|showed|read|measured|checked|check|reading|started)\b(?:[^.!?]|\.\d){0,40}\b\d{1,2}:\d|\b\d{1,2}:\d(?:[^.!?]|\.\d){0,50}\b(?:had|was|were|showed|reading|check)\b|\ban? (?:PC|machine|computer)\b|^\S+(?: \S+)? at \d{1,2}:\d{2}(?::\d{2})?:|\b(?:your|his|their|my|the) (?:\S+ )?(?:check|reading|report|screenshot)\b|\b(?:at least|floor|need|needs|wait(?:s|ing)? for|line|threshold|before each)\b/i;
const MEMORY_READ = /freephysicalmemory|totalvisiblememorysize|win32_operatingsystem|\\memory\\|nvidia-smi|\bfree -[bkmgh]|systeminfo|vm_stat|memory_pressure|wmic os/;
const DISK_READ = /get-psdrive|win32_logicaldisk|logicaldisk|get-volume|\bdf -|fsutil volume/;
const DISK_WORD = /disk|space|storage|용량/i;
// output that says the look never happened: a refused ssh, a parse error, a non-zero exit
const FAILED = /^exit code [1-9]|\bconnection (?:refused|timed out|closed)\b|could not resolve hostname|no route to host|permission denied \(|command not found|is not recognized as|string is missing the terminator|cannot process the command/im;
// a claim that something runs, and a look that found it gone
const UP = /\b(?:open|running|up|online|live|hung|stuck|frozen|idle|hides|blocking|logged in|signed in|quit|close|kill|restart)\b|열려|켜져|실행 ?중|떠 ?있/i;
const GONE = /cannot find a process|no (?:matching )?process|not running|no instances? (?:available|running)/;
// a claim that something is gone, and a read that says so in its own words
const DOWN = /\b(?:closed|stopped|down|offline|exited|crashed|logged out|signed out|(?:not|isn['’]t|aren['’]t|wasn['’]t|no longer)\s+(?:open|running|up|online|live))\b|닫혀|꺼져|멈췄|죽었/i;
const DOWNS = new RegExp(DOWN.source, "gi");
const PR_STATE = /\b(merged|closed|open)\b/i;
// a run that checks behavior, the only look that can call a feature fixed or working
const RUNS = /\b(?:vitest|jest|playwright|pytest|mocha|node --test|(?:npm|pnpm|yarn|bun) (?:run )?test|go test|cargo test|curl)\b/;
// words too common to name a feature: "page" alone never backs "Live Verify ... page"
const GENERIC = new Set("page pages file files test tests code button buttons screen screens setting settings site sites chat chats reply replies message messages picture pictures image images card cards link links text view views list error errors issue issues step steps flow flows part parts thing things change changes update updates feature features version fixes".split(" "));
const ABSENT = /\b(?:does(?:n['’]t| not)|do(?:n['’]t| not)) exist\b|\bi\b[^.!?]{0,80}\b(?:found|find|see|saw) no\b|\bno (?:such|\S+ (?:named|called))\b|\bnot (?:in|anywhere in|found in) (?:the |our |your |its |this )?(?:code|codebase|repo|source)\b|\b(?:i|we) (?:could(?:n['’]t| not)|can(?:['’]t|not)) find\b|\bi do(?:n['’]t| not) know\b|못 ?찾/i;
const CODE = /\b(?:code|codebase|repo|repository|source|src|branch|checkout|grep)\b|코드/i;
const SEARCH = /\b(?:grep|rg|findstr|select-string|glob|find|get-childitem|ls|dir|search|wink-grep)\b|web_?search/;
const NOCASE = /\b(?:grep|rg)\b[^\n|;&]*?\s-[a-z]*i[a-z]*\b|--ignore-case|"-i":\s*true|\(\?i\)|select-string(?![^\n|;&]*-casesensitive)|findstr\b[^\n|;&]*\/i\b|-iname\b|wink-grep|web_?search/;
// code a user runs is the shipped branch, not whatever a checkout last pulled
const SHIPPED = /wink-grep|\bgit\b[^\n|;&]*\b(?:grep|show|ls-tree)\b[^\n|;&]*(?:\b(?:origin|checkpoint|upstream)\/|\bfetch_head\b|\breview-base\b)|\bgit (?:pull|(?:checkout|switch --detach|reset --hard) (?:origin|checkpoint)\/)|gh search code|gh api\b[^\n]*\/contents\//;
const NAME = /"([^"\n]{2,40})"|“([^”\n]{2,40})”|\b([A-Z][\w.-]*[a-z][\w.-]*|[a-z]+[A-Z]\w*|[a-z]\w*[._-][a-z][\w.-]*)\b/g;
const NAME_STOP = new Set("i i'm the this that there these those it its we you your my our no not nothing none so but and also yes if when found searched search looked checked wink orbit desktop windows mac pc home work laptop settings github e.g i.e".split(" "));
const ERRAND_EN = /^(?:(?:at|on) \w+[,:]\s*|when you['’]re at \w+[,:]\s*|(?:please|now|then|first|next|just)[,:]?\s+|(?:you(?:['’]ll)? (?:need|have) to|go ahead and|for you to)\s+)?(?:quit|close|restart|reboot|kill|open|tap|press|click|sign (?:in|out)|log (?:in|out)|update|install|uninstall|unplug|plug in|turn (?:on|off)|free up|reopen|refresh)\b(?!:|\s+(?:v?\d|check|is|was|notes)\b)/i;
const ERRAND_KO = /(?:열기|열어\s?(?:주세요|보세요)|누르기|눌러\s?(?:주세요|보세요)|종료(?:해\s?주세요|하기)|재시작(?:해\s?주세요|하기)|꺼\s?주세요|켜\s?주세요|닫아\s?주세요|들어가\s?보세요)[\s.!]*$/;
const ALL = /\b(?:all|everything|every\w*|fully|completely|100%|nothing (?:else )?(?:is )?(?:broken|left))\b[^.!?\n]{0,60}\b(?:works?|working|done|fixed|tested|good|fine|ready|set|green|live)\b|\ball (?:good|set|done|green)\b|(?<!둘 )(?:다|전부|모두|모든 ?\S*) ?(?:잘 ?돼|됩니다|됐|정상|완료|문제 ?없)/i;
const HANDS_ON = /\b(?:tell (?:your|his|her|them|the)|send (?:this|it) to|forward (?:this|it)|you can tell)\b|전달해|보내 ?(?:주세요|드리세요)/i;
const DONE = /\b(?:done|works|working|ready|fixed|live|good to go)\b|됐어요|됩니다|잘 ?돼/i;
// a look that checks nothing outside: a chip, a write, a spawn, a note to self, another bot's word
const NOT_LOOK = /^(?:auto-approved |Write\b|Edit\b|MultiEdit\b|NotebookEdit\b|memory\.|ToolSearch\b|TodoWrite\b|Reply from\b|@\S+ replied|error:)|update_task_state|no_reply_needed|wake_me|delegate_bot|terminal_spawn|terminal_send|propose_|ask_user/i;
const NOTES = /[\\/]memory[\\/]|MEMORY\.md|[\\/]\.orbit[\\/]workspaces[\\/]/i;
// a fixed fact leans on the chat's last rows from the last week, never a whole long chat
const HISTORY_ROWS = 2000;
const HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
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

const decoded = (text: string) => text.replace(ENCODED, (match, code: string) => {
  try { return " " + Buffer.from(code, "base64").toString("utf16le") + " "; } catch { return match; }
});

interface Look { text: string; got: string; typed: string; out: string }
/** The output less every 8 chars of it the command already typed, so a note the bot writes or prints reads nothing back; "merged" alone, as in "--state merged", stays. */
function readBack(typed: string, output: string): string {
  const own = new Uint8Array(output.length);
  for (let at = 0; at + 8 <= output.length; at++) if (typed.includes(output.slice(at, at + 8))) own.fill(1, at, at + 8);
  return output.replace(/[\s\S]/g, (char, at: number) => (own[at] ? " " : char)).trim();
}

/** One tool row, lowercased, its encoded PowerShell read as text: all it shows, and what it read back; undefined when it is no look. */
export function lookOf(row: Message): Look | undefined {
  const tool = row.kind === "activity" ? row.tool : undefined;
  if (!tool || tool.approval || NOT_LOOK.test(tool.name)) return;
  if (tool.ok === false || FAILED.test((tool.detail?.output ?? []).join("\n"))) return;
  const input = decoded(tool.detail?.input ?? "");
  if (NOTES.test(input) && !/\bssh\b/.test(input)) return;
  const [typed, output] = [[tool.name, tool.summary ?? "", input].join("\n"), decoded((tool.detail?.output ?? []).join("\n"))].map((part) => part.toLowerCase());
  return { text: typed + "\n" + output, got: readBack(typed, output), typed, out: output };
}

/** The one backing rule for every claim a look can back: some look read something back that shows the claim; true, or "silent" when every look read nothing back past its own words. */
const backing = (looks: Look[], shows: (look: Look) => boolean = () => true): boolean | "silent" =>
  looks.some((look) => look.got && shows(look)) || looks.length > 0 && looks.every((look) => !look.got) && "silent";

/** Whether a look's output says this in words its command did not type. */
const says = (pattern: RegExp, { typed, out }: Look) => { const hit = pattern.exec(out)?.[0]; return hit !== undefined && !typed.includes(hit); };

const hostsIn = (look: string) => new Set([...look.matchAll(SITE)].map(([, host]) => host.replace(/^www\./, "")));

/** Whether a look named this target; "merged" also needs it to read back merged. */
function touched(target: string, { text: look, got }: Look, state?: string): boolean {
  if (target.startsWith("pc:")) {
    const name = target.slice(3);
    // the bot's own PC is the one its commands run on; another needs an ssh to it
    return new RegExp(`\\bssh\\b[^\\n|;&]*\\b${name}\\b`).test(look) || /^(?:your|pc|computer|집|home)$/.test(name) && !/\bssh\b/.test(look) && (/get-process|tasklist|get-ciminstance|\bps\b/.test(look) || MEMORY_READ.test(look) || DISK_READ.test(look));
  }
  if (target.startsWith("#")) return new RegExp(`(?:#|pull/|pr (?:view|checks|diff|merge) |issues/)${target.slice(1)}\\b`).test(look) && (!state || new RegExp(`\\b${state}\\b`).test(got));
  if (/\.[a-z]+$/.test(target) && !/^\d/.test(target)) return hostsIn(look).has(target);
  return look.includes(target);
}

const classOf = (target: string): TargetClass => target.startsWith("#") ? "pr" : target.startsWith("pc:") ? "pc" : /^\d/.test(target) ? "version" : /\.[a-z]+$/.test(target) ? "site" : "app";
const classesOf = (targets: string[]) => [...new Set(targets.map(classOf))];
// a quoted name is the thing; bare capitalized words only when nothing is quoted, past the sentence's first word
const namesOf = (said: string) => {
  const found = [...said.matchAll(NAME)];
  const quoted = found.filter((match) => match[1] ?? match[2]);
  return (quoted.length ? quoted : found.filter((match) => match.index > 0)).map((match) => (match[1] ?? match[2] ?? match[3]).toLowerCase()).filter((name) => !NAME_STOP.has(name));
};

const STOP = new Set("the and your this that with from into about there their they them what which have has had been were was are for not but all its it's now still just also only then than when where while after before again your you our".split(" "));
const termsOf = (subject: string) => (subject.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{3,}/gu) ?? []).filter((word) => !STOP.has(word));

/** Each state claim in a finished reply, marked backed when one of this reply's successful tool rows read its target and property; a fixed fact may lean on the chat's recent rows, which `before` gives once, or undefined when the chat is not in memory. */
export function checkClaims(text: string, rows: readonly Message[], options: { room?: boolean; before?: () => readonly Message[] | undefined } = {}): Claim[] {
  const { own, handed } = replyLines(text);
  if (!own.length && !handed.length) return [];
  let looks: Look[] | undefined;
  const now = () => (looks ??= rows.flatMap((row) => lookOf(row) ?? []));
  let history: readonly Message[] | null | undefined;
  const earlier = () => {
    if (history !== undefined) return history;
    const all = options.before ? options.before() : [];
    if (!all) return (history = null);
    const tail = all.slice(-HISTORY_ROWS);
    const since = (tail.at(-1)?.at ?? 0) - HISTORY_MS;
    return (history = tail.filter((row) => row.kind === "activity" && row.at >= since));
  };
  const past = (target: string, state?: string) => {
    const needle = target.replace(/^#|^pc:/, "");
    // a plain mention first, so the look-back costs one includes per row
    const mentions = (row: Message) => [row.tool?.summary, row.tool?.detail?.input, ...(row.tool?.detail?.output ?? [])].some((part) => part?.toLowerCase().includes(needle));
    return earlier()?.findLast((row) => { const look = mentions(row) && lookOf(row); return look && look.got && touched(target, look, state); }) !== undefined;
  };
  const seen = (target: string, fixed: boolean, line: string): boolean | "silent" => {
    const pr = target.startsWith("#");
    const state = pr ? PR_STATE.exec(line)?.[1].toLowerCase() : undefined;
    const up = !pr && UP.test(line);
    // what the line says the thing is, gone or running; a line that says both, or a version, says neither
    const [gone, runs] = pr || /^\d/.test(target) ? [false, false] : [DOWN.test(line), UP.test(line.replace(DOWNS, " "))];
    // the read must show that: "closed" needs a read that found it gone, "running" one that did not
    const here = backing(now().filter((look) => touched(target, look)), (look) => touched(target, look, state) && (gone && !runs ? says(GONE, look) || says(DOWN, look) : !(up && GONE.test(look.text)) && !(runs && !gone && says(DOWN, look))));
    return here === true || fixed && past(target, state) || here;
  };
  const judge = (marks: (boolean | "silent")[], cold = () => false): Pick<Claim, "backed" | "unknown"> => marks.every((mark) => mark === true) ? { backed: true } : { backed: false, ...(cold() ? { unknown: "cold" as const } : marks.every(Boolean) ? { unknown: "silent" as const } : {}) };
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
        claims.push({ kind: "others", line, targets, on: classesOf(targets), backed: false });
        continue;
      }
      if (AMOUNT.test(line) && !READING.test(line)) {
        const disk = DISK_WORD.test(line);
        const pcs = targets.filter((target) => target.startsWith("pc:"));
        const read = disk ? DISK_READ : MEMORY_READ;
        claims.push({ kind: "amount", line, targets, on: [disk ? "disk" : "memory", ...classesOf(pcs)], ...judge([backing(now().filter((look) => read.test(look.text) && pcs.every((pc) => touched(pc, look))))]) });
        continue;
      }
      if (ERRAND_EN.test(line) || ERRAND_KO.test(line)) {
        // steps on a website are help in a 1:1; they claim the site's state only in text others act on
        const named = forOthers ? targets : targets.filter((target) => !/\.[a-z]+$/.test(target) || /^\d/.test(target));
        if (named.length) claims.push({ kind: "errand", line, targets: named, on: classesOf(named), ...judge(named.map((target) => seen(target, false, line))) });
        continue;
      }
      if (PLAN.test(line)) continue;
      if (targets.length && LIVE.test(line)) {
        const fixed = FIXED.test(line) && !/\b(?:open|running|down|online|offline|stuck|works|working|broken|fixed|failing|passing)\b/i.test(line);
        claims.push({ kind: "state", line, targets, on: classesOf(targets), ...judge(targets.map((target) => seen(target, fixed, line)), () => fixed && earlier() === null) });
        continue;
      }
      const names = ABSENT.test(line) ? namesOf(said) : [];
      if (names.length) {
        // an absence needs a case-blind search for the name, and for code a search of what shipped
        const code = CODE.test(line);
        claims.push({ kind: "absence", line, targets: names, on: [code ? "code" : "name"], backed: now().some(({ text }) => SEARCH.test(text) && NOCASE.test(text) && names.some((name) => text.includes(name)) && (!code || SHIPPED.test(text))) });
        continue;
      }
      const judged = JUDGED.exec(line);
      const head = judged?.[1].trim().replace(/^(?:the|a|an|my|your|our|his|her)\s+/i, "").split(/\s+/)[0].toLowerCase() ?? "";
      const terms = judged && !VAGUE.has(head) && !/^(?:i|we)\b/i.test(judged[1]) ? termsOf(judged[1]).filter((term) => !GENERIC.has(term)) : [];
      // the feature's own name, its first two words together, read by a run
      const name = terms.length ? new RegExp(terms.slice(0, 2).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s_-]?")) : undefined;
      if (name) claims.push({ kind: "state", line, targets: terms, on: ["feature"], ...judge([backing(now().filter(({ text }) => name.test(text) && RUNS.test(text)))]) });
    }
  }
  return claims;
}

export const CLAIM_LOG = join("diag", "claim-check.jsonl");
const CLAIM_LOG_MAX_BYTES = 8 * 1024 * 1024;
const CLAIM_QUEUE_MAX = 64;

export interface FinishedReply { threadId: string; messageId?: string; botId?: string; room?: boolean; quick?: boolean; text: string; rows: readonly Message[]; before?: () => readonly Message[] | undefined }

let queue: Promise<void> = Promise.resolve();
let queued = 0;
let dropping = false;

/** Queues a finished reply's check and one log line on this PC: ids, kinds, target classes, backing and the check's time, never the reply's words. */
export function logReplyClaims(dataDir: string, reply: FinishedReply): void {
  if (queued >= CLAIM_QUEUE_MAX) {
    // one line a burst: when the queue first fills, then not again until it has drained
    if (!dropping) console.warn(`claim check: ${CLAIM_QUEUE_MAX} replies waiting, skipping new ones until they are done`);
    dropping = true;
    return;
  }
  queued++;
  queue = queue
    .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
    .then(() => writeReplyClaims(dataDir, reply))
    .catch((error: unknown) => console.error("claim check failed:", error instanceof Error ? error.message : error))
    .finally(() => { if (--queued === 0) dropping = false; });
}

/** Settles once every queued reply is checked and logged. */
export const claimLogIdle = (): Promise<void> => queue;

async function writeReplyClaims(dataDir: string, { threadId, messageId, botId, room, quick, text, rows, before }: FinishedReply): Promise<void> {
  const start = performance.now();
  const claims = checkClaims(text, rows, { room, before }).map(({ kind, on, backed, unknown }) => ({ kind, on, backed, unknown }));
  const ms = Math.round((performance.now() - start) * 1000) / 1000;
  const file = join(dataDir, CLAIM_LOG);
  await mkdir(dirname(file), { recursive: true });
  if (await stat(file).then((info) => info.size >= CLAIM_LOG_MAX_BYTES, () => false)) await rename(file, `${file}.1`);
  await appendFile(file, JSON.stringify({ at: new Date().toISOString(), threadId, messageId, botId, room, quick, ms, claims, unbacked: claims.filter((claim) => !claim.backed && !claim.unknown).length, unknown: claims.filter((claim) => claim.unknown).length }) + "\n", { mode: 0o600 });
}
