// Which of a bot's choices stop loading tonight and which load again. Code decides from what the days used; it writes only its own memory.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { sha8 } from "./memory-clean.ts";
import type { NoteGenerator } from "./memory-pass.ts";
import { mayRest, parseResting, readPicks, RESTING_FILE } from "./note-rest.ts";
import { dayOf, dayParts, dayText, itemKey, labelVersion, loadedItems, parseUse, usePrompt, type ChatRow, type DayUse, type Label, type UseItem } from "./note-use.ts";
import { restSaves } from "./picks.ts";
import { withoutParticle, words } from "./recall-row.ts";

/** One line of the rest list. Only versions up to 1.0.355 rested notes. */
export type RestItem = {
  kind: "pick" | "note";
  /** a pick's heading id in decisions.md; sha8 of a note's line */
  id: string;
  /** the pick's title and choice, or the note's line word for word */
  text: string;
  why: "go-ahead" | "small-unused";
  /** YYYY-MM-DD; missing when no day used it */
  lastUsed?: string;
  /** the time of a return the person undid: only something said later brings the line back */
  undone?: number;
};
export type RestPlan = {
  rest: RestItem[];
  back: RestItem[];
  /** False once a day it read holds other chat: a sync can bring in a use while the models read. */
  stands?(): boolean;
};

export interface RestDeps {
  /** The bot's notes folder, with memory/decisions.md. */
  folder(botId: string): string;
  /** Holds one memory file per bot, in note-use/. */
  dataDir: string;
  /** The bot's own chats between two times, oldest first. */
  rows(botId: string, from: number, to: number): ChatRow[];
  /** The time of the bot's first chat row; undefined when it never chatted. */
  since(botId: string): number | undefined;
  generate: NoteGenerator | null;
  forum?(date: string): { prompt: string; read(output: string): void | Promise<void>; release?(): void } | undefined;
  forumReviewed?(through: string): void | Promise<void>;
  /** Name and task of each routine the bot runs. */
  routines(botId: string): string[];
  /** What is on the bot's rest list now, practiced or live. */
  resting(botId: string): RestItem[];
  /** Whether the night's token cap still covers a call with this prompt. */
  fits?(promptChars: number): boolean;
  /** Told what each call took. */
  spent?(tokens: number): void;
  signal?: AbortSignal;
  now?(): number;
}

// full days of use since the last use, or since it was written, before a line rests: a one-off yes, a small choice, a line that would hurt to forget
const WAIT = { yes: 7, choice: 10, serious: Infinity };
// lines the person writes on a full day; fewer count as a part of one
const FULL_DAY = 20;
// how far back the model looks at a new day, and again at one that changed
const LOOK_DAYS = 14;
const REREAD_DAYS = 21;
// what the looks of all bots may take in one night
const NIGHT_TOKENS = 350_000;
// a long day reads for minutes, so no clock: the longest a timer takes, as Infinity would fire at once
const NO_CLOCK_MS = 2 ** 31 - 1;
const tokensOf = (chars: number) => Math.ceil(chars / 3);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const knownSchema = z.object({ born: day, used: day.optional(), harm: z.number().int().min(0).max(3).optional(), once: z.boolean().optional(), keep: z.boolean().optional(), label: z.string().optional(), says: z.string().optional(), later: day.optional() });
const memorySchema = z.object({
  restarted: day.optional(),
  // every day looked at; empty: no chat that day; wrote: the person's lines, missing in a file from 1.0.354
  days: z.record(day, z.object({ empty: z.boolean().optional(), stamp: z.string().optional(), wrote: z.number().int().nonnegative().optional() })),
  items: z.record(z.string(), knownSchema),
});
type Known = z.infer<typeof knownSchema>;
export type UseMemory = z.infer<typeof memorySchema>;

// Refreshing keep can add a lasting wish without changing an existing harm rating or wait.
export function recordLabel(item: Known, label: Label) {
  if (item.harm === undefined) Object.assign(item, label);
  else item.keep ||= label.keep;
  item.label = labelVersion();
}

const memoryFile = (dataDir: string, botId: string) => join(dataDir, "note-use", `${botId}.json`);
const noon = (date: string) => new Date(`${date}T12:00`).getTime();
const midnight = (date: string) => new Date(`${date}T00:00`).getTime();
const addDays = (date: string, days: number) => dayOf(noon(date) + days * 86_400_000);

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

function readMemory(path: string): UseMemory | null {
  try {
    const parsed = memorySchema.safeParse(JSON.parse(textOf(path) || "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function restartWaits(dataDir: string, botId: string, now = Date.now()) {
  const path = memoryFile(dataDir, botId);
  const state = readMemory(path) ?? { days: {}, items: {} };
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify({ ...state, restarted: dayOf(now) }), { mode: 0o600 });
}

const nightSchema = z.object({ day, tokens: z.number().int().nonnegative() });

/** The night's token cap, kept on disk so a restart does not start it over. */
export function nightTokens(dataDir: string, now = Date.now): Required<Pick<RestDeps, "fits" | "spent">> {
  const path = join(dataDir, "note-use-night.json");
  const used = () => {
    try {
      const night = nightSchema.parse(JSON.parse(textOf(path)));
      return night.day === dayOf(now()) ? night.tokens : 0;
    } catch {
      return 0;
    }
  };
  return {
    fits: (promptChars) => used() + tokensOf(promptChars) <= NIGHT_TOKENS,
    spent: (tokens) => writeFileAtomic(path, JSON.stringify({ day: dayOf(now()), tokens: used() + tokens }), { mode: 0o600 }),
  };
}

const waitOf = (yes: boolean, harm = 0): keyof typeof WAIT => (harm > 1 ? "serious" : yes ? "yes" : "choice");

const stems = (text: string) => new Set(words(text).map(withoutParticle).filter((word) => word.length >= (/^\p{ASCII}*$/u.test(word) ? 4 : 2)).map((word) => word.slice(0, 5)));
/** A routine may work by a choice when it names what the choice is about. */
export const worksBy = (routines: readonly string[]) => {
  const named = stems(routines.join("\n"));
  return ({ text }: Pick<UseItem, "text">) => [...stems(text.slice(0, text.indexOf(": ")))].some((stem) => named.has(stem));
};

/** For each wait the day it began, when the days back from yesterday add up to it: a line last used before that day may rest. */
export function waitStarts(days: UseMemory["days"], today: string): Partial<Record<keyof typeof WAIT, string>> {
  const starts: ReturnType<typeof waitStarts> = {};
  let lines = 0;
  // a day nobody looked at ends the count: the line may have been used on it
  for (let date = addDays(today, -1); days[date]; date = addDays(date, -1)) {
    lines += Math.min(FULL_DAY, days[date].wrote ?? 0);
    for (const wait of ["yes", "choice"] as const) if (lines >= WAIT[wait] * FULL_DAY) starts[wait] ??= date;
    if (starts.choice) break;
  }
  return starts;
}

/** Why a line may rest today, or null. */
export function restWhy(item: Pick<UseItem, "stays">, known: Known, starts: ReturnType<typeof waitStarts>): RestItem["why"] | null {
  if (item.stays || known.keep || known.harm === undefined) return null;
  const yes = known.once === true;
  const last = known.used && known.used > known.born ? known.used : known.born;
  if (last >= (starts[waitOf(yes, known.harm)] ?? "")) return null;
  return yes ? "go-ahead" : "small-unused";
}

/** Finished days set the waits. Today's chat can only keep a candidate awake. */
export async function restPlan(botId: string, deps: RestDeps): Promise<RestPlan | null> {
  const today = dayOf(deps.now?.() ?? Date.now());
  const path = memoryFile(deps.dataDir, botId);
  let decisions: string;
  let returns: Map<string, string>;
  try {
    decisions = textOf(join(deps.folder(botId), "memory", "decisions.md"));
    returns = returnDays(textOf(join(deps.folder(botId), "memory", RESTING_FILE)));
  } catch {
    return null;
  }
  const state: UseMemory = readMemory(path) ?? { days: {}, items: {} };
  const items = loadedItems(decisions);
  const here = new Set(items.map(itemKey));
  // a last use that is not over yet comes from a clock that ran ahead and says nothing
  const resting = new Map(deps.resting(botId).filter((item) => here.has(itemKey(item))).map(({ lastUsed, ...item }) => [itemKey(item), { ...item, ...(lastUsed && lastUsed < today ? { lastUsed } : {}) }]));
  // a clock that ran ahead: those days are not over, and what they say of real lines ends today
  for (const date of Object.keys(state.days)) if (date >= today) delete state.days[date];
  for (const each of Object.values(state.items)) {
    // the day may be right and the clock behind: it counts again once the clock gets there
    if (each.later && each.later <= today) {
      each.born = each.later;
      delete each.later;
    }
    if (each.born > today) {
      each.later ??= each.born;
      each.born = today;
    }
    if (each.used && each.used >= today) each.used = addDays(today, -1);
  }
  const looked = Object.keys(state.days).sort().at(-1) ?? "";
  const bySays = new Map(Object.values(state.items).flatMap((each) => (each.says ? [[each.says, { ...each }] as const] : [])));
  for (const item of items) {
    const key = itemKey(item);
    const before = state.items[key];
    // joining two PCs' timelines can give a choice another one's id, and a tweak keeps its id: only the same words keep the label
    const says = sha8(item.shown);
    if (before && (before.says ??= says) === says) state.items[key] = before;
    else if (bySays.has(says)) state.items[key] = { ...bySays.get(says)! };
    // no day before the last one looked at was asked about these words
    else state.items[key] = { born: item.day > looked ? item.day : looked, says, ...(before?.used ? { used: before.used } : {}) };
    // a fresh tap, or the same words picked again, starts a choice's age over
    const each = state.items[key];
    if (state.restarted && state.restarted > each.born && state.restarted <= today) each.born = state.restarted;
    if (item.day > each.born && item.day <= today) each.born = item.day;
  }
  const known = (item: { kind: string; id: string }) => state.items[itemKey(item)]!;
  // a return holds the next rest off like a use, but nothing of it may stay once it is undone
  const lastOf = (item: UseItem) => {
    const { used = "" } = known(item);
    const back = returns.get(itemKey(item)) ?? "";
    return back > used ? (back > today ? today : back) : used;
  };
  const save = () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, JSON.stringify(state), { mode: 0o600 });
  };

  const yesterday = addDays(today, -1);
  const since = deps.since(botId);
  if (since === undefined) return null;
  const version = labelVersion();
  const refresh = items.map(known).filter((item) => item.harm !== undefined && item.label !== version);
  const rated = items.every((item) => known(item).harm !== undefined && known(item).label === version);
  const oldest = addDays(today, -REREAD_DAYS);
  const recent = Array.from({ length: LOOK_DAYS }, (_, back) => addDays(yesterday, -back)).filter((date) => date >= dayOf(since));
  for (const date of [...new Set([...recent, ...Object.keys(state.days)])].sort().reverse()) {
    const previous = state.days[date];
    const rows = readRows(botId, date, deps);
    if (!rows) return null;
    const wrote = rows.filter(({ who }) => who === "user").length;
    await setImmediate();
    const stamp = stampOf(rows);
    await setImmediate();
    // a day from before stamps takes tonight's: a call for each would stop a bot's nights for two weeks
    if (previous && (previous.stamp ?? stamp) === stamp) {
      const asks = previous.stamp && !previous.empty && date >= oldest && refresh.some(({ born }) => born <= date);
      Object.assign(previous, { stamp, wrote });
      if (!asks) continue;
    } else if (previous && date < oldest) {
      // it may hold a use nobody looked at, and the gap only makes a line wait longer
      delete state.days[date];
      continue;
    }
    const present = items.filter((item) => known(item).born <= date);
    const use = await look(rows, rated ? present.filter((item) => !item.stays) : present, date, known, deps, present.length);
    if (!use) {
      if (previous || date === yesterday) return null;
      break;
    }
    // a line's own day says nothing about it: it was written because the day was about it
    const needed = use.needed.filter((item) => known(item).born < date);
    for (const item of needed) if (date > (known(item).used ?? "")) known(item).used = date;
    for (const [item, label] of use.labels) recordLabel(known(item), label);
    if (use.labels.size) refresh.length = 0;
    state.days[date] = use.empty ? { stamp, wrote, empty: true } : { stamp, wrote };
    save();
  }

  const starts = waitStarts(state.days, today);
  // no wait reaches back further than the longest one, counted without the gaps a clock that ran ahead leaves
  let lines = 0;
  for (const date of Object.keys(state.days).sort().reverse()) {
    if (date < oldest && lines >= LOOK_DAYS * FULL_DAY) delete state.days[date];
    else lines += Math.min(FULL_DAY, state.days[date]!.wrote ?? 0);
  }
  save();

  const plan: RestPlan = { rest: [], back: [] };
  const routine = worksBy(deps.routines(botId));
  const small = items.filter((item) => !resting.has(itemKey(item)) && !routine(item)).flatMap((item) => {
    const { born, label } = known(item);
    const used = lastOf(item);
    const why = label === version ? restWhy(item, { ...known(item), used }, starts) : null;
    return why ? [{ item, last: used > born ? used : born, rest: { kind: item.kind, id: item.id, text: item.text, why, ...(used ? { lastUsed: used } : {}) } }] : [];
  });
  const wanted = [...[...resting.values()].map(({ id }) => id), ...small.toSorted((a, b) => (a.last < b.last ? -1 : a.last > b.last ? 1 : 0)).map(({ item }) => item.id)];
  const fits = mayRest(readPicks(decisions), wanted, true);
  plan.rest = small.filter(({ item }) => fits.has(item.id)).map(({ rest }) => rest);
  const unsure = new Map<string, RestItem[]>();
  for (const item of resting.values()) {
    const { used, harm } = known(item);
    // only for a use its rest did not know of: two PCs seldom count the same days
    if (!used || used <= (item.lastUsed ?? "") || used < (starts[waitOf(item.why === "go-ahead", harm)] ?? "")) continue;
    const { undone = 0 } = item;
    const key = `${used} ${undone}`;
    if (midnight(used) < undone) unsure.set(key, [...(unsure.get(key) ?? []), item]);
    else plan.back.push({ ...item, lastUsed: used });
  }
  // the day began before the return the person undid, and a day does not say which of its lines needed these
  for (const group of unsure.values()) {
    const { undone = 0 } = group[0]!;
    const used = known(group[0]!).used!;
    const later = readRows(botId, used, deps)?.filter(({ at }) => at > undone) ?? [];
    const keys = new Set(group.map(itemKey));
    const use = later.length ? await look(later, items.filter((item) => keys.has(itemKey(item))), used, known, deps) : null;
    if (!use) continue;
    const needed = new Set(use.needed.map(itemKey));
    for (const item of group) {
      if (needed.has(itemKey(item))) plan.back.push({ ...item, lastUsed: used });
      else known(item).used = addDays(used, -1);
    }
    save();
  }
  if (plan.rest.length) {
    const candidates = new Set(plan.rest.map(itemKey));
    // the night may cross midnight, and another PC's clock may run ahead
    const rows = dayOf(deps.now?.() ?? Date.now()) === today ? readRows(botId, today, deps, Infinity) : null;
    const use = deps.generate && rows && await look(rows, items.filter((item) => candidates.has(itemKey(item))), today, known, deps);
    if (!rows || !use) plan.rest = [];
    else {
      const needed = new Set(use.needed.map(itemKey));
      plan.rest = plan.rest.filter((item) => !needed.has(itemKey(item)));
      if (!resting.size && plan.rest.length && !restSaves(decisions, deps.now?.() ?? Date.now(), new Set(plan.rest.map((item) => item.id)))) plan.rest = [];
      const read = Object.entries({ ...state.days, [today]: { stamp: stampOf(rows) } });
      plan.stands = () => read.every(([date, { stamp }]) => {
        const again = readRows(botId, date, deps, date === today ? Infinity : undefined);
        return again !== null && stampOf(again) === stamp;
      });
    }
  }
  if (!deps.signal?.aborted) await deps.forumReviewed?.(yesterday);
  return plan;
}

// A group chat may be missing here. Its return still travels with the list.
function returnDays(list: string) {
  const days = new Map<string, string>();
  for (const { at, lines, undoneAt } of parseResting(list) ?? []) {
    if (undoneAt !== undefined) continue;
    for (const line of lines) {
      if (line.back) days.set(itemKey(line), dayOf(at));
      else days.delete(itemKey(line));
    }
  }
  return days;
}

// Editing a message can leave both its position and its time unchanged.
const stampOf = (rows: ChatRow[]) => `${rows.length}:${rows.at(-1)?.at ?? 0}:${sha8(JSON.stringify(rows))}`;

function readRows(botId: string, date: string, deps: RestDeps, to = midnight(addDays(date, 1))) {
  try {
    return deps.rows(botId, midnight(date), to);
  } catch {
    return null;
  }
}

/** One day's look: nothing used on a day without chat, null when the model could not look or its answer is torn. */
async function look(rows: ChatRow[], items: UseItem[], date: string, known: (item: UseItem) => Known, deps: RestDeps, total = items.length): Promise<(DayUse & { empty?: true }) | null> {
  try {
    const text = await dayText(rows);
    const found: DayUse & { empty?: true } = { needed: [], replaced: [], labels: new Map(), ...(text ? {} : { empty: true }) };
    if (!text || !items.length) return found;
    const version = labelVersion();
    for (const [index, part] of dayParts(text).entries()) {
      const fresh = new Set(items.filter((item) => !found.labels.has(item) && (known(item).harm === undefined || known(item).label !== version)));
      let prompt = usePrompt(items, fresh, date, part);
      if (!deps.generate || deps.fits?.(prompt.length) === false) return null;
      const extra = index === 0 ? deps.forum?.(date) : undefined;
      const forum = extra && deps.fits?.(prompt.length + extra.prompt.length + 1) !== false ? extra : undefined;
      if (forum) prompt += "\n" + forum.prompt;
      let tokens = tokensOf(prompt.length);
      let use: DayUse | null;
      try {
        const output = await deps.generate(prompt, deps.signal ?? new AbortController().signal, (usage) => {
          if (usage) tokens = usage.input + usage.output;
        }, NO_CLOCK_MS);
        use = parseUse(output, items, fresh, total);
        if (use && forum && !deps.signal?.aborted) await forum.read(output);
      } finally {
        extra?.release?.();
        deps.spent?.(tokens);
      }
      if (!use) return null;
      found.needed.push(...use.needed);
      found.replaced.push(...use.replaced);
      for (const [item, label] of use.labels) found.labels.set(item, label);
    }
    return found;
  } catch {
    return null;
  }
}
