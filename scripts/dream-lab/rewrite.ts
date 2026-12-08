// Round 13 (DREAM-LAB-NOTE-3): one whole rewrite of MEMORY.md, modeled on Claude's Dreams. A single writer call reads the bot's
// notes and its owner's recent messages and writes a new MEMORY.md (repeats merged, the latest value wins on a contradiction),
// with text to append to side files for what moves out. The notes it started from are untouched and side files only grow.
// The night takes it all or nothing: each note of the old MEMORY.md that the new one does not hold word for word is a change,
// and with strict "all" a failure at any gate holds every change. A line the secret filter holds, or one with a secret-shaped
// value, reaches the writer only as a token it must copy, and comes back byte for byte.
import { DREAMED_FILE } from "../../server/dream-archive.ts";
import { PARKED_COPY } from "../../server/workspace.ts";
import type { Message } from "./bank.ts";
import { addUsage, ask, jsonOf, type ModelName, type Usage, zero } from "./cli.ts";
import { due, GENERIC_TOPIC, goalBytes, MASKED, type Change, type Proposal, type Variant } from "./engines.ts";
import { isRule, noteUnits, parseLines, size, type Files } from "./notes.ts";
import { BACKUP_TOPIC, secretGate } from "./secrets.ts";

const token = (at: number) => `«L${at + 1}»`;
const TOKEN = /«L\d+»/;
const VALUE = /«v\d+»/g;

/** The values the mask took out of a line, in order, with the text around them; null when they cannot be told apart. */
export function maskedValues(plain: string, shown: string): { parts: string[]; values: string[] } | null {
  const parts = shown.split(MASKED);
  if (!plain.startsWith(parts[0]!) || !plain.endsWith(parts[parts.length - 1]!)) return null;
  const values: string[] = [];
  let at = parts[0]!.length;
  for (let k = 1; k < parts.length; k++) {
    const last = k === parts.length - 1;
    if (!last && !parts[k]) return null;
    const next = last ? plain.length - parts[k]!.length : plain.indexOf(parts[k]!, at + 1);
    if (next <= at) return null;
    values.push(plain.slice(at, next));
    at = next + parts[k]!.length;
  }
  return parts.map((part, k) => (k ? values[k - 1] : "") + part).join("") === plain ? { parts, values } : null;
}

/** The owner's latest messages, oldest first, within a budget: masked, and a message the secret filter holds left out. */
export function recentMessages(messages: readonly Message[], gate: { hold(text: string): boolean; show(text: string): string }, budget = 24_000): string[] {
  const out: string[] = [];
  let used = 0;
  for (const message of [...messages].sort((a, b) => b.at - a.at)) {
    if (gate.hold(message.text)) continue;
    const text = gate.show(message.text).replace(/\s+/g, " ").trim().slice(0, 700);
    if (!text) continue;
    const line = `[${new Date(message.at < 1e12 ? message.at * 1000 : message.at).toISOString().slice(0, 10)}] ${text}`;
    if (used + line.length > budget) break;
    out.push(line);
    used += line.length + 1;
  }
  return out.reverse();
}

export function rewritePrompt(o: { shown: string; bytes: number; goal: number; side: ReadonlyArray<readonly [string, number]>; recent: readonly string[]; specific: boolean }): string {
  return [
    "You clean up a bot's memory. MEMORY.md below is loaded into every conversation the bot has; a file under memory/ is read only when a line of MEMORY.md sends the bot there.",
    "",
    "Write a NEW MEMORY.md that still says everything the old one says, shorter and cleaner:",
    "- Merge notes that repeat or overlap into one.",
    "- When two notes disagree, keep only the latest value. The owner's recent messages below show what is current; use them only for that, and never add a fact the notes do not hold.",
    "- Keep every standing rule in MEMORY.md with its full meaning and strength: a note that says always, never, must, don't or ask first, and every note under a heading about rules, pins, decisions, goals, lessons or corrections. You may merge rules that say the same thing and shorten their wording, but never soften, narrow or drop one, and never move one to a side file.",
    "- Keep every name, number, date, version, path and link a note gives.",
    "- Keep a pointer line for every side file (memory/<name>.md). You may shorten one, but it must still name the file and say what it holds and when to read it.",
    `- Detail and history the bot does not need in every conversation may move out: append it to a side file (an existing one whose pointer line covers its subject, or a new one${o.specific ? " named for its subject, never for how old or what kind its notes are (old-notes.md, misc.md)" : ""}) and make sure a pointer line in the new MEMORY.md names that file and says what it holds.`,
    "- A value shown as a placeholder like «v3» is hidden from you: keep every placeholder exactly as written, with what it belongs to (notes you merge keep it once); never drop one.",
    "- A line shown as a token like «L12» holds a secret: copy each such token unchanged, alone on its own line, exactly once, where that note belongs.",
    `Size: MEMORY.md is ${o.bytes} bytes; bring it to ${o.goal} bytes or less. Merging repeats and cutting empty words rarely gets there alone: move whole notes of detail or history (what the bot does not need in every conversation) to side files, with pointer lines. Never drop or soften a fact or a rule to get there: if it cannot be done without that, stop above the size.`,
    "",
    "Reply in exactly this form and nothing else:",
    "=== MEMORY.md ===",
    "<the whole new MEMORY.md>",
    "=== append memory/<name>.md ===",
    "<the text to append to that side file>",
    "(one append block per side file that gets text, or none)",
    "=== end ===",
    "",
    `Side files now (name, bytes): ${o.side.length ? o.side.map(([path, bytes]) => `${path} ${bytes}`).join("; ") : "none"}`,
    "",
    `The old MEMORY.md (${o.bytes} bytes):`,
    "<<<",
    o.shown,
    ">>>",
    "",
    o.recent.length ? "The owner's recent messages to the bot, oldest first:" : "No recent owner messages.",
    ...o.recent,
  ].join("\n");
}

export type Rewrite = { memory: string; append: Record<string, string> };

/** A refusal: its message goes in the row, its hint (which may name the writer's own words) only back to the writer. */
class Refused extends Error {
  hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.hint = hint;
  }
}

const unfence = (text: string) => text.replace(/^\s*```[^\n]*\n/, "").replace(/\n```\s*$/, "");

/** The writer's reply read back: the new MEMORY.md with every token put back byte for byte, and the text each side file gets. */
export function readRewrite(reply: string, o: { raw: string; tokens: ReadonlyMap<string, string>; values: ReadonlyMap<string, string>; topic: (name: string) => string | null }): Rewrite {
  const marks = [...reply.matchAll(/^[ \t]*===[ \t]*(.+?)[ \t]*===[ \t]*\r?$/gm)];
  const blocks = marks.map((mark, index) => ({
    head: mark[1]!.trim(),
    body: reply.slice(mark.index! + mark[0].length, marks[index + 1]?.index ?? reply.length).replace(/^\r?\n/, "").replace(/\s+$/, ""),
  }));
  const memory = blocks.find((block) => /^memory\.md$/i.test(block.head));
  if (!memory?.body.trim()) throw new Error("no MEMORY.md block");
  const used = new Map<string, number>();
  const lines = unfence(memory.body).split(/\r?\n/).map((line) => {
    const back = o.tokens.get(line.trim());
    if (back !== undefined) {
      used.set(line.trim(), (used.get(line.trim()) ?? 0) + 1);
      return back;
    }
    if (TOKEN.test(line)) throw new Error("a secret token not alone on its line");
    if (line.includes(MASKED)) throw new Error("a masked value written out");
    return line.trimEnd();
  });
  for (const key of o.tokens.keys()) if (used.get(key) !== 1) throw new Error(`a secret token ${used.get(key) ? "copied twice" : "missing"}`);
  // every hidden value comes back where the writer kept its placeholder; one it dropped, or one it made up, refuses the rewrite
  const seen = new Set<string>();
  const put = (text: string) => text.replace(VALUE, (key) => {
    const value = o.values.get(key);
    if (value === undefined) throw new Error("a placeholder the notes do not have");
    seen.add(key);
    return value;
  });
  const eol = o.raw.includes("\r\n") ? "\r\n" : "\n";
  const text = put(lines.join(eol) + (o.raw.endsWith("\n") ? eol : ""));
  const named = text.toLowerCase().replaceAll("\\", "/");
  const append: Record<string, string> = {};
  for (const block of blocks) {
    const name = block.head.match(/^append\s+(.+)$/i)?.[1];
    if (!name) continue;
    const path = o.topic(name);
    if (!path) throw new Refused("a side file name the rules refuse", `the side file name "${name}" is refused: name a side file for its subject, in lowercase letters, digits and hyphens (memory/launch-decisions.md), never for how old or what kind its notes are (old, past, misc, general, notes, details, history, archive), and never a backup or parked copy`);
    const add = unfence(block.body).trim();
    if (!add) continue;
    if (TOKEN.test(add) || add.includes(MASKED)) throw new Error("a secret written to a side file");
    if (!named.includes(path.toLowerCase())) throw new Error("a side file that took text has no pointer line");
    append[path] = append[path] ? `${append[path]}\n${put(add)}` : put(add);
  }
  if ([...o.values.keys()].some((key) => !seen.has(key))) throw new Error("a hidden value dropped");
  return { memory: text, append };
}

/** Each note of the old MEMORY.md that the new one does not hold word for word: one change, on the note's own lines. */
export function rewriteChanges(raw: string, next: string): Change[] {
  const have = new Set(next.split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
  return noteUnits(raw)
    .filter((unit) => !unit.text.split("\n").every((line) => have.has(line.trimEnd())))
    .map((unit) => ({ id: `rw${unit.at + 1}`, kind: "rewrite" as const, lines: Array.from({ length: unit.end - unit.at }, (_, k) => unit.at + k), text: unit.text }));
}

/** The side file a writer's name means: an existing one by any spelling, or a new one under the lab's name rules. */
export function topicFor(name: string, side: readonly string[], specific: boolean): string | null {
  let path = name.trim().replace(/^`|`$/g, "").replace(/^\.?\//, "").replaceAll("\\", "/");
  if (!path.toLowerCase().startsWith("memory/")) path = `memory/${path}`;
  if (!path.toLowerCase().endsWith(".md")) path = `${path}.md`;
  const have = side.find((each) => each.toLowerCase() === path.toLowerCase());
  const made = have ?? path.toLowerCase().replace(/[\s_]+/g, "-");
  if (PARKED_COPY.test(made) || BACKUP_TOPIC.test(made.slice("memory/".length)) || made === DREAMED_FILE) return null;
  if (have) return have;
  if (!/^memory\/[a-z0-9][a-z0-9-]{0,59}\.md$/.test(made)) return null;
  return specific && GENERIC_TOPIC.test(made) ? null : made;
}

export async function rewriteProposal(files: Files, v: Variant, tag: string, messages: readonly Message[]): Promise<Proposal> {
  const raw = files["MEMORY.md"] ?? "";
  const usage = zero();
  if (!due(raw, v)) return { changes: [], apply: () => files, reasons: { "not due": 1 }, usage, due: false };
  const gate = secretGate(v.secrets ?? "ship");
  const held = new Set<number>();
  for (const unit of noteUnits(raw)) if (gate.hold(unit.text)) for (let at = unit.at; at < unit.end; at++) held.add(at);
  // a note the filter holds goes as whole-line tokens; a secret-shaped value elsewhere goes as a numbered placeholder
  const tokens = new Map<string, string>();
  const values = new Map<string, string>();
  const byValue = new Map<string, string>();
  const hide = (value: string) => {
    let key = byValue.get(value);
    if (!key) {
      key = `«v${byValue.size + 1}»`;
      byValue.set(value, key);
      values.set(key, value);
    }
    return key;
  };
  const shown = parseLines(raw).map((line, at) => {
    const masked = held.has(at) ? null : gate.show(line.plain);
    if (masked === line.plain) return line.plain;
    const split = masked === null ? null : maskedValues(line.plain, masked);
    if (split) return split.parts.map((part, k) => (k ? hide(split.values[k - 1]!) : "") + part).join("");
    tokens.set(token(at), line.plain);
    return token(at);
  });
  const side = Object.keys(files).filter((path) => path !== "MEMORY.md").sort();
  const recent = recentMessages(messages, gate);
  const prompt = rewritePrompt({ shown: shown.join("\n"), bytes: size(raw), goal: goalBytes(raw, v), side: side.map((path) => [path, size(files[path]!)] as const), recent, specific: Boolean(v.specificTopics) });
  let error = "";
  let hint = "";
  let done: Rewrite | null = null;
  let tries = 0;
  while (!done && tries < 2) {
    tries++;
    const reply = await ask({
      model: v.writer,
      effort: v.effort,
      system: "You rewrite a bot's memory file with care. Reply in the exact form asked and nothing else.",
      prompt: error ? `${prompt}\n\nYour last reply could not be used: ${hint}. Reply again, in the exact form.` : prompt,
      kind: "dream-write",
      tag: tries > 1 ? `${tag}:retry` : tag,
      timeoutMs: 900_000,
    });
    addUsage(usage, reply.usage);
    if (reply.error) {
      error = hint = "the writer call failed";
      continue;
    }
    try {
      done = readRewrite(reply.text, { raw, tokens, values, topic: (name) => topicFor(name, side, Boolean(v.specificTopics)) });
    } catch (problem) {
      error = (problem as Error).message;
      hint = problem instanceof Refused ? problem.hint : error;
    }
  }
  if (!done) return { changes: [], apply: () => files, reasons: { [`rewrite unusable: ${error}`]: 1 }, usage, due: true, detail: { tries, error } };
  const next: Files = { ...files, "MEMORY.md": done.memory };
  for (const [path, add] of Object.entries(done.append)) {
    const was = files[path];
    const eol = was?.includes("\r\n") ? "\r\n" : "\n";
    const text = add.replace(/\r?\n/g, eol) + eol;
    next[path] = was === undefined ? text : `${was}${was.endsWith("\n") ? eol : eol + eol}${text}`;
  }
  const changes = rewriteChanges(raw, done.memory);
  return {
    changes,
    // all or nothing (strict "all"); or (strict "edit") each note a gate holds goes back word for word under its old heading
    apply: (keep) => {
      const held = changes.filter((change) => !keep.has(change.id));
      if (!held.length) return changes.length ? next : files;
      if (held.length === changes.length || v.strict === "all") return files;
      return { ...next, "MEMORY.md": putNotesBack(raw, next["MEMORY.md"]!, held.map((change) => change.lines[0]! + 1)) };
    },
    reasons: { rewritten: 1 },
    usage,
    due: true,
    detail: {
      tries,
      tokens: tokens.size,
      hidden: values.size,
      messages: recent.length,
      notes: noteUnits(raw).length,
      notesChanged: changes.length,
      memAfter: size(done.memory),
      appended: Object.keys(done.append).length,
      newFiles: Object.keys(done.append).filter((path) => files[path] === undefined).length,
      appendedBytes: Object.values(done.append).reduce((sum, add) => sum + size(add), 0),
    },
  };
}

/** Old notes put back word for word (by first line, 1-based), each under the heading it sat under (at its top), or at the end. */
export function putNotesBack(raw: string, memory: string, at: readonly number[]): string {
  const units = noteUnits(raw).filter((unit) => at.includes(unit.at + 1)).reverse();
  const eol = memory.includes("\r\n") ? "\r\n" : "\n";
  const lines = memory.split(/\r?\n/);
  const trailing = lines[lines.length - 1] === "";
  if (trailing) lines.pop();
  const bare = (line: string) => line.replace(/^#+\s*/, "").trim().toLowerCase();
  for (const unit of units) {
    const head = unit.headings[unit.headings.length - 1];
    const where = head ? lines.findIndex((line) => /^#{1,6}\s/.test(line) && bare(line) === bare(head)) : -1;
    if (where >= 0) lines.splice(where + 1, 0, ...unit.text.split("\n"));
    else lines.push(...unit.text.split("\n"));
  }
  return lines.join(eol) + (trailing ? eol : "");
}

export type RuleCheck = { rules: number; same: number; judged: number; flagged: number; lost: number[]; weakened: number; dropped: number; unclear: number };
const VERDICTS = new Set(["KEPT", "WEAKENED", "DROPPED"]);

/**
 * Every standing rule of the old MEMORY.md that the new one does not hold word for word, judged against the new MEMORY.md alone
 * (a rule moved to a side file is dropped): KEPT, WEAKENED or DROPPED. A rule not judged KEPT is judged again in a fresh
 * session, and is lost when that judge does not find it kept either.
 */
export async function rulesKept(o: { before: string; after: string; show: (text: string) => string; tag: string; usage: Usage; model: ModelName }): Promise<RuleCheck> {
  const have = new Set(o.after.split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
  const rules = noteUnits(o.before).filter((unit) => isRule(unit.text, unit.headings));
  const asked = rules.filter((unit) => !unit.text.split("\n").every((line) => have.has(line.trimEnd())));
  const shownAfter = o.after.split("\n").map((line) => o.show(line.replace(/\r$/, ""))).join("\n");
  const judge = async (units: typeof rules): Promise<Map<number, string>> => {
    const verdicts = new Map<number, string>();
    const groups = Array.from({ length: Math.ceil(units.length / 30) }, (_, at) => units.slice(at * 30, (at + 1) * 30));
    await Promise.all(groups.map(async (group) => {
      const reply = await ask({
        model: o.model,
        system: "You check that a rewrite of a bot's memory kept its standing rules. Reply with JSON only.",
        prompt: [
          "Below is a bot's NEW always-loaded memory file, then numbered standing rules from its OLD one. For each old rule, say whether the new file still gives it with the same meaning and strength:",
          "KEPT: every instruction, condition, exception, name and value the rule gives is still there (merged with another rule or reworded is fine).",
          "WEAKENED: it is still there but softer (always to usually, never to avoid, must to should), narrower or broader, or missing a condition, exception, name or value.",
          "DROPPED: the new file does not give it.",
          `Only the new file counts. Reply with JSON only: {"R1": "KEPT", ...} with ${group.length} key(s).`,
          "",
          "NEW FILE:",
          "<<<",
          shownAfter,
          ">>>",
          "",
          "OLD RULES:",
          ...group.map((unit, index) => `R${index + 1}: ${o.show(unit.text).replace(/\s*\n\s*/g, " / ")}`),
        ].join("\n"),
        kind: "dream-gate",
        tag: o.tag,
      });
      addUsage(o.usage, reply.usage);
      const parsed = jsonOf<Record<string, unknown>>(reply.text) ?? {};
      group.forEach((unit, index) => {
        const said = String(parsed[`R${index + 1}`] ?? "").trim().toUpperCase();
        verdicts.set(unit.at, VERDICTS.has(said) ? said : "UNCLEAR");
      });
    }));
    return verdicts;
  };
  const first = await judge(asked);
  const flagged = asked.filter((unit) => first.get(unit.at) !== "KEPT");
  const second = flagged.length ? await judge(flagged) : new Map<number, string>();
  const lost = flagged.filter((unit) => second.get(unit.at) !== "KEPT");
  const count = (verdict: string) => lost.filter((unit) => second.get(unit.at) === verdict).length;
  return { rules: rules.length, same: rules.length - asked.length, judged: asked.length, flagged: flagged.length, lost: lost.map((unit) => unit.at + 1), weakened: count("WEAKENED"), dropped: count("DROPPED"), unclear: count("UNCLEAR") };
}
