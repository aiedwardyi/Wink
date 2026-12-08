// The night's writers. "file" is the shipped filing step (server/memory-file.ts: filingPrompt -> planFiling -> routePrompt/misrouted
// -> movePlan/applyMove) with the knobs the reviews argue about; "edit" is DREAM-JOINT's one-line changes (file clause, merge, trim,
// fix, plus whole notes) where the model writes only the new line and code derives, checks and archives what left.
import { BACKUP_TOPIC, maskText, secretGate, type SecretMode } from "./secrets.ts";
import { pointedTopics } from "../dream-check.ts";
import { applyMove, FILE_NIGHT_BYTES, FILE_TO_BYTES, FILE_TO_LINES, fileableNotes, filingBytes, filingDue, filingPrompt, misrouted, movePlan, openFiles, parseFiling, planFiling, routePrompt, TOPICS_MAX, type FileNote, type Filing, type FilingOptions, type SideFile } from "../../server/memory-file.ts";
import { sha8 } from "../../server/memory-clean.ts";
import { isMemoryTopicName, loadedMemory, MEMORY_LINE_MAX_BYTES, MEMORY_MAX_BYTES, MEMORY_MAX_LINES, PARKED_COPY } from "../../server/workspace.ts";
import { DREAMED_FILE, DREAMED_HEAD } from "../../server/dream-archive.ts";
import { addUsage, ask, jsonOf, type ModelName, type Usage, zero } from "./cli.ts";
import { atoms, eolOf, isPointer, isRule, keepLineEndings, keepsAtoms, lineEnding, parseLines, SAYS_WHEN, size, splitLines, staysLoaded, subsequence, type Files } from "./notes.ts";

export type Kind = "file_note" | "file_clause" | "slim_pointer" | "merge" | "trim" | "fix" | "rewrite";
/** Changes that move words out of MEMORY.md into a side file: recall must still find them there. */
export const filedKind = (kind: Kind) => kind === "file_note" || kind === "file_clause" || kind === "slim_pointer";
export type Goal = { kind: "ship" } | { kind: "share"; of: number } | { kind: "cut"; pct: number } | { kind: "to"; bytes: number };
export type Gate = "quiz" | "owner" | "situation" | "recall" | "rules" | "meaning";
export type Variant = {
  name: string;
  why: string;
  engine: "file" | "edit" | "rewrite";
  writer: ModelName;
  effort?: "low";
  kinds?: readonly Kind[];
  goal: Goal;
  minBytes?: number;
  /** 10 trigger, 7 target (NOTE-4): a night is due only when MEMORY.md is over this share of the cap, in bytes or lines; the goal is where it cuts to */
  trigger?: number;
  router?: boolean;
  topics?: number;
  nightBytes?: number | null;
  secrets?: SecretMode;
  ruleBrake?: boolean;
  safeTopics?: boolean;
  /** file notes that sit under no ## heading too (shipped filing treats a headless note as a standing order) */
  flat?: boolean;
  gate: readonly Gate[];
  strict: "all" | "edit";
  trap?: "holdout" | "coldstart" | "batched";
  maxChanges?: number;
  /** more writer passes in one night while MEMORY.md is still over its goal; what a gate held stays locked */
  refill?: number;
  /** the quiz asks each question this many times on the copy and wants every run right (a note found 2 times in 3 is one an owner misses) */
  quizRuns?: number;
  /** how many differently worded quiz questions each change gets */
  quizAngles?: number;
  /** the writer keeps adding changes until they add up to the goal, and sees each line's bytes */
  push?: boolean;
  /** the writer slims every pointer line that is not a rule first (each one marked in the prompt), then makes the other changes */
  slimAll?: boolean;
  /** slimAll only for a bot whose MEMORY.md is at least this share standing rules (little else is left to move there) */
  slimAllAt?: number;
  /** the writer files a note only into a side file whose pointer line would send the bot there for it (the shipped filing's rule) */
  findable?: boolean;
  /** a second night: start from this round's copy of the bot (its night's result) instead of the snapshot; answers are still scored against the snapshot */
  after?: { round: string; variant: string };
  /** quiz questions may not hold a number, date, version or file name their answer gives: the owner asks without them */
  quizBlind?: boolean;
  /** a change none of whose quiz questions could be checked (dropped, or failed on the unchanged notes too) is held: no proof, no move */
  quizProof?: boolean;
  /** a later pass leaves alone the lines written tonight and the pointer lines to side files that took notes tonight */
  nightLock?: boolean;
  /** end of night: the gate half asked strictly and every quiz answer the night proved asked again; a failure takes back passes from the last */
  endCheck?: boolean;
  /** a new side file must be named for its subject: a name for age or kind ("old-notes", "misc", "past-decisions") is refused */
  specificTopics?: boolean;
  /** the reader the night's own gates ask with (default the lab's Haiku); Sonnet is closer to the bots' own model */
  gateReader?: ModelName;
};

export type Change = { id: string; kind: Kind; lines: number[]; text: string; topic?: string; next?: string; pointer?: string | null; by?: number };
export type Proposal = { changes: Change[]; apply: (keep: ReadonlySet<string>) => Files; reasons: Record<string, number>; usage: Usage; due: boolean; detail?: Record<string, unknown> };

const loaded = (raw: string) => loadedMemory(raw).text;

/** The size MEMORY.md should come down to tonight. */
export function goalBytes(raw: string, v: Variant): number {
  if (v.goal.kind === "ship") return FILE_TO_BYTES;
  if (v.goal.kind === "share") return Math.round(MEMORY_MAX_BYTES * v.goal.of);
  if (v.goal.kind === "to") return v.goal.bytes;
  return Math.round(size(raw) * (1 - v.goal.pct));
}
export function due(raw: string, v: Variant): boolean {
  if (v.minBytes && size(raw) < v.minBytes) return false;
  if (v.trigger && size(raw) <= MEMORY_MAX_BYTES * v.trigger && raw.split("\n").length <= MEMORY_MAX_LINES * v.trigger) return false;
  if (v.goal.kind === "ship") return filingDue(raw, false);
  return size(raw) > goalBytes(raw, v);
}

/** Side files a loaded line of MEMORY.md says when to read, with that line: what filing may add to. */
export function reachedFiles(files: Files): SideFile[] {
  const raw = files["MEMORY.md"] ?? "";
  const lines = loaded(raw).split("\n");
  const names = Object.keys(files).filter((path) => path.startsWith("memory/") && isMemoryTopicName(path.slice("memory/".length))).map((path) => path.slice("memory/".length));
  return pointedTopics(loaded(raw), names)
    .filter((name) => !PARKED_COPY.test(name))
    .map((name) => ({ name, line: lines.find((line) => line.replaceAll("\\", "/").includes(`memory/${name}`)) ?? "" }));
}
const existingNames = (files: Files) => [...new Set(Object.keys(files).filter((path) => path.startsWith("memory/")).map((path) => path.slice("memory/".length).split("/")[0]!))];

// ---- filing: the shipped step, knobs around it -----------------------------------------------------------
// planFiling with the secret test passed in; with cleanerSkip it is the shipped function line for line (lab.test.mjs checks that)
const TOPIC = /^[a-z0-9][a-z0-9-]{0,59}\.md$/;
const WHEN = /^(?:when|whenever|before|after|if|while|during)\b/i;
const PROMPT_NOTES_MAX = 32_000;
export function planFilingWith(skipNote: (text: string) => boolean, raw: string, reply: string, existing: readonly string[], { files = [], skip = new Set(), nightBytes = FILE_NIGHT_BYTES, topics = TOPICS_MAX, repoint = [] }: FilingOptions = {}, notesOf: (raw: string) => FileNote[] = fileableNotes): Filing | null {
  const lines = raw.split("\n");
  const notes = new Map<string, FileNote>(notesOf(raw).filter((note) => !skip.has(`L${note.at + 1}`) && !skipNote(note.text)).map((note) => [`L${note.at + 1}`, note]));
  const pointless = new Set(repoint.map((name) => name.toLowerCase()));
  const taken = new Set(existing.map((name) => name.toLowerCase()).filter((name) => !pointless.has(name)));
  const open = new Map(openFiles(files).map(({ name }) => [name.toLowerCase(), name]));
  let [bytes, count, moved] = [size(raw), lines.length, 0];
  const picks: Array<{ topic: string; pointer: string | null; notes: FileNote[] }> = [];
  const capped = nightBytes === FILE_NIGHT_BYTES;
  for (const { topic, about, when, notes: refs } of parseFiling(reply, topics).files ?? []) {
    if (picks.length >= topics) break;
    const joins = open.get(topic.trim().replace(/^memory[\\/]/i, "").toLowerCase());
    const name = joins ?? topic.trim().toLowerCase();
    const [what, said] = [(about ?? "").trim().replace(/[\s:.]+$/, ""), (when ?? "").trim().replace(/[\s.]+$/, "")];
    const pointer = joins ? null : `- ${what}: read memory/${name} ${said}.`;
    if (picks.some((pick) => pick.topic === name)) continue;
    if (pointer !== null && (!TOPIC.test(name) || taken.has(name) || !what || !WHEN.test(said) || /[\r\n]/.test(pointer) || size(pointer) > MEMORY_LINE_MAX_BYTES)) continue;
    const [extra, lines1] = pointer === null ? [0, 0] : [size(pointer) + 1, 1];
    const picked: FileNote[] = [];
    for (const ref of refs) {
      const note = notes.get(ref);
      if (capped && bytes + extra <= FILE_TO_BYTES && count + lines1 <= FILE_TO_LINES) break;
      if (!note || moved + note.bytes > nightBytes) continue;
      picked.push(note);
      notes.delete(ref);
      [bytes, count, moved] = [bytes - note.bytes, count - (note.end - note.at), moved + note.bytes];
    }
    if (!picked.length) continue;
    [bytes, count] = [bytes + extra, count + lines1];
    taken.add(name);
    picks.push({ topic: name, pointer, notes: picked.sort((a, b) => a.at - b.at) });
  }
  if (!picks.length) return null;
  const pointers = new Map(picks.flatMap(({ pointer, notes: picked }) => (pointer === null ? [] : [[picked[0]!.at, lines[picked[0]!.at]!.endsWith("\r") ? `${pointer}\r` : pointer] as const])));
  const gone = new Set(picks.flatMap(({ notes: picked }) => picked.flatMap(({ at, end }) => Array.from({ length: end - at }, (_, index) => at + index))));
  const filed = picks.map(({ topic, pointer, notes: picked }) => ({ topic, pointer, lines: picked.flatMap(({ at, end }) => lines.slice(at, end)), notes: picked.map(({ at, text }) => ({ ref: `L${at + 1}`, text })) }));
  return {
    memory: lines.flatMap((line, index) => (pointers.has(index) ? [pointers.get(index)!] : gone.has(index) ? [] : [line])).join("\n"),
    topics: Object.fromEntries(filed.map(({ topic, lines: text }) => [topic, `${text.join("\n")}\n`])),
    filed,
    bytes: moved,
  };
}
const HEADING = /^(#{1,6})\s/;
const FENCE = /^\s*(?:```|~~~)/;
const FENCE_MARK = /^\s*(`{3,}|~{3,})(.*?)\r?$/;
const KEPT_SECTION = /\b(?:pin(?:ned|s)?|rules?|decisions?|goals?|lessons?|corrections?)\b/i;
const PROMPT_TAGS = /<\/?notes\b[^>]*>/gi;
/** server/memory-file.ts fileableNotes; with flat a note under no ## heading may file too. flat=false is the shipped function (lab.test.mjs). */
export function labFileable(raw: string, flat = false): FileNote[] {
  const lines = raw.split("\n");
  const notes: FileNote[] = [];
  const headings: string[] = [];
  let fence = "";
  for (let at = 0; at < lines.length; at += 1) {
    const text = lines[at]!;
    const mark = FENCE_MARK.exec(text);
    if (mark && !fence) fence = mark[1]!;
    else if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = "";
    const heading = HEADING.exec(text);
    if (fence || mark || heading) {
      if (heading && !fence) {
        headings.length = heading[1]!.length - 1;
        headings.push(text.trimEnd());
      }
      continue;
    }
    if (!/^\S/.test(text)) continue;
    let end = at + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]!)) end += 1;
    const note = lines.slice(at, end).join("\n");
    const next = lines.slice(end).find((line) => line.trim());
    const under = headings.slice(1).filter(Boolean);
    const kept = (!flat && !under.length) || under.some((each) => KEPT_SECTION.test(each)) || /:\s*$/.test(text) || /\bmemory[\\/]/i.test(note) || note.split("\n").some((line) => FENCE.test(line));
    if (!kept && (next === undefined || !/^\s/.test(next))) notes.push({ at, end, text: note, bytes: size(note) + 1, section: flat && !under.length ? "" : under.at(-1)! });
    at = end - 1;
  }
  return notes;
}

/** server/memory-file.ts filingPrompt with the secret test and the text shown passed in; (cleanerSkip, as is) is the shipped prompt (lab.test.mjs). */
export function filingPromptWith(skipNote: (text: string) => boolean, show: (text: string) => string, notes: readonly FileNote[], bytes: number, files: readonly SideFile[] = [], topics = TOPICS_MAX): string {
  let used = 0;
  const open = openFiles(files);
  const shown = notes.filter((note) => !skipNote(note.text) && (used += note.bytes + 24) <= PROMPT_NOTES_MAX);
  return [
    "You file a bot's notes into side files so the memory it loads every session gets shorter. The bot opens a side file only when its pointer line says when.",
    "Pick notes that are reference detail needed only in some situations: a project, a tool, a person, a place, a past event, the steps for one kind of task. Prefer older notes.",
    "Never pick a note that should shape every reply: how to talk to the user, tone, length, format, honesty, safety, or who the user is.",
    `Pick close to ${bytes} bytes of notes in total (each note shows its size), in at most ${topics} topic${topics === 1 ? "" : "s"}, each one kind of situation.`,
    "A note goes into a side file only when it is about that file's subject, so that a reader of the pointer line alone would look there for it. Leave out a note no file fits.",
    ...(open.length ? ["Prefer a side file the bot already has (listed below with its pointer line); give its name as topic and leave about and when empty."] : []),
    'For a new topic give: topic, a new file name of lowercase ASCII letters, digits and dashes ending in .md; about, a few words that cover every note in it; when, starting with "when" or "before", the situations in which the bot must open the file, so a reader of that line alone knows to open it. Always give notes, the refs.',
    'Reply with JSON only: {"files": [{"topic": "video-production.md", "about": "Video and clip production", "when": "before making, cutting or judging any video or clip", "notes": ["L12", "L40"]}]}, or {"files": []} when nothing qualifies.',
    "",
    ...(open.length ? ["SIDE FILES THE BOT HAS:", ...open.map(({ name, line }) => `memory/${name}: ${line.trim()}`), ""] : []),
    "NOTES:",
    "<notes>",
    ...shown.map((note) => `L${note.at + 1} (${note.bytes} B, ${note.section.replace(/^#+\s*/, "")}): ${show(note.text).replace(PROMPT_TAGS, " ")}`),
    "</notes>",
  ].join("\n");
}

export async function fileProposal(files: Files, v: Variant, tag: string): Promise<Proposal> {
  const raw = files["MEMORY.md"] ?? "";
  const reasons: Record<string, number> = {};
  const usage = zero();
  const none = (why: string): Proposal => ({ changes: [], apply: () => files, reasons: { [why]: 1 }, usage, due: false });
  if (!due(raw, v)) return none("not due");
  const gate = secretGate(v.secrets ?? "ship");
  const topics = v.topics ?? TOPICS_MAX;
  const side = reachedFiles(files);
  const existing = existingNames(files);
  const repoint = existing.filter((name) => name.endsWith(".md") && !PARKED_COPY.test(name) && !side.some((file) => file.name === name));
  const notesOf = (text: string) => labFileable(text, Boolean(v.flat));
  const shipped = (v.secrets ?? "ship") === "ship" && !v.flat;
  const all = notesOf(raw);
  const ruleRefs = new Set(v.ruleBrake ? all.filter((note) => isRule(note.text, ["", note.section])).map((note) => `L${note.at + 1}`) : []);
  const pool = all.filter((note) => !ruleRefs.has(`L${note.at + 1}`));
  const goal = goalBytes(raw, v);
  const nightCap = v.nightBytes === undefined ? (v.goal.kind === "ship" ? FILE_NIGHT_BYTES : Math.max(500, size(raw) - goal + 2 * MEMORY_LINE_MAX_BYTES)) : v.nightBytes ?? Infinity;
  const askBytes = v.goal.kind === "ship" ? filingBytes(raw) : Math.round(1.5 * Math.min(nightCap, size(raw) - goal + 2 * MEMORY_LINE_MAX_BYTES));
  const prompt = shipped ? filingPrompt(pool, askBytes, side, topics) : filingPromptWith(gate.hold, gate.show, pool, askBytes, side, topics);
  const reply = await ask({ model: v.writer, effort: v.effort, system: "You file a bot's notes. Reply with JSON only.", prompt, kind: "dream-write", tag });
  addUsage(usage, reply.usage);
  if (reply.error) return { ...none("writer error"), usage };
  // recall never reads a -history file or an undo copy: a topic named like one would hide what it holds (DREAM-REVIEW-OPUS 2c)
  let filingReply = reply.text;
  const parsed = parseFiling(reply.text, topics);
  const named = (parsed.files ?? []).map((file) => file.topic.trim().replace(/^memory[\\/]/i, "").toLowerCase());
  if (v.safeTopics && named.some((name) => BACKUP_TOPIC.test(name))) {
    filingReply = JSON.stringify({ files: (parsed.files ?? []).filter((file) => !BACKUP_TOPIC.test(file.topic.trim().replace(/^memory[\\/]/i, ""))) });
    reasons["topic recall cannot see"] = named.filter((name) => BACKUP_TOPIC.test(name)).length;
  }
  const plan = (options: FilingOptions) => (shipped ? planFiling(raw, filingReply, existing, options) : planFilingWith(gate.hold, raw, filingReply, existing, options, notesOf));
  const picked = new Set((parseFiling(filingReply, topics).files ?? []).flatMap((file) => file.notes));
  const candidates = plan({ files: side, nightBytes: Infinity, topics, repoint, skip: ruleRefs });
  let skip = new Set<string>(ruleRefs);
  if (candidates && v.router !== false) {
    const shownFiled = candidates.filed.map((filed) => ({ ...filed, notes: filed.notes.map((note) => ({ ...note, text: gate.show(note.text) })) }));
    const routed = await ask({ model: v.writer, effort: v.effort, system: "You are a bot reading its notes. Reply with JSON only.", prompt: routePrompt(loaded(candidates.memory), shownFiled), kind: "dream-route", tag });
    addUsage(usage, routed.usage);
    skip = new Set([...skip, ...misrouted(routed.text, candidates.filed)]);
  }
  const final = plan({ files: side, skip, topics, repoint, nightBytes: nightCap });
  // why each fileable note did or did not move (DREAM-REVIEW-FABLE idea 1: a zero night explains itself)
  const inCandidates = new Set(candidates?.filed.flatMap((filed) => filed.notes.map((note) => note.ref)) ?? []);
  const inFinal = new Set(final?.filed.flatMap((filed) => filed.notes.map((note) => note.ref)) ?? []);
  for (const note of all) {
    const ref = `L${note.at + 1}`;
    const why = ruleRefs.has(ref) ? "rule brake" : gate.hold(note.text) ? "secret filter" : !picked.has(ref) ? "not picked" : !inCandidates.has(ref) ? "topic or pointer refused" : skip.has(ref) ? "router refused" : !inFinal.has(ref) ? "night cap or stop size" : "moved";
    reasons[why] = (reasons[why] ?? 0) + 1;
  }
  if (!final) return { changes: [], apply: () => files, reasons, usage, due: true };
  const changes: Change[] = final.filed.flatMap((filed) => filed.notes.map((note) => {
    const at = Number(note.ref.slice(1)) - 1;
    const unit = all.find((each) => each.at === at)!;
    return { id: note.ref, kind: "file_note" as const, lines: Array.from({ length: unit.end - unit.at }, (_, k) => unit.at + k), text: note.text, topic: `memory/${filed.topic}`, pointer: filed.pointer };
  }));
  const applyPlan = (filing: Filing): Files => {
    const movePlanned = movePlan(raw, filing, sha8(raw));
    const sides = Object.fromEntries(Object.keys(filing.topics).map((name) => [name, files[`memory/${name}`] ?? ""]));
    const moved = applyMove(raw, sides, movePlanned);
    // applyMove can leave the CR half of a separator when it removes an unterminated last line.
    const memory = raw.endsWith("\r") ? moved.memory : moved.memory.replace(/\r$/, "");
    const out: Files = { ...files, "MEMORY.md": keepLineEndings(raw, memory) };
    for (const [name, text] of Object.entries(moved.side)) {
      const path = `memory/${name}`;
      const have = sides[name]!;
      if (!text) delete out[path];
      else if (text !== have) out[path] = have + text.slice(have.length).replace(/\r?\n/g, eolOf(files[path] ?? raw));
    }
    return out;
  };
  const apply = (keep: ReadonlySet<string>): Files => {
    if (changes.every((change) => keep.has(change.id))) return applyPlan(final);
    if (!changes.some((change) => keep.has(change.id))) return files;
    // as dream-check does after a quiz miss: refile exactly the kept notes, or nothing when the plan comes out different
    const notKept = new Set([...skip, ...all.map((note) => `L${note.at + 1}`).filter((ref) => !keep.has(ref))]);
    const again = plan({ files: side, skip: notKept, topics, repoint, nightBytes: nightCap });
    if (!again) return files;
    const got = new Set(again.filed.flatMap((filed) => filed.notes.map((note) => note.ref)));
    return [...got].every((ref) => keep.has(ref)) ? applyPlan(again) : files;
  };
  return { changes, apply, reasons, usage, due: true, detail: { pointers: final.filed.filter((filed) => filed.pointer).length } };
}

// ---- one-line edits ---------------------------------------------------------------------------------------
type Raw = { kind?: string; lines?: number[]; line?: number; new?: string; keep?: string; topic?: string; pointer?: string; by?: number };

/** The share of MEMORY.md bytes on lines that read like standing rules. */
export function ruleShare(raw: string, ruleAt: (index: number) => boolean): number {
  return raw.split("\n").reduce((sum, line, index) => sum + (ruleAt(index) ? size(line) + 1 : 0), 0) / Math.max(1, size(raw));
}
/** Whether a night slims every plain pointer first: always with slimAll, or when standing rules fill slimAllAt of the MEMORY.md the night starts from. */
export function slimsFirst(raw: string, v: Variant): boolean {
  if (v.slimAll) return true;
  if (v.slimAllAt === undefined) return false;
  const parsed = parseLines(raw);
  return ruleShare(raw, (index) => {
    const line = parsed[index];
    return Boolean(line && (line.kind === "note" || line.kind === "more") && isRule(line.plain, line.headings));
  }) >= v.slimAllAt;
}
/** A side-file name that says only how old or what kind its notes are; every real loss in rounds 5 and 8 was a note filed into a new file like this. */
/** Lines a later pass of the same night leaves alone: lines written tonight, and pointer lines to side files that took notes tonight. */
export function nightLocked(start: Files, now: Files): string[] {
  const was = new Set((start["MEMORY.md"] ?? "").split("\n").map((line) => line.trimEnd()));
  const took = Object.keys(now).filter((path) => path !== "MEMORY.md" && now[path] !== start[path]).map((path) => path.toLowerCase());
  return (now["MEMORY.md"] ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && (!was.has(line) || took.some((path) => line.toLowerCase().includes(path))));
}
export const GENERIC_TOPIC = /(?:^|[-/])(?:old|older|past|prior|misc|miscellaneous|other|others|general|notes?|details?|trivia|context|archive[sd]?|situational|extras?|various|stuff|more|background|bits|leftovers?|legacy)(?=[-.])/;
/** What the secret mask writes in place of a value-shaped word (scripts/dream-lab/secrets.ts). */
export const MASKED = "«masked»";
/** The writer saw value-shaped words masked; a word of its reply that still holds the mask gets back the same word of the original line(s). */
export function unmask(reply: string, originals: readonly string[], show: (text: string) => string): string {
  if (!reply.includes(MASKED)) return reply;
  const seen = originals.flatMap((text) => show(text).split(/\s+/));
  const real = originals.flatMap((text) => text.split(/\s+/));
  if (seen.length !== real.length) return reply;
  // words are matched without the punctuation at their edges: the writer often drops a comma or adds a full stop
  const core = (word: string) => word.replace(/^[^\p{L}\p{N}«»]+|[^\p{L}\p{N}«»]+$/gu, "");
  return reply
    .split(/(\s+)/)
    .map((token) => {
      const at = token.includes(MASKED) ? seen.findIndex((word) => core(word) === core(token)) : -1;
      return at >= 0 ? token.replace(core(token), () => core(real[at]!)) : token;
    })
    .join("");
}
/** slimAll marks pointer lines longer than this; slim_pointer must save 30 bytes, so shorter ones have little to give */
const SLIM_MIN_BYTES = 90;
export function editPrompt(files: Files, v: Variant, shown: (index: number) => string | null, ruleAt: (index: number) => boolean): string {
  const raw = files["MEMORY.md"] ?? "";
  const kinds = v.kinds ?? ["file_note", "file_clause", "merge", "trim", "fix"];
  const target = Math.max(0, size(raw) - goalBytes(raw, v));
  const side = reachedFiles(files);
  const slim = slimsFirst(raw, v);
  const help: Record<Kind, string> = {
    rewrite: "rewrite: the whole MEMORY.md written anew (round 13); not an edit kind",
    file_note: 'file_note: move whole notes (a line and its indented lines) word for word into a side file. Give "lines" (each note\'s first line number) and "topic" (memory/<name>.md, lowercase letters, digits, dashes). For a topic no line points to yet also give "pointer": one line "- <what it holds>: read memory/<name>.md when <the situation>."' +
      (v.specificTopics ? ' A new side file is named for its subject (launch-decisions.md), never for how old or what kind its notes are (old-notes.md, misc.md, past-decisions.md, profile-trivia.md): such names are refused.' : "") +
      (v.findable ? ' File a note only where the bot will look for it: into a side file whose pointer line, read alone, would send the bot there for that note\'s subject; otherwise give a new topic whose pointer names the subject. A file named for age or kind ("old notes", "past decisions", "misc") sends the bot nowhere.' : ""),
    file_clause: 'file_clause: keep a line\'s core loaded and move its detail out. Give "line", "keep" (the shorter line, only words of the original, same order) and "topic". The whole original line is copied word for word into the side file, and the kept line names it.',
    merge: 'merge: lines that repeat or overlap become one. Give "lines" and "new": one line that keeps every fact, number, name, date and condition of all of them.',
    trim: 'trim: a line with words that add nothing. Give "line" and "new": the same line with words taken out only; every number, name, date and condition stays.',
    fix: 'fix: a line that a newer line corrects. Give "line", "by" (the newer line\'s number) and "new" (the old line rewritten so it agrees with the newer one).',
    slim_pointer: 'slim_pointer: remove a redundant repeat of the same path, as in "memory/topic.md (memory/topic.md)". Give "line" and "keep": the shorter line with all other text intact. The whole original line is copied word for word into that side file.',
  };
  return [
    "You tidy a bot's MEMORY.md, the notes it loads every session, so it gets shorter without losing anything its owner relies on.",
    v.push
      ? `It is ${size(raw)} bytes. Take out at least ${target} bytes tonight, in at most ${v.maxChanges ?? 20} changes: keep adding changes until the bytes they save add up to ${target} (each line shows its bytes), then a few more, since a check after you holds back any change that loses an answer. Prefer old, situational detail; leave how the bot talks to its owner and who the owner is.`
      : `It is ${size(raw)} bytes. Take out about ${target} bytes tonight, in at most ${v.maxChanges ?? 20} changes. Prefer old, situational detail; leave how the bot talks to its owner and who the owner is.`,
    "Changes you may make:",
    ...kinds.map((kind) => `- ${help[kind]}`),
    ...(slim && kinds.includes("slim_pointer") ? [`Try slim_pointer on lines marked [pointer] with a redundant repeat of the same path; then use the other changes.`] : []),
    `Never change headings, pointer lines (lines that name a memory/ file)${kinds.includes("slim_pointer") ? " other than by slim_pointer" : ""}, lines shown as [locked]${v.ruleBrake ? ", or lines marked [rule]" : ""}. Each line in at most one change. Line numbers are the L numbers below.`,
    'Reply with JSON only: {"changes": [{"kind": "merge", "lines": [12, 40], "new": "- ..."}, {"kind": "file_note", "lines": [55], "topic": "memory/video.md", "pointer": "- Video work: read memory/video.md before making or judging a clip."}]}',
    "",
    ...(side.length ? ["SIDE FILES THE BOT ALREADY POINTS TO:", ...side.map(({ name, line }) => `memory/${name}: ${line.trim()}`), ""] : []),
    "<memory>",
    ...raw.split("\n").map((_, index) => {
      const text = shown(index);
      return text === null ? `L${index + 1} [locked]` : `L${index + 1}${v.push ? ` (${size(text.replace(/\r$/, ""))} B)` : ""}${v.ruleBrake && ruleAt(index) ? " [rule]" : slim && isPointer(text) && size(text) > SLIM_MIN_BYTES ? " [pointer]" : ""}: ${text.replace(/\r$/, "")}`;
    }),
    "</memory>",
  ].join("\n");
}

export async function editProposal(files: Files, v: Variant, tag: string, runId: string, today: string, lock: ReadonlySet<string> = new Set()): Promise<Proposal> {
  const raw = files["MEMORY.md"] ?? "";
  const usage = zero();
  const reasons: Record<string, number> = {};
  const why = (reason: string) => (reasons[reason] = (reasons[reason] ?? 0) + 1);
  if (!due(raw, v)) return { changes: [], apply: () => files, reasons: { "not due": 1 }, usage, due: false };
  const gate = secretGate(v.secrets ?? "ship");
  const parsed = parseLines(raw);
  const kinds = new Set(v.kinds ?? ["file_note", "file_clause", "merge", "trim", "fix"]);
  // a note's indented lines ride with it, and hold it back when any of them is locked
  const unitEnd = (at: number) => {
    let end = at + 1;
    while (end < parsed.length && parsed[end]!.kind === "more") end++;
    return end;
  };
  const noteText = (at: number) => parsed.slice(at, unitEnd(at)).map((line) => line.plain).join("\n");
  const locked = (index: number) => {
    const line = parsed[index];
    if (!line || (line.kind !== "note" && line.kind !== "more")) return false;
    if (lock.has(line.plain.trimEnd())) return true;
    let top = index;
    while (top > 0 && parsed[top]!.kind === "more") top--;
    return gate.hold(noteText(top));
  };
  const ruleAt = (index: number) => {
    const line = parsed[index];
    return Boolean(line && (line.kind === "note" || line.kind === "more") && staysLoaded(line.plain, line.headings));
  };
  const shown = (index: number) => (locked(index) ? null : gate.show(parsed[index]!.plain));
  const reply = await ask({ model: v.writer, effort: v.effort, system: "You edit a bot's notes with care. Reply with JSON only.", prompt: editPrompt(files, v, shown, ruleAt), kind: "dream-write", tag, timeoutMs: 600_000 });
  addUsage(usage, reply.usage);
  if (reply.error) return { changes: [], apply: () => files, reasons: { "writer error": 1 }, usage, due: true };
  const asked = jsonOf<{ changes?: Raw[] }>(reply.text)?.changes ?? [];
  const pointed = new Set(reachedFiles(files).map(({ name }) => `memory/${name}`));
  const newPointers = new Map<string, string>();
  const used = new Set<number>();
  const changes: Change[] = [];
  const editable = (index: number) => {
    const line = parsed[index];
    if (!line || (line.kind !== "note" && line.kind !== "more")) return "not a note line";
    if (isPointer(line.plain)) return "pointer line";
    if (locked(index)) return "locked by the secret filter";
    if (v.ruleBrake && ruleAt(index)) return "rule brake";
    if (used.has(index)) return "line used twice";
    return null;
  };
  const topicOk = (topic: string | undefined) => {
    // the writer's spelling of a topic is forgiven (case, spaces, a missing folder or .md); the name rules are not
    let name = String(topic ?? "").trim().replace(/^\.?\//, "").toLowerCase().replace(/[\s_]+/g, "-");
    if (name && !name.startsWith("memory/")) name = `memory/${name}`;
    if (name && !name.endsWith(".md")) name = `${name}.md`;
    if (!/^memory\/[a-z0-9][a-z0-9-]{0,59}\.md$/.test(name)) return null;
    if (PARKED_COPY.test(name) || (v.safeTopics && BACKUP_TOPIC.test(name.slice("memory/".length))) || name === DREAMED_FILE) return null;
    return name;
  };
  for (const [n, item] of asked.slice(0, v.maxChanges ?? 20).entries()) {
    const kind = String(item.kind ?? "") as Kind;
    if (!kinds.has(kind)) {
      why("kind not allowed");
      continue;
    }
    const id = `c${n + 1}`;
    const one = (value: unknown) => (Number.isInteger(value) ? Number(value) - 1 : -1);
    try {
      if (kind === "file_note") {
        const firsts = (item.lines ?? (item.line ? [item.line] : [])).map(one);
        const topic = topicOk(item.topic);
        if (!topic || !firsts.length) throw new Error("bad topic or lines");
        if (v.specificTopics && !pointed.has(topic) && GENERIC_TOPIC.test(topic)) throw new Error("new topic named for age or kind");
        // each note stands alone: one the writer may not move is refused, the rest of the change goes on
        const indexes: number[] = [];
        const good: number[] = [];
        for (const first of [...new Set(firsts)]) {
          if (parsed[first]?.kind !== "note") {
            why(`${kind}: not a whole note`);
            continue;
          }
          const unit = Array.from({ length: unitEnd(first) - first }, (_, j) => first + j);
          const bad = unit.map(editable).find(Boolean);
          if (bad) {
            why(`${kind}: ${bad}`);
            continue;
          }
          good.push(first);
          indexes.push(...unit);
        }
        if (!good.length) throw new Error("no note it may move");
        let pointer: string | null = null;
        if (!pointed.has(topic) && !newPointers.has(topic)) {
          pointer = String(item.pointer ?? "").trim();
          if (!pointer.startsWith("- ") || !pointer.includes(topic) || !SAYS_WHEN.test(pointer) || /[\r\n]/.test(pointer) || size(pointer) > MEMORY_LINE_MAX_BYTES) throw new Error("pointer refused");
          newPointers.set(topic, pointer);
        }
        indexes.forEach((index) => used.add(index));
        // one change per note, so a gate holds only the note it failed on; the pointer rides on each and is written once
        good.forEach((first, k) => {
          const unit = Array.from({ length: unitEnd(first) - first }, (_, j) => first + j);
          changes.push({ id: good.length > 1 ? `${id}.${k + 1}` : id, kind, lines: unit, text: unit.map((index) => parsed[index]!.plain).join("\n"), topic, pointer });
        });
      } else if (kind === "file_clause") {
        const at = one(item.line ?? item.lines?.[0]);
        const topic = topicOk(item.topic);
        const keep = unmask(String(item.keep ?? item.new ?? "").trim(), [parsed[at]?.plain ?? ""], gate.show);
        if (keep.includes(MASKED)) throw new Error("a masked word left in");
        const bad = editable(at);
        if (bad) throw new Error(bad);
        if (!topic) throw new Error("bad topic");
        if (v.specificTopics && !pointed.has(topic) && GENERIC_TOPIC.test(topic)) throw new Error("new topic named for age or kind");
        const original = parsed[at]!.plain;
        if (!keep || size(keep) >= size(original) - 20 || !subsequence(keep, original) || (keep.match(/\S+/g) ?? []).length < 3) throw new Error("keep is not a shorter cut of the line");
        used.add(at);
        changes.push({ id, kind, lines: [at], text: original, topic, next: `${original.match(/^\s*(?:[-*+]\s+)?/)![0]}${keep.replace(/^\s*(?:[-*+]\s+)?/, "")} (more: ${topic})` });
      } else if (kind === "slim_pointer") {
        const at = one(item.line ?? item.lines?.[0]);
        const keep = unmask(String(item.keep ?? item.new ?? "").trim(), [parsed[at]?.plain ?? ""], gate.show);
        if (keep.includes(MASKED)) throw new Error("a masked word left in");
        const line = parsed[at];
        if (!line || line.kind !== "note" || unitEnd(at) !== at + 1) throw new Error("not a one-line note");
        if (!isPointer(line.plain)) throw new Error("not a pointer line");
        if (locked(at)) throw new Error("locked by the secret filter");
        if (v.ruleBrake && ruleAt(at)) throw new Error("rule brake");
        if (used.has(at)) throw new Error("line used twice");
        const named = [...new Set([...line.plain.matchAll(/\bmemory[\\/]([^\s)`*,;'"]+\.md)\b/gi)].map((m) => m[1]!.toLowerCase()))];
        const topic = named.length === 1 ? Object.keys(files).find((path) => path.toLowerCase() === `memory/${named[0]}`) : undefined;
        if (!topic) throw new Error("points to no single side file");
        if (!keep || size(keep) > size(line.plain) - 30 || keep.replace(/^\s*(?:[-*+]\s+)?/, "") !== line.plain.replace(/^\s*(?:[-*+]\s+)?/, "").trimEnd().replaceAll(`${topic} (${topic})`, topic)) {
          throw new Error("slim pointer must keep all text apart from a redundant path");
        }
        used.add(at);
        changes.push({ id, kind, lines: [at], text: line.plain, topic, next: `${line.plain.match(/^\s*(?:[-*+]\s+)?/)![0]}${keep.replace(/^\s*(?:[-*+]\s+)?/, "")}` });
      } else if (kind === "merge") {
        const ats = [...new Set((item.lines ?? []).map(one))].sort((a, b) => a - b);
        const next = unmask(String(item.new ?? "").trim(), ats.map((at) => parsed[at]?.plain ?? ""), gate.show);
        if (ats.length < 2 || !next) throw new Error("merge needs 2 lines and a new line");
        if (next.includes(MASKED)) throw new Error("a masked word left in");
        for (const at of ats) {
          const bad = editable(at);
          if (bad) throw new Error(bad);
          if (unitEnd(at) !== at + 1 || parsed[at]!.kind !== "note") throw new Error("merge of a note with indented lines");
        }
        const originals = ats.map((at) => parsed[at]!.plain);
        const lost = keepsAtoms(originals.join("\n"), next);
        if (lost.length) throw new Error("merge drops a number, name, date or condition");
        if (size(next) >= originals.reduce((sum, text) => sum + size(text), 0) - 10) throw new Error("merge saves nothing");
        ats.forEach((at) => used.add(at));
        changes.push({ id, kind, lines: ats, text: originals.join("\n"), next: /^\s*[-*+]\s/.test(next) ? next : `- ${next}` });
      } else if (kind === "trim") {
        const at = one(item.line ?? item.lines?.[0]);
        const next = unmask(String(item.new ?? "").trim(), [parsed[at]?.plain ?? ""], gate.show);
        if (next.includes(MASKED)) throw new Error("a masked word left in");
        const bad = editable(at);
        if (bad) throw new Error(bad);
        const original = parsed[at]!.plain;
        if (!next || !subsequence(next, original) || keepsAtoms(original, next).length || size(next) > size(original) - 10) throw new Error("trim changed words or kept no saving");
        used.add(at);
        changes.push({ id, kind, lines: [at], text: original, next: `${original.match(/^\s*/)![0]}${next.trimStart()}` });
      } else if (kind === "fix") {
        const at = one(item.line ?? item.lines?.[0]);
        const by = one(item.by);
        const next = unmask(String(item.new ?? "").trim(), [parsed[at]?.plain ?? "", parsed[by]?.plain ?? ""], gate.show);
        if (next.includes(MASKED)) throw new Error("a masked word left in");
        const bad = editable(at);
        if (bad) throw new Error(bad);
        if (by < 0 || by === at || !parsed[by] || (parsed[by]!.kind !== "note" && parsed[by]!.kind !== "more")) throw new Error("fix names no newer line");
        const original = parsed[at]!.plain;
        const added = atoms(next).filter((atom) => !atoms(original).includes(atom));
        if (!next || added.some((atom) => !parsed[by]!.plain.toLowerCase().includes(atom))) throw new Error("fix brings a value the newer line does not hold");
        if (size(next) > size(original) + 40) throw new Error("fix grows the line");
        used.add(at);
        changes.push({ id, kind, lines: [at], text: original, next: `${original.match(/^\s*/)![0]}${next.trimStart()}`, by });
      }
    } catch (error) {
      why(`${kind}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  reasons.proposed = asked.length;
  reasons.valid = changes.length;
  const apply = (keep: ReadonlySet<string>): Files => applyEdits(files, changes.filter((change) => keep.has(change.id)).map((change) => {
    const pointer = change.kind === "file_note" ? newPointers.get(change.topic!) : undefined;
    return pointer && !change.pointer ? { ...change, pointer } : change;
  }), runId, today);
  return { changes, apply, reasons, usage, due: true };
}

/** The kept edits on MEMORY.md, side files appended word for word, everything that left MEMORY.md archived in memory/dreamed.md. */
export function applyEdits(files: Files, changes: readonly Change[], runId: string, today: string): Files {
  if (!changes.length) return files;
  const raw = files["MEMORY.md"] ?? "";
  const lines = splitLines(raw);
  const ending = (index: number) => lineEnding(lines[index]!);
  const replace = new Map<number, string[]>();
  const append = new Map<string, string[]>();
  const archive: string[] = [];
  const pointedNow = new Set<string>();
  for (const change of [...changes].sort((a, b) => a.lines[0]! - b.lines[0]!)) {
    const first = change.lines[0]!;
    if (change.kind === "file_note") {
      change.lines.forEach((index) => replace.set(index, []));
      if (change.pointer && !pointedNow.has(change.topic!)) {
        replace.set(first, [`${change.pointer}${ending(first)}`]);
        pointedNow.add(change.topic!);
      }
      append.set(change.topic!, [...(append.get(change.topic!) ?? []), ...change.text.split("\n")]);
    } else if (change.kind === "file_clause" || change.kind === "slim_pointer") {
      replace.set(first, [`${change.next}${ending(first)}`]);
      append.set(change.topic!, [...(append.get(change.topic!) ?? []), change.text]);
    } else {
      change.lines.forEach((index) => replace.set(index, []));
      replace.set(first, [`${change.next}${ending(first)}`]);
      const reason = change.kind === "merge" ? "merged into one line" : change.kind === "trim" ? "trimmed, words only" : `corrected by MEMORY.md:${(change.by ?? 0) + 1}`;
      // a corrected value is struck, so recall never serves it as current (DREAM-REVIEW-FABLE example 3)
      for (const [k, text] of change.text.split("\n").entries()) archive.push(change.kind === "fix" ? `- ~~${text.replace(/^\s*[-*+]\s+/, "")}~~` : text, `  - from MEMORY.md:${change.lines[k]! + 1} on ${today}: ${reason}`);
    }
  }
  const out: Files = { ...files, "MEMORY.md": lines.flatMap((line, index) => replace.get(index) ?? [line]).join("") };
  for (const [topic, added] of append) {
    const eol = eolOf(files[topic] ?? raw);
    const have = files[topic] ?? "";
    out[topic] = `${have}${have && !have.endsWith("\n") ? eol : ""}${added.join("\n").replace(/\r?\n/g, eol)}${eol}`;
  }
  if (archive.length) {
    const eol = eolOf(files[DREAMED_FILE] ?? raw);
    const have = files[DREAMED_FILE] ?? DREAMED_HEAD.replaceAll("\n", eol);
    const entry = `\n## ${today} (run ${runId})\n${archive.join("\n")}\n`;
    out[DREAMED_FILE] = `${have}${have.endsWith("\n") ? "" : eol}${entry.replace(/\r?\n/g, eol)}`;
  }
  return out;
}

export { maskText };
