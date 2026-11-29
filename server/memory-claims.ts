// Notes that say something is there but not where, and side-file copies a replaced
// MEMORY.md line leaves behind. Flag only: nothing here writes, moves or blocks a note.

export type ClaimFlag = { line: number; claim: string; kind: "link" | "where" };
export type ReplacedLine = { before: string; after: string };
export type CopyRow = { ref: string; source: string; text: string };
export type StaleCopy = { ref: string; text: string; before: string };

const LISTED = 3;
const QUOTE_CHARS = 60;

// a straight single quote is a quote only with no letter outside it, so "owner's" stays a word
const QUOTES = /"[^"\n]*"|“[^”\n]*”|‘[^‘\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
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
// a person or what is theirs is a profile fact, not a thing to link: "she is up", "her first novel was published"
const PERSONAL = /^(?:he|she|i|you|(?:the\s+)?(?:her|his|(?:owner|user)['’]s)\b.*)$/i;
const URL = /\bhttps?:\/\/\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:dev|com|io|app|net|org|ai|co|kr|me|sh)\b/i;
// a memory/ pointer says where the note is, not where the thing is
const WHERE = new RegExp([
  URL.source,
  String.raw`(?:[A-Za-z]:\\|~[\\/])\S+`,
  String.raw`(?<![\w.\\/-])(?!MEMORY\.md\b)(?![.\\/]*memory[\\/])(?=[\w.-]*[A-Za-z])[\w.-]+[\\/][\w.\\/-]+`,
  String.raw`(?<![\\/\w.-])(?!MEMORY\.md\b)[\w-]+\.(?:md|ts|tsx|js|mjs|cjs|json|ps1|py|ya?ml|html|csv|txt|toml|sh)\b`,
  String.raw`#\d{2,}|\bPRs? ?#?\d{2,}\b`,
  String.raw`\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b`,
  String.raw`\bv?\d+\.\d+\.\d+\b`,
  String.raw`\b(?:branch|config|setting|flag|env)\s+[\w./-]+`,
  "`(?!memory[\\\\/]|MEMORY\\.md`)[^`\\n]+`",
].join("|"), "i");
const UNCHECKED = /\bunchecked\b|\bnot (?:yet )?checked\b|\b(?:user|owner|he|she|they) says\b|\b(?:his|her|their|user's|owner's) word\b/i;
// "...; unchecked." marks the clause before it; "Unchecked: ..." marks the whole line
const MARKER = /^\W*(?:unchecked|not (?:yet )?checked)\W*$/i;
const LABEL = /^\W*(?:unchecked|not (?:yet )?checked)\s*[:\])]/i;
const CLAUSES = /;\s|\.\s|,\s+(?=(?:but|although|though|whereas|while|yet)\s)/i;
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

function listed(items: string[], cap = LISTED): string {
  const shown = items.slice(0, cap);
  const more = items.length - shown.length;
  const all = more ? [...shown, `${more} more`] : shown;
  return all.length === 1 ? all[0]! : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** Each clause that says something exists, is built, live or done, with the words before its verb; who said it counts only in its own clause. */
function claimsIn(line: string): Array<{ clause: string; before: string }> {
  const found: Array<{ clause: string; before: string }> = [];
  const clauses = line.replace(QUOTES, '"..."').split(CLAUSES);
  if (LABEL.test(clauses[0]!.replace(BULLET, ""))) return [];
  clauses.forEach((clause, at) => {
    if (UNCHECKED.test(clause) || MARKER.test(clauses[at + 1] ?? "")) return;
    const match = STATE.map((state) => state.exec(clause)).find(Boolean);
    if (!match) return;
    const before = clause.slice(0, match.index);
    if (NEG.test(before) || RULE.test(before) || PERSONAL.test(subjectOf(before))) return;
    found.push({ clause, before });
  });
  return found;
}

// the words right before the verb, after any lead-in: "An early riser, she " is "she"
const subjectOf = (before: string) => before.replace(BULLET, "").split(/,\s*/).at(-1)!.replace(/^(?:and|but|so|then)\s+/i, "").trim();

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
    if (fence || !HINT.test(line) || /^\s*#/.test(line)) return;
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

type Unit = { text: string; fact: boolean };
type Hunk = { removed: string[]; added: string[] };

// every non-blank line; headings and fenced lines anchor the diff but are never facts
function units(text: string): Unit[] {
  let fence = false;
  return text.split("\n").flatMap((raw): Unit[] => {
    const line = raw.trim();
    if (!line) return [];
    if (FENCE.test(line)) {
      fence = !fence;
      return [{ text: line, fact: false }];
    }
    return fence || line.startsWith("#") ? [{ text: line, fact: false }] : [{ text: line.replace(BULLET, ""), fact: true }];
  });
}

/** Removed and added facts of each changed stretch, between lines both versions keep in the same order. */
function hunks(prev: Unit[], next: Unit[]): Hunk[] {
  let start = 0;
  while (start < prev.length && start < next.length && prev[start]!.text === next[start]!.text) start++;
  let end = 0;
  while (end < prev.length - start && end < next.length - start && prev[prev.length - 1 - end]!.text === next[next.length - 1 - end]!.text) end++;
  const a = prev.slice(start, prev.length - end);
  const b = next.slice(start, next.length - end);
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i]!.text === b[j]!.text ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const out: Hunk[] = [];
  const empty = (): Hunk => ({ removed: [], added: [] });
  let hunk = empty();
  const close = () => {
    if (hunk.removed.length || hunk.added.length) out.push(hunk);
    hunk = empty();
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i]!.text === b[j]!.text) {
      close();
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      if (a[i]!.fact) hunk.removed.push(a[i]!.text);
      i++;
    } else {
      if (b[j]!.fact) hunk.added.push(b[j]!.text);
      j++;
    }
  }
  close();
  return out;
}

/** MEMORY.md lines rewritten in place to say something new: never a line removed, moved, reordered or only trimmed. */
export function replacedLines(prev: string, next: string): ReplacedLine[] {
  const before = units(prev);
  const after = units(next);
  const had = new Set(before.map((unit) => unit.text));
  return hunks(before, after).flatMap(({ removed, added: changed }) => {
    // an addition under another heading, or a line moved in from elsewhere, is not this line's rewrite
    const added = changed.filter((line) => !had.has(line));
    return added.length ? removed.filter((line) => !next.includes(line)).flatMap((line) => rewrite(line, added)) : [];
  });
}

function rewrite(line: string, added: string[]): ReplacedLine[] {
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

/** Each replaced line with its own copies, 3 copies listed in all, one per line first. */
export function copiesNotice(copies: readonly StaleCopy[]): string {
  if (!copies.length) return "";
  const groups = new Map<string, StaleCopy[]>();
  for (const copy of copies) groups.set(copy.before, [...(groups.get(copy.before) ?? []), copy]);
  const shown = new Set<StaleCopy>();
  for (let round = 0; shown.size < Math.min(LISTED, copies.length); round++) {
    for (const [, rows] of groups) if (rows[round] && shown.size < LISTED) shown.add(rows[round]!);
  }
  let unnamed = 0;
  const parts = [...groups].flatMap(([before, rows]) => {
    const items = rows.filter((copy) => shown.has(copy)).map((copy) => `${copy.ref} ("${quote(copy.text)}")`);
    if (!items.length) {
      unnamed += rows.length;
      return [];
    }
    const more = rows.length - items.length;
    return [`you replaced "${quote(before)}" in MEMORY.md, but ${listed(more ? [...items, `${more} more`] : items, Infinity)} may still say the old line`];
  });
  const rest = unnamed ? `; ${unnamed} more ${unnamed === 1 ? "copy" : "copies"} of other replaced lines may too` : "";
  return `[Memory check: ${parts.join("; ")}${rest}. Update it or mark it old, never delete it.]`;
}
