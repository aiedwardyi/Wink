// Notes that say something is there but not where, and side-file copies a replaced
// MEMORY.md line leaves behind. Flag only: nothing here writes, moves or blocks a note.

export type ClaimFlag = { line: number; claim: string; kind: "link" | "where" };
export type ReplacedLine = { before: string; after: string };
export type CopyRow = { ref: string; source: string; text: string };
export type StaleCopy = { ref: string; text: string; before: string };

const LISTED = 3;
const QUOTE_CHARS = 60;

const QUOTES = /"[^"\n]*"|“[^”\n]*”/g;
const STATE = [
  /\b(?:already\s+)?exists?\b|\bexisted\b/i,
  // "built" as a state, never inside a name like built.md
  /\b(?:is|was|are|were|been|got|already|now|fully)\s+built\b(?!\.\w)|\bbuilt(?=\s*(?:[,;)]|\.(?!\w)|$|\s+but\b))/i,
  /\b(?:is|are|was|were|went|goes|now|already)\s+(?:live|public)\b|\b(?:is|are|was|were|now|already)\s+up\b(?!\s+(?:to|for|with|against|next|and)\b)|\blive at\b/i,
  /\b(?:is|was|are|were|been|got|already|now)\s+(?:deployed|published|shipped|launched|merged|released)\b|\b(?:deployed|published|hosted) (?:to|at|on)\b/i,
];
// one cheap test per line before the clause regexes
const HINT = /exist|built|\blive|public|\bup\b|deployed|published|shipped|launched|merged|released|hosted/i;
const PUBLICISH = /\b(?:public|live|deployed|published|launched|hosted|on (?:the )?(?:site|web))\b/i;
const NEG = /\b(?:not|never|no|isn't|wasn't|aren't|don't|doesn't|nothing|without)\b[^.;:]{0,25}$/i;
// a rule or a question about a claim, not the claim: "before claiming X exists", "WHAT IS PUBLIC"
const RULE = /\b(?:if|whether|before|unless|until|check|verify|ask|claim(?:ing|s)?|say(?:ing)?|assume|once|what|which|where|who|how|when)\b[^.;:]{0,30}$/i;
const URL = /\bhttps?:\/\/\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:dev|com|io|app|net|org|ai|co|kr|me|sh)\b/i;
// a memory/ pointer says where the note is, not where the thing is
const WHERE = new RegExp([
  URL.source,
  String.raw`(?:[A-Za-z]:\\|~[\\/])\S+`,
  String.raw`\b(?!MEMORY\.md\b)(?!memory[\\/])(?=[\w.-]*[A-Za-z])[\w.-]+[\\/][\w.\\/-]+`,
  String.raw`(?<![\\/\w.-])(?!MEMORY\.md\b)[\w-]+\.(?:md|ts|tsx|js|mjs|cjs|json|ps1|py|ya?ml|html|csv|txt|toml|sh)\b`,
  String.raw`#\d{2,}|\bPRs? ?#?\d{2,}\b`,
  String.raw`\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b`,
  String.raw`\bv?\d+\.\d+\.\d+\b`,
  String.raw`\b(?:branch|config|setting|flag|env)\s+[\w./-]+`,
  "`(?!memory[\\\\/]|MEMORY\\.md`)[^`\\n]+`",
].join("|"), "i");
const UNCHECKED = /\bunchecked\b|\bnot (?:yet )?checked\b|\b(?:user|owner|he|she|they) says\b|\b(?:his|her|their|user's|owner's) word\b/i;
const FENCE = /^\s*(?:```|~~~)/;
const DATES = /\b(?:20\d{2}-)?\d{1,2}-\d{1,2}\b/g;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const POINTER = /\bmemory[\\/][\w./-]+\.md\b/gi;
const FILLER = new Set("that this with from have been were they them then than when what which where there their these those also only just into over about after before your will would should could each every some more most very much such like does done".split(" "));

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const content = (text: string) => new Set(words(text).filter((word) => (word.length > 3 || /\d/.test(word)) && !FILLER.has(word)));
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((word) => b.has(word)).length;
const norm = (text: string) => words(text).join(" ");

function quote(text: string): string {
  const plain = text.replace(BULLET, "").replace(/[[\]<>"]/g, " ").replace(/\s+/g, " ").trim();
  return plain.length <= QUOTE_CHARS ? plain : `${plain.slice(0, QUOTE_CHARS).replace(/\s+\S*$/, "")}...`;
}

function listed(items: string[]): string {
  const shown = items.slice(0, LISTED);
  const more = items.length - shown.length;
  const all = more ? [...shown, `${more} more`] : shown;
  return all.length === 1 ? all[0]! : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** Each clause that says something exists, is built, live or done, with the words before its verb. */
function claimsIn(line: string): Array<{ clause: string; before: string }> {
  const found: Array<{ clause: string; before: string }> = [];
  for (const clause of line.replace(QUOTES, '"..."').split(/;\s|\.\s/)) {
    const match = STATE.map((state) => state.exec(clause)).find(Boolean);
    if (!match) continue;
    const before = clause.slice(0, match.index);
    if (NEG.test(before) || RULE.test(before)) continue;
    found.push({ clause, before });
  }
  return found;
}

/** Lines of loaded memory that claim something is there with nothing saying where; firstLine numbers a later part of the file. */
export function claimFlags(text: string, firstLine = 1): ClaimFlag[] {
  const flags: ClaimFlag[] = [];
  let fence = false;
  text.split("\n").forEach((raw, at) => {
    const line = raw.replace(/\r$/, "");
    if (FENCE.test(line)) {
      fence = !fence;
      return;
    }
    if (fence || !HINT.test(line) || /^\s*#/.test(line) || UNCHECKED.test(line)) return;
    for (const { clause } of claimsIn(line)) {
      // a draft folder proves it exists, not that it is public
      const kind = PUBLICISH.test(clause) ? "link" : "where";
      if (kind === "link" ? URL.test(clause) : WHERE.test(clause)) continue;
      flags.push({ line: at + firstLine, claim: quote(clause), kind });
      return;
    }
  });
  return flags;
}

function facts(text: string): string[] {
  let fence = false;
  return text.split("\n").flatMap((raw) => {
    const line = raw.trim();
    if (FENCE.test(line)) fence = !fence;
    if (fence || FENCE.test(line) || !line || line.startsWith("#")) return [];
    return [line.replace(BULLET, "")];
  });
}

/** MEMORY.md lines rewritten to say something new: never a line removed, moved, reordered or only trimmed. */
export function replacedLines(prev: string, next: string): ReplacedLine[] {
  const before = facts(prev);
  const after = facts(next);
  const had = new Set(before);
  const kept = new Set(after);
  const added = after.filter((line) => !had.has(line));
  const removed = before.filter((line) => !kept.has(line));
  if (!added.length || !removed.length) return [];
  return removed.filter((line) => !next.includes(line)).flatMap((line) => {
    const old = content(line);
    let best: { line: string; score: number } | undefined;
    for (const candidate of added) {
      const now = content(candidate);
      const both = shared(old, now);
      const score = both / Math.min(old.size, now.size);
      if (both >= 2 && score >= 0.4 && score > (best?.score ?? 0)) best = { line: candidate, score };
    }
    if (!best) return [];
    const now = content(best.line);
    const pointers = content((best.line.match(POINTER) ?? []).join(" "));
    const gone = [...old].some((word) => !now.has(word));
    const said = [...now].some((word) => !old.has(word) && !pointers.has(word));
    return gone && said ? [{ before: line, after: best.line }] : [];
  });
}

const subjects = (line: string) => claimsIn(line).map(({ before }) => content(before.split(/\s+/).slice(-5).join(" ")));

// someone's quoted words and dates are not what a note claims
const said = (text: string) => content(text.replace(QUOTES, " ").replace(DATES, " "));

/** Rows that still say what a replaced line said: the claim it took back, or most of its old words with none of the new. */
export function staleCopies(rows: CopyRow[], replaced: ReplacedLine): StaleCopy[] {
  const old = said(replaced.before);
  const now = said(replaced.after);
  const gone = new Set([...old].filter((word) => !now.has(word)));
  const subject = new Set([...old].filter((word) => now.has(word)));
  const pointersIn = (line: string) => (line.match(POINTER) ?? []).map((pointer) => pointer.replace(/\\/g, "/").toLowerCase());
  // only a pointer the fix added can mark a move
  const pointers = pointersIn(replaced.after).filter((pointer) => !pointersIn(replaced.before).includes(pointer));
  const pointed = content(pointers.join(" "));
  const fresh = new Set([...now].filter((word) => !old.has(word) && !pointed.has(word)));
  // the line now points to the file its old words went to: a move, not a fix
  if (rows.some((row) => pointers.includes(row.source.toLowerCase()) && shared(content(row.text), gone) * 2 >= gone.size)) return [];
  const kept = subjects(replaced.after);
  const taken = subjects(replaced.before).filter((claim) => !kept.some((still) => shared(claim, still) >= Math.min(2, claim.size)));
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const has = said(row.text);
    const left = shared(has, gone);
    if (seen.has(row.ref) || !left || norm(row.text).includes(norm(replaced.after))) return [];
    const value = left * 2 >= gone.size && shared(has, subject) >= Math.min(2, subject.size) && !shared(has, fresh);
    if (!value && !taken.some((claim) => subjects(row.text).some((still) => shared(claim, still) >= Math.min(2, claim.size)))) return [];
    seen.add(row.ref);
    return [{ ref: row.ref, text: row.text, before: replaced.before }];
  });
}

export function claimNotice(flags: readonly ClaimFlag[]): string {
  if (!flags.length) return "";
  const items = flags.map((flag) => `MEMORY.md:${flag.line} "${flag.claim}" (${flag.kind === "link" ? "no link" : "no path, link or PR"})`);
  return `[Memory check: ${listed(items)} ${flags.length === 1 ? "says" : "say"} something is there but not where. Keep the line; add where it is and when you checked, or mark it "user says ...; unchecked".]`;
}

export function copiesNotice(copies: readonly StaleCopy[]): string {
  if (!copies.length) return "";
  const items = copies.map((copy) => `${copy.ref} ("${quote(copy.text)}")`);
  return `[Memory check: you replaced "${quote(copies[0]!.before)}" in MEMORY.md, but ${listed(items)} may still say the old line. Update it or mark it old, never delete it.]`;
}
