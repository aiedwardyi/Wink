import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { readContextCompaction } from "../shared/context-compaction.ts";
import { isVoiceLine } from "../shared/live-call.ts";
import { answerPrefix, answersQuestion, askStates, isAskUserCard } from "../shared/open-question.ts";
import { isConflictNotice, NOTICE_NAMES } from "../shared/sync-notice.ts";
import { askedBy, isAsk } from "./comm-pairs.ts";
import { readMessage, rowToMessage } from "./message-db.ts";
import type { Message } from "./store.ts";
import { isBotInitiated } from "./thread-sync.ts";
import { PATH_ROWS, pathHolds, storedLeaf } from "./thread-sync-path.ts";
import { visibleVersion } from "./thread-sync-v2-choices.ts";
import type { createSyncEngine } from "./thread-sync-v2-engine.ts";
import { loopFinder } from "./thread-sync-v2-loops.ts";
import type { SyncHiddenEnd, SyncLeftLines, SyncMerge, SyncMergeRow, SyncMovePage, SyncPlacement, SyncResolutions, SyncScope, SyncSplit, SyncUnseen, SyncVariant, SyncVersion } from "./thread-sync-v2.ts";
import { redactToolMessage } from "./tool-detail.ts";

const JOIN_TURNS = 3;

const packetSchema = z.object({ seq: z.number(), value: z.unknown(), baseStamp: z.string().nullable().optional() });

interface PlacedRow { parent: string | null; notice: boolean; user: boolean }
interface TimedRow extends PlacedRow { at: number; reads: boolean; card: boolean; summary: boolean }

const placed = `json_type(json, '$.parentId') IS NULL AS flat, json_extract(json, '$.parentId') AS parent, role = 'user' AS user,
  kind = 'activity' AND json_extract(json, '$.tool.name') IN (?, ?) AS notice`;

function placedRows(db: DatabaseSync, threadId: string): Map<string, TimedRow> {
  const byId = new Map<string, TimedRow>();
  let previous: string | null = null;
  // SAFETY: The projection selects a message's id, time, kind and parentId and three 0/1 flags.
  for (const row of db.prepare(`SELECT id, at, kind, ${placed} FROM messages WHERE thread_id = ? ORDER BY rowid`)
    .iterate(...NOTICE_NAMES, threadId) as Iterable<{ id: string; at: number; kind: string; parent: string | null; flat: number; notice: number; user: number }>) {
    byId.set(row.id, { parent: row.flat ? previous : row.parent, notice: row.notice === 1, user: row.user === 1,
      at: row.at, reads: row.kind !== "activity" && row.kind !== "compaction", card: row.kind === "options", summary: row.kind === "compaction" });
    previous = row.id;
  }
  return byId;
}

/** Which of `ends`, taken off the screen by the PCs, still hide a line a person wrote on this PC. A line left behind by a choice on another PC does not count. It climbs only to where the two lines meet. An end that left the screen above where `leaf` left the last one looked at, `checked`, hides what it hid then. */
export function findUnseen(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string; deviceId: string }, task: SyncScope, leaf: string | null, ends: SyncHiddenEnd[], checked: string | null = null): SyncUnseen {
  const { threadId } = task;
  const above = db.prepare(`SELECT ${placed}, (SELECT id FROM messages WHERE thread_id = m.thread_id AND rowid < m.rowid ORDER BY rowid DESC LIMIT 1) AS previous FROM messages m WHERE thread_id = ? AND id = ?`);
  let near = 20_000;
  let all: Map<string, PlacedRow> | undefined;
  const rowOf = (id: string): PlacedRow | undefined => {
    if (near-- <= 0) return (all ??= placedRows(db, threadId)).get(id);
    // SAFETY: The projection selects two nullable ids and three 0/1 flags.
    const row = above.get(...NOTICE_NAMES, threadId, id) as { parent: string | null; previous: string | null; flat: number; notice: number; user: number } | undefined;
    return row && { parent: row.flat ? row.previous : row.parent, notice: row.notice === 1, user: row.user === 1 };
  };
  /** The rows of each line below the one they share, newest first. */
  const apart = (a: string | null, b: string | null) => {
    const sides = [a, b].map((id) => ({ at: id, seen: new Set<string>() }));
    let fork: string | null = null;
    while (!fork && sides.some((side) => side.at)) {
      for (const [index, side] of sides.entries()) {
        if (!side.at || fork) continue;
        if (sides[1 - index]!.seen.has(side.at)) fork = side.at;
        const known = side.seen.has(side.at);
        side.seen.add(side.at);
        side.at = known ? null : rowOf(side.at)?.parent ?? null;
      }
    }
    const [left, right] = sides.map(({ seen }) => {
      const ids = [...seen];
      return fork ? ids.slice(0, ids.indexOf(fork)) : ids;
    });
    return { fork, left: left!, right: right! };
  };
  const since = checked === null ? undefined : apart(checked, leaf);
  const changed = new Set(since && [...since.left, since.fork]);
  const kept: SyncUnseen["ends"] = [];
  for (const { end, fresh, fork: before } of ends) {
    if (since?.fork && before !== undefined && !changed.has(before)) {
      kept.push({ end, fork: before });
      continue;
    }
    const { fork, left: branch, right: path } = apart(end, leaf);
    let lines = branch.filter((id) => {
      const row = rowOf(id)?.user ? readMessage(threadId, id) : undefined;
      return row && !isBotInitiated(row) && engine.variants(task, "row", id)[0]?.version.origin === device.deviceId;
    });
    if (!lines.length) continue;
    const shown = new Set(fork ? [...path, fork] : path);
    const from = fresh ? leftFor(db, engine, device, task, shown) : undefined;
    if (from) {
      const at = branch.indexOf(apart(from, end).fork ?? "");
      const after = new Set(branch.slice(0, at));
      if (at >= 0) lines = lines.filter((id) => after.has(id));
      if (!lines.length) continue;
    }
    const instead = path.at(-1);
    const by = (instead ? engine.variants(task, "row", instead) : engine.variants(task, "head"))[0]?.version.origin;
    kept.push({ end, fork: fork ?? undefined, line: lines[0], lines: lines.length, by });
  }
  return { ends: kept };
}

/** The end a person left on another PC for the one `shown` here. */
function leftFor(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string }, task: SyncScope, shown: ReadonlySet<string>): string | undefined {
  let head = engine.variants(task, "head")[0];
  while (head?.version.baseStamp) {
    const ref = parseStamp(head.version.baseStamp);
    const base = ref && readStoredVersion(db, task.threadId, ref.writer, ref.seq);
    const value = z.string().nullish().parse(base?.value);
    if (!base || !value) return undefined;
    if (shown.has(value)) {
      head = { writerId: ref.writer, version: base };
      continue;
    }
    const { writerId, version } = head;
    if (writerId === device.writer || movedRow(db, task.threadId, writerId, version.seq - 1)) return undefined;
    const row = readStoredVersion(db, task.threadId, writerId, version.seq - 1);
    // a late PC's first head of its own is its automatic choice
    return (row?.kind === "row" && row.rowId === version.value) || db.prepare(`SELECT 1 FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq < ?
      AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 1`).get(task.threadId, writerId, version.seq) ? value : undefined;
  }
  return undefined;
}

function baseOf(db: DatabaseSync, threadId: string, version: SyncVersion): SyncVersion | undefined {
  const ref = version.baseStamp ? parseStamp(version.baseStamp) : undefined;
  return ref && readStoredVersion(db, threadId, ref.writer, ref.seq);
}

/** The versions of a row, each with the PC that wrote it, back to the first one. */
function history(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, id: string): Array<{ writerId: string; version: SyncVersion }> {
  const versions: Array<{ writerId: string; version: SyncVersion }> = [];
  for (let item: { writerId: string; version: SyncVersion } | undefined = engine.variants(task, "row", id)[0]; item;) {
    versions.push(item);
    const version = baseOf(db, task.threadId, item.version);
    item = version && { writerId: parseStamp(item.version.baseStamp!)!.writer, version };
  }
  return versions;
}

/** Reads the place of single rows, each once: a new one is needed once rows are written. */
export function rowReader(db: DatabaseSync, threadId: string) {
  const stmt = db.prepare(`SELECT at, ${placed} FROM messages WHERE thread_id = ? AND id = ?`);
  const read = new Map<string, { parent: string | null; at: number; notice: boolean; stored: boolean }>();
  return (id: string) => {
    let row = read.get(id);
    if (!row) {
      const found = stmt.get(...NOTICE_NAMES, threadId, id);
      read.set(id, row = { parent: String(found?.parent ?? "") || null, at: Number(found?.at ?? 0), notice: Boolean(found?.notice), stored: Boolean(found) });
    }
    return row;
  };
}

/** The rows from `from` up to `id`, or undefined if the way up does not lead there. It climbs from `id` too, so it ends where the two ways meet. */
function wayTo(above: (id: string) => string | null, from: string | null, id: string): string[] | undefined {
  const way = new Set<string>();
  const over = new Set<string>();
  let top: string | null = id;
  for (let at = from; at && !way.has(at) && !over.has(at); at = above(at)) {
    way.add(at);
    if (at === id) return [...way];
    top = top && above(top);
    if (!top) continue;
    if (way.has(top)) return undefined;
    over.add(top);
  }
  return undefined;
}

/** Whether the way up from `from` leads to `id`, with the rows of `parents` on places that are not stored yet. Past `rows` stored rows it says no. */
export function leadsTo(db: DatabaseSync, threadId: string, from: string | null, id: string, parents: Record<string, string | null> = {}, rows = Infinity, row = rowReader(db, threadId)): boolean {
  return Boolean(wayTo((at) => Object.hasOwn(parents, at) ? parents[at]! : rows-- > 0 ? row(at).parent : null, from, id));
}

/** Whether every line below `id` still leads up to `from`, its old parent, with the rows of `parents` on their new places. It reads only near the row, however long the chat is. If it is so for each moved row, none is lost. */
export function staysAbove(db: DatabaseSync, threadId: string, leaf: string | null, id: string, from: string, parents: Record<string, string | null>, row: ReturnType<typeof rowReader>): boolean {
  const below = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ? LIMIT ?");
  const passed = new Set<string>();
  const open = [id];
  for (let at = open.pop(); at; at = open.pop()) {
    if (passed.has(at)) continue;
    passed.add(at);
    const children = below.all(threadId, at, PATH_ROWS).map((child) => String(child.id));
    const gone = children.filter((child) => Object.hasOwn(parents, child) && parents[child] !== at);
    open.push(...gone);
    if (children.length === PATH_ROWS) return false;
    if ((at === leaf || gone.length < children.length) && !leadsTo(db, threadId, at, from, parents, PATH_ROWS, row)) return false;
  }
  return true;
}

/** One join, by time, of every line that plain appends left off the path to `leaf`: nobody chose to leave them. It reads the whole chat once, so only the sync worker calls it. */
export function findLeftLines(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, leaf: string | null): SyncLeftLines {
  const byId = placedRows(db, task.threadId);
  const parentOf = (id: string) => {
    let parent = byId.get(id)?.parent ?? null;
    while (parent && byId.get(parent)?.notice) parent = byId.get(parent)!.parent;
    return parent;
  };
  let tip = leaf;
  while (tip && byId.get(tip)?.notice) tip = byId.get(tip)!.parent;
  const up: string[] = [];
  const shown = new Map<string, number>();
  for (let at = tip; at && byId.has(at) && !shown.has(at); at = parentOf(at)) shown.set(at, -up.push(at));
  const next = new Map<string, string>();
  for (let i = 1; i < up.length; i++) next.set(up[i]!, up[i - 1]!);
  const inner = new Set<string | null>();
  const kids = new Map<string | null, string[]>();
  for (const [id, row] of byId) {
    if (row.notice) continue;
    const parent = parentOf(id);
    inner.add(parent);
    if (row.user) kids.set(parent, [...kids.get(parent) ?? [], id]);
  }
  const nextHead = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ?
    AND json_extract(json, '$.kind') = 'head' ORDER BY seq LIMIT 1`);
  type Written = { writerId: string; version: SyncVersion; appended: boolean };
  const firsts = new Map<string, Omit<Written, "appended"> | undefined>();
  /** The first version of a row, and who wrote it. */
  const firstOf = (id: string) => {
    if (firsts.has(id)) return firsts.get(id);
    firsts.set(id, undefined);
    const item = engine.variants(task, "row", id).find(({ version }) => !version.legacy);
    if (!item) return undefined;
    let { writerId, version } = item;
    while (version.baseStamp) {
      const base = baseOf(db, task.threadId, version);
      if (!base) return undefined;
      writerId = parseStamp(version.baseStamp)!.writer;
      version = base;
    }
    if (version.legacy) return undefined;
    const first = { writerId, version };
    firsts.set(id, first);
    return first;
  };
  const creations = new Map<string, Written | undefined>();
  const written = (id: string): Written | undefined => {
    if (creations.has(id)) return creations.get(id);
    creations.set(id, undefined);
    const first = firstOf(id);
    if (!first) return undefined;
    const { writerId, version } = first;
    const row = nextHead.get(task.threadId, writerId, version.seq);
    const head = row && packetSchema.parse(JSON.parse(String(row.json)));
    const ref = head?.value === id && head.baseStamp ? parseStamp(head.baseStamp) : undefined;
    if (!ref) return undefined;
    // SAFETY: Row versions carry validated Message envelopes.
    const appended = (readStoredVersion(db, task.threadId, ref.writer, ref.seq)?.value ?? null) === ((version.value as Message).parentId ?? null);
    const found = { writerId, version, appended };
    creations.set(id, found);
    return found;
  };
  /** Whether `later` is the prompt `id`, edited or asked again. */
  const replaces = (later: string, id: string) => {
    const [old, edit] = [written(id), written(later)];
    return Boolean(old && edit && !edit.appended && versionSaw(edit.version, edit.writerId, old.writerId, old.version.seq));
  };
  // a head without its row is a version somebody picked, or an end a PC settled on by itself
  let found: Array<{ value: string; before: string; writer: string; version: SyncVersion }> | undefined;
  const picks = () => {
    if (found) return found;
    found = [];
    for (const row of db.prepare(`SELECT writer, seq, json FROM sync_v2_packets h WHERE thread = ? AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL
      AND NOT EXISTS (SELECT 1 FROM sync_v2_packets r WHERE r.thread = h.thread AND r.writer = h.writer AND r.seq = h.seq - 1
        AND json_extract(r.json, '$.kind') = 'row' AND json_extract(r.json, '$.rowId') = json_extract(h.json, '$.value'))`).iterate(task.threadId)) {
      // SAFETY: Stored head packets are validated SyncVersion JSON objects.
      const version = JSON.parse(String(row.json)) as SyncVersion;
      const [writer, before] = [String(row.writer), baseOf(db, task.threadId, version)?.value];
      if (typeof before === "string" && typeof version.value === "string" && before !== version.value
        && !movedRow(db, task.threadId, writer, Number(row.seq) - 1)) found.push({ value: version.value, before, writer, version });
    }
    return found;
  };
  const hangsBelow = (id: string, top: string) => {
    const passed = new Set<string>();
    for (let at: string | null = id; at && byId.has(at) && !shown.has(at) && !passed.has(at); at = parentOf(at)) {
      if (at === top) return true;
      passed.add(at);
    }
    return false;
  };
  const lastPick = (counts: (pick: ReturnType<typeof picks>[number]) => boolean) => picks().filter(counts)
    .reduce<ReturnType<typeof picks>[number] | undefined>((last, pick) => !last || versionSaw(pick.version, pick.writer, last.writer, last.version.seq) ? pick : last, undefined);
  /** Whether the person left the prompt `id` for `other`, another version of it: the last pick between the two counts, else the edit. */
  const gaveWay = (id: string, other: string) => {
    const edited = replaces(other, id);
    if (!edited && !replaces(id, other)) return false;
    const last = lastPick(({ value, before }) => (hangsBelow(value, other) && hangsBelow(before, id)) || (hangsBelow(value, id) && hangsBelow(before, other)));
    return last ? hangsBelow(last.value, other) : edited;
  };
  const others = (id: string) => byId.get(id)!.user ? kids.get(parentOf(id))!.filter((other) => other !== id) : [];
  /** Whether the row answers a prompt the person replaced since. */
  const answersLeft = (id: string) => {
    // SAFETY: Row versions carry validated Message envelopes.
    const asked = (written(id)?.version.value as Message | undefined)?.parentId;
    return Boolean(asked && byId.has(asked) && !shown.has(asked) && others(asked).some((other) => gaveWay(asked, other)));
  };

  const messages = new Map<string, Message>();
  const messageOf = (id: string) => {
    let message = messages.get(id);
    if (!message) messages.set(id, message = readMessage(task.threadId, id)!);
    return message;
  };
  const prompt = (id: string) => byId.get(id)!.user && isPrompt(messageOf(id));
  /** The rows without the prompts a person replaced, their answers, and what was typed by somebody who had seen them. */
  const notReplaced = (rows: string[]) => {
    const left: Array<Written | undefined> = [];
    const goes = goesWith();
    return rows.filter((id) => {
      // SAFETY: Row versions carry validated Message envelopes.
      const asked = answersLeft(id) ? (written(id)!.version.value as Message).parentId! : others(id).some((other) => gaveWay(id, other)) ? id : undefined;
      if (asked) left.push(written(asked));
      if (!left.length) return true;
      const typed = prompt(id);
      const by = typed ? written(id) : firstOf(id);
      return !goes(firstOf(id)?.writerId, Boolean(asked) || typed, Boolean(asked) || !by || left.some((row) => !row || versionSaw(by.version, by.writerId, row.writerId, row.version.seq)));
    });
  };

  let tools = 0;
  let apart = 0;
  let lines: Array<{ end: string; fork: string; rows: string[]; all: string[] }> = [];
  for (const [id, row] of byId) {
    if (row.notice || shown.has(id) || inner.has(id)) continue;
    const rows = new Set<string>();
    let at: string | null = id;
    for (; at && byId.has(at) && !shown.has(at) && !rows.has(at); at = parentOf(at)) rows.add(at);
    if (!at || !shown.has(at)) {
      apart++;
      continue;
    }
    const all = [...rows].reverse();
    const line = notReplaced(all);
    if (!line.length) continue;
    // an edit of a lost prompt takes that prompt's place at the split
    const edited = others(line[0]!).filter((other) => replaces(line[0]!, other));
    if (!written(line[0]!) || (edited.length && !edited.some((other) => !shown.has(other) && written(other)?.appended))) continue;
    if (!line.some((row) => byId.get(row)!.reads)) tools++;
    else lines.push({ end: id, fork: at, rows: line, all });
  }
  if (lines.length) {
    lines = lines.filter(({ fork, all }) => {
      const line = new Set(all);
      const beside = (id: string) => (shown.get(id) ?? -Infinity) > shown.get(fork)!;
      if (picks().some(({ value, before }) => line.has(before) && (value === fork || beside(value)))) return false;
      // left for a version that is itself off the screen by now
      const last = lastPick(({ value, before }) => line.has(value) !== line.has(before));
      return !last || line.has(z.string().parse(last.value));
    });
  }
  if (!lines.length) return { lines: 0, tools, apart };

  const older = (a: string, b: string) => {
    const [x, y] = [byId.get(a)!.at, byId.get(b)!.at];
    return x < y || (x === y && a < b);
  };
  lines.sort((a, b) => a.rows[0] === b.rows[0] ? (older(a.end, b.end) ? -1 : 1) : older(a.rows[0]!, b.rows[0]!) ? -1 : 1);
  const back = new Set<string>();
  const over = new Map<string, string>();
  function* walk(from: string, step: (id: string) => string | null | undefined) {
    const seen = new Set<string>();
    for (let id: string | null | undefined = from; id && byId.has(id) && !seen.has(id); id = step(id)) {
      seen.add(id);
      yield id;
    }
  }
  function* said(ids: Iterable<string>) {
    for (const id of ids) yield messageOf(id);
  }
  const by = (row: Message) => firstOf(row.id)?.writerId;
  const climb = (from: string) => said(walk(from, (id) => over.get(id) ?? parentOf(id)));
  for (const { fork, rows } of lines) {
    let at = fork;
    for (const [index, id] of rows.entries()) {
      if (!back.has(id)) {
        const comesFirst = (after: string) => !(prompt(after) && turnGoesOn(climb(rows[index - 1] ?? fork), said(rows.slice(index)), by))
          && (older(after, id) || (prompt(id) && turnGoesOn(climb(at), said(walk(after, (row) => next.get(row))), by)));
        for (let after = next.get(at); after && comesFirst(after); after = next.get(at)) at = after;
        const below = next.get(at);
        next.set(at, id);
        over.set(id, at);
        if (below) {
          next.set(id, below);
          over.set(below, id);
        } else tip = id;
        back.add(id);
      }
      at = id;
    }
  }
  const order: string[] = [];
  const moves = new Map<string, string | null>();
  // what stays off closes the gap where a row goes back from the middle of its line: below that row it would come back itself at the next look
  for (const [id, { notice }] of byId) {
    if (notice || shown.has(id) || back.has(id) || !back.has(parentOf(id)!)) continue;
    let above = parentOf(id);
    while (above && back.has(above)) above = parentOf(above);
    if (above && !shown.has(above) && !others(id).some((other) => back.has(other) && (replaces(other, id) || replaces(id, other)))) moves.set(id, above);
  }
  for (let id = up.at(-1); id; id = next.get(id)) {
    const above = order.at(-1);
    if (above && parentOf(id) !== above) {
      moves.set(id, above);
      // the other versions of a prompt stay beside it
      for (const other of others(id)) if (!shown.has(other) && !back.has(other) && (replaces(other, id) || replaces(id, other))) moves.set(other, above);
    }
    order.push(id);
  }

  const answers = new Map<string, string>();
  const asks = (ids: readonly string[]) => ids.filter((id) => byId.get(id)!.user || byId.get(id)!.card).map(messageOf);
  if ([...back].some((id) => byId.get(id)!.card || byId.get(id)!.user)) {
    const path = asks([...up].reverse());
    const replied = (rows: readonly Message[], saw?: (reply: Message, card: Message) => boolean) => new Map([...askStates(rows, undefined, undefined, false, saw)].flatMap(([card, state]) => state.state === "answered" && state.by ? [[state.by.id, card.id] as const] : []));
    for (const { fork, rows } of lines) {
      const line = asks(rows);
      const replies = line.filter((row) => answersQuestion(row) && row.answersCard === undefined);
      if (!replies.length) continue;
      const cards = replied([...path.filter((row) => shown.get(row.id)! <= shown.get(fork)!), ...line]);
      for (const reply of replies) answers.set(reply.id, cards.get(reply.id) ?? "");
    }
    const before = replied(path);
    const linked = () => asks(order).map((row) => answers.has(row.id) ? { ...row, answersCard: answers.get(row.id)! } : row);
    // a shown line answered none of the cards that come back, unless it quotes one
    const settled = new Set(answers.values());
    let reader: string | undefined;
    replied(linked(), (reply, row) => {
      const newest = reader !== reply.id;
      reader = reply.id;
      const { staysOpen, options, answered, dismissed } = row.card!;
      if (!back.has(row.id) || reply.text!.startsWith(answerPrefix(row))) return true;
      const claims = staysOpen && options?.length ? options.includes(reply.text!.trim()) : newest || staysOpen;
      if (claims && !answered && !dismissed && !settled.has(row.id)) answers.set(reply.id, before.get(reply.id) ?? "");
      return false;
    });
    const now = replied(linked());
    for (const [reply, card] of before) if (now.get(reply) !== card && messageOf(reply).answersCard === undefined) answers.set(reply, card);
  }

  const places = new Map(order.map((id, index) => [id, index]));
  const summaries = new Map<string, unknown>();
  // an earlier summary is not read again; the rows a later one covers stay covered
  const last = order.findLast((id) => byId.get(id)!.summary);
  // a prompt nobody answered stays out: an old "do this" must not start work today
  const unread = last ? lines.flatMap(({ rows }) => {
    const asked = rows.findLastIndex((id) => byId.get(id)!.user && !isBotInitiated(messageOf(id)));
    const answered = asked < 0 ? -1 : rows.findLastIndex((id) => {
      const row = messageOf(id);
      return row.role === "bot" && row.kind === "text" && !woken(row) && !independent(row) && replies(row);
    });
    if (asked > answered) return rows.slice(0, Math.max(0, answered)).filter(prompt);
    return rows.some((id) => byId.get(id)!.summary) ? rows.filter(prompt) : rows;
  }) : [];
  if (last && (unread.length || [...back].some((id) => byId.get(id)!.summary))) {
    const sizes = new Map(db.prepare("SELECT id, length(text) AS size FROM messages WHERE thread_id = ? AND text != '' AND kind != 'activity'").all(task.threadId).map((row) => [String(row.id), Number(row.size)]));
    const below: number[] = [];
    for (let at = order.length - 1, sum = 0; at >= 0; sum += sizes.get(order[at--]!) ?? 0) below[at] = sum;
    const covered = (id: string) => {
      const read = readContextCompaction({ value: messageOf(id).compaction });
      if (read.status !== "valid") return undefined;
      const { coveredThroughId, firstKeptId, uncoveredIds = [] } = read.value;
      const [cut, at] = [places.get(coveredThroughId), places.get(id)!];
      if (cut === undefined || cut >= at) return undefined;
      const kept = firstKeptId === null ? undefined : places.get(firstKeptId) ?? -1;
      if (kept !== undefined && (kept <= cut || kept >= at)) return undefined;
      const line = back.has(id) ? lines.find(({ rows }) => rows.includes(id)) : undefined;
      // Only the selected summary covers its branch's requests. The other summaries won't be replayed.
      const own = new Set(line?.rows);
      const missed = [...new Set([...uncoveredIds, ...line ? order.slice(places.get(line.fork)! + 1, cut).filter((row) => !back.has(row)) : [], ...unread.filter((row) => places.get(row)! < cut && !own.has(row))])];
      return { id, more: missed.length > uncoveredIds.length, value: missed.length ? { ...read.value, uncoveredIds: missed } : read.value, left: missed.reduce((sum, row) => sum + (sizes.get(row) ?? 0), below[cut]!) };
    };
    // the last one is what the next turn starts from: it carries the summary that leaves the least to read
    let best = up.reduce<ReturnType<typeof covered>>((found, id) => found ?? (byId.get(id)!.summary ? covered(id) : undefined), undefined);
    for (const id of order) {
      const own = back.has(id) && byId.get(id)!.summary ? covered(id) : undefined;
      if (own && (!best || own.left < best.left)) best = own;
    }
    if (best && (best.id !== last || back.has(last) || best.more)) summaries.set(last, best.value);
  }

  const touched = [...order.filter((id) => moves.has(id) || answers.has(id) || summaries.has(id)), ...[...moves.keys()].filter((id) => !places.has(id))];
  const rows = touched.map((id): SyncMergeRow => {
    const message = { ...messageOf(id), parentId: moves.has(id) ? moves.get(id)! : parentOf(id) };
    if (answers.has(id)) message.answersCard = answers.get(id)!;
    if (summaries.has(id)) message.compaction = summaries.get(id);
    return { message, oldParent: parentOf(id), origin: engine.variants(task, "row", id)[0]?.version.origin };
  });
  return { merge: { rows, tip: tip!, ends: lines.map(({ end }) => end) }, lines: lines.length, tools, apart };
}

/** The row a PC put elsewhere by itself in this update. */
function movedRow(db: DatabaseSync, threadId: string, writer: string, seq: number): string | undefined {
  const row = readStoredVersion(db, threadId, writer, seq);
  const ref = row?.kind === "row" && row.baseStamp ? parseStamp(row.baseStamp) : undefined;
  const base = ref && readStoredVersion(db, threadId, ref.writer, ref.seq);
  // SAFETY: Stored row packet values are validated Message envelopes.
  return base && ((row!.value as Message).parentId ?? null) !== ((base.value as Message).parentId ?? null) ? row!.rowId : undefined;
}

/** Rows of a page that would close a loop below their new `parents`, because two PCs each put the other's line below their own. They go in one line, the older row first and none before the one it was written below, so every PC finds the same. `moved` are the rows this PC has already, with their old places. */
export function breakLoops(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, parents: Record<string, string | null>, moved: ReadonlyArray<{ id: string; from: string | null }>, leaf: string | null, row = rowReader(db, task.threadId)): { moves: Array<{ id: string; from: string | null; parentId: string | null }>; end?: string } {
  const moves: Array<{ id: string; from: string | null; parentId: string | null }> = [];
  const check = new Set(moved.map(({ id }) => id));
  const checked = new Set<string>();
  for (const id of Object.keys(parents)) {
    const passed = new Set<string>();
    let at: string | null = id;
    while (at && Object.hasOwn(parents, at) && !checked.has(at) && !passed.has(at)) {
      passed.add(at);
      at = parents[at] ?? null;
    }
    if (at && passed.has(at)) check.add(at);
    for (const each of passed) checked.add(each);
  }
  if (!check.size) return { moves };
  const loops = loopFinder(db, task.threadId, row, parents);
  loops.look();
  const up = (at: string, stored = false): string | null => {
    let next: string | null | undefined = !stored && Object.hasOwn(parents, at) ? parents[at] : undefined;
    for (;;) {
      if (next === undefined) next = row(at).parent;
      if (!next || !row(next).notice) return next;
      at = next;
      next = undefined;
    }
  };
  const safe = new Set<string>();
  const ringOf = (id: string): string[] | undefined => {
    const line = new Set<string>();
    for (let at = parents[id] ?? null; at !== id; at = loops.up(at)) {
      if (!at || safe.has(at)) {
        for (const each of line) safe.add(each);
        return undefined;
      }
      if (line.has(at)) return undefined;
      line.add(at);
    }
    return [id, ...line];
  };
  let end: string | undefined;
  for (const id of check) {
    const ring = ringOf(id);
    if (!ring) continue;
    const inRing = new Set<string | null>(ring);
    const places: Array<string | null> = [];
    const others = new Map<string, Array<string | null>>();
    const made = new Map(ring.map((each) => {
      // SAFETY: Row versions carry validated Message envelopes.
      const versions = history(db, engine, task, each).map(({ version }) => version.value as Message);
      const place = versions.find(({ parentId }) => !inRing.has(parentId ?? null));
      const own = [...row(each).stored ? [up(each, true)] : [], ...place ? [place.parentId ?? null] : []];
      places.push(...own);
      others.set(each, own);
      const first = versions.at(-1) ?? readMessage(task.threadId, each);
      return [each, { id: each, at: first?.at ?? 0, parent: first?.parentId ?? null, user: first?.role === "user" }] as const;
    }));
    const order: string[] = [];
    const left = new Set(ring);
    // An edit moved beside its original must not inherit the original as a prefix.
    for (const [other, parent] of Object.entries(parents)) {
      if (!parent || !inRing.has(parent) || made.get(parent)?.user || inRing.has(other)) continue;
      const edit = history(db, engine, task, other).at(-1);
      if (!edit || edit.version.legacy || edit.version.baseStamp) continue;
      const head = readStoredVersion(db, task.threadId, edit.writerId, edit.version.seq + 1);
      if (head?.kind !== "head" || head.value !== other) continue;
      const original = baseOf(db, task.threadId, head)?.value;
      if (typeof original !== "string" || parents[original] !== parent) continue;
      const first = made.get(original);
      if (!first?.user || inRing.has(first.parent)) continue;
      const message = edit.version.value as Message;
      if (message.role === "user" && (message.parentId ?? null) === first.parent) left.delete(original);
    }
    while (left.size) {
      const free = [...left].filter((each) => !left.has(made.get(each)!.parent ?? ""));
      const next = (free.length ? free : [...left]).map((each) => made.get(each)!).reduce((a, b) => (b.at < a.at || (b.at === a.at && b.id < a.id) ? b : a)).id;
      left.delete(next);
      order.push(next);
    }
    loops.look(others);
    const outside = places.filter((place) => {
      const seen = new Set<string>();
      let at = place;
      while (at && !inRing.has(at) && !seen.has(at)) {
        seen.add(at);
        at = loops.up(at);
      }
      return !inRing.has(at);
    });
    let last = lowestPlace(db, task.threadId, undefined, outside, parents) ?? outside.find((place) => place !== null) ?? null;
    const put = (each: string, parentId: string | null) => {
      if (up(each) === parentId) return;
      parents[each] = parentId;
      moves.push({ id: each, from: row(each).parent, parentId });
    };
    for (const each of order) {
      put(each, last);
      last = each;
    }
    // what is shown below the loop stays below all of its rows
    if (!pathHolds(db, task.threadId, leaf, new Set(ring), Number.MAX_SAFE_INTEGER)) continue;
    let below: string | undefined;
    let shown = leaf;
    while (shown && !inRing.has(shown)) {
      below = shown;
      shown = up(shown, true);
    }
    if (!shown || !order.includes(shown)) continue;
    if (!below) end = last === leaf ? undefined : last ?? undefined;
    else if (!Object.hasOwn(parents, below)) put(below, last);
  }
  return { moves, end };
}

/** The line below `to` down to `end`, and the one from `id` down to `leaf`, in one line by time: another PC put `id` below `to` and knew the first line. To put it back below that line would go on forever. `parents` are places not stored yet. */
export function findSharedOrder(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, id: string, to: string, end: string, leaf: string, parents: Record<string, string | null> = {}, trial?: MoveHistory): { rows: Array<{ id: string; parentId: string }>; tip: string } | undefined {
  const row = rowReader(db, task.threadId);
  const above = (at: string) => Object.hasOwn(parents, at) ? parents[at]! : row(at).parent;
  const line = (from: string, stop: string) => wayTo(above, from, stop)?.filter((at) => !row(at).notice).reverse();
  const shown = line(end, to)?.slice(1);
  const moved = line(leaf, id);
  // SAFETY: Row versions carry validated Message envelopes.
  const by = engine.variants(task, "row", id).find(({ version }) => (version.value as Message).parentId === to);
  if (!shown || !moved || !by || shown.includes(id)) return undefined;
  // SAFETY: Row versions carry validated Message envelopes.
  const other = engine.variants(task, "row", end).find(({ writerId }) => writerId === by.writerId)?.version.value as Message | undefined;
  // The same PC can move a note to an edit and leave the answer on the original.
  if (other?.parentId && independent(other) && !line(other.parentId, to)) {
    const joined = findConcurrentMerge(db, engine, { writer: by.writerId }, task, other.parentId, [end], null, trial);
    if (joined?.tip === end) return { rows: joined.rows.map(({ message }) => ({ id: message.id, parentId: message.parentId! })), tip: leaf };
  }
  if (!shown.some((other) => {
    const first = history(db, engine, task, other).at(-1);
    return first && versionSaw(by.version, by.writerId, first.writerId, first.version.seq);
  })) return undefined;
  const rows: Array<{ id: string; parentId: string }> = [];
  let tip = to;
  for (let i = 0, j = 0; i < shown.length || j < moved.length;) {
    const [x, y] = [shown[i], moved[j]];
    const next = !y || (x && (row(x).at < row(y).at || (row(x).at === row(y).at && x < y))) ? shown[i++]! : moved[j++]!;
    let parent = above(next);
    while (parent && row(parent).notice) parent = above(parent);
    if (parent !== tip) rows.push({ id: next, parentId: tip });
    tip = next;
  }
  return { rows, tip };
}

/** The branch this PC last picked, once `main` hid it, with the reason it stays split if it can't join. It reads the whole chat, so only the sync worker calls it. */
export function findSplit(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string; deviceId: string }, task: SyncScope, main: string, own: string): SyncSplit | undefined {
  const { writer, deviceId } = device;
  const picks = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ?
    AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`).all(task.threadId, writer);
  const pick = picks.map((row) => ({ writerId: writer, version: JSON.parse(String(row.json)) })).find((item) => !engine.automatic(task, item));
  const late = !picks.length;
  const tip = pick ? z.string().nullable().parse(pick.version.value) : late ? own : null;
  if (tip !== own || tip === main) return;
  const byId = placedRows(db, task.threadId);
  // Local conflict notices never sync, so a row under one belongs to the notice's parent.
  const parentOf = (id: string): string | null | undefined => {
    let parent = byId.get(id)?.parent ?? null;
    for (let hops = 0; parent !== null && hops <= byId.size; hops++) {
      const row = byId.get(parent);
      if (!row) return undefined;
      if (!row.notice) return parent;
      parent = row.parent;
    }
    return parent === null ? null : undefined;
  };
  const chain = (leaf: string): string[] | undefined => {
    const ids = [leaf];
    for (let parent = parentOf(leaf); parent !== null; parent = parentOf(parent)) {
      if (parent === undefined || ids.length > byId.size) return undefined;
      ids.push(parent);
    }
    return byId.has(leaf) ? ids.reverse() : undefined;
  };
  const trunk = chain(main);
  const branch = chain(tip);
  if (!trunk || !branch || trunk.includes(tip)) return;
  const fork = branch.findIndex((id, i) => id !== trunk[i]);
  if (trunk[fork] === undefined && !late) return;
  const based = (version: SyncVersion) => version.baseStamp ? baseOf(db, task.threadId, version)?.value : null;
  /** The end the author of a row had on the screen when writing it. */
  const leftEnd = (id: string) => {
    const first = history(db, engine, task, id).at(-1);
    if (!first) return undefined;
    const head = db.prepare(`SELECT seq FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ?
      AND json_extract(json, '$.kind') = 'head' ORDER BY seq LIMIT 1`).get(task.threadId, first.writerId, first.version.seq);
    const created = head && readStoredVersion(db, task.threadId, first.writerId, Number(head.seq));
    return created?.value === id ? based(created) : undefined;
  };
  const read = (ids: string[]): Message[] => ids.map((id) => readMessage(task.threadId, id)!);
  // an edit by someone who had on the screen all that a person typed in this line replaced it
  const left = trunk[fork] === undefined ? -1 : branch.indexOf(z.string().catch("").parse(leftEnd(trunk[fork])));
  if (left >= fork && !read(branch.slice(left + 1)).some(isPrompt)) return;
  // rows this PC joined to the end before by itself go along to the new one, but posts alone stay with the version a person left for another
  const chosen = engine.variants(task, "head").some((item) => item.version.value === main && based(item.version) === tip);
  const joined = picks.map((row) => packetSchema.parse(JSON.parse(String(row.json)))).filter((head) => head.value === tip)
    .map((head) => movedRow(db, task.threadId, writer, head.seq - 1)).find((id) => id && !(chosen && !read(branch.slice(branch.indexOf(id))).some(isPrompt)));
  const at = Math.max(fork, joined ? branch.indexOf(joined) : 0);
  const rows = read(branch.slice(at));
  const hidden = read(trunk.slice(fork));
  const kids = new Map<string | null | undefined, string[]>();
  for (const [id, { notice }] of byId) {
    if (notice) continue;
    const parent = parentOf(id);
    const siblings = kids.get(parent);
    if (siblings) siblings.push(id);
    else kids.set(parent, [id]);
  }
  // A PC with a head of its own never shows old-format lines that come in later, so only what the first such head had seen counts as seen.
  const known = late ? new Set(db.prepare(`WITH heads AS (SELECT writer, seq, json FROM sync_v2_packets
      WHERE thread = ?1 AND writer != ?2 AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL),
    seen AS (SELECT p.writer, (SELECT MIN(CASE writer WHEN p.writer THEN seq ELSE COALESCE(json_extract(json, '$.seen."' || p.writer || '"'), 0) END) FROM heads) AS through
      FROM sync_v2_progress p WHERE thread = ?1)
    SELECT DISTINCT json_extract(json, '$.rowId') AS id FROM sync_v2_packets JOIN seen USING (writer) WHERE thread = ?1
      AND (seq <= through OR (writer != ?2 AND (through IS NULL OR json_extract(json, '$.legacy') IS NULL)))`)
    .all(task.threadId, writer).map((row) => row.id)) : undefined;
  const mine = (id: string) => {
    if (known) return !known.has(id);
    const variants = engine.variants(task, "row", id);
    return variants.length === 1 && variants[0].writerId === writer && variants[0].version.origin === deviceId;
  };
  if (late && !rows.some((row) => mine(row.id))) return;
  // An append bases its head on the new row's parent; an edit or a branch switch bases it on the old leaf.
  const appended = (id: string, parent: string | null) => {
    if (late) return !hidden.length || !db.prepare("SELECT 1 FROM sync_v2_snapshot WHERE thread = ? AND row_id = ?").get(task.threadId, hidden[0].id);
    return leftEnd(id) === parent;
  };
  const edited = rows.some((row, i) => (kids.get(row.id)?.length ?? 0) !== (i < rows.length - 1 ? 1 : 0));
  const turns = rows.filter((row) => row.role === "user" && row.kind === "text" && !isVoiceLine(row) && !row.quick).length;
  const prompts = new Set(hidden.filter((row) => row.role === "user" && row.kind === "text").map((row) => row.text?.trim()).filter(Boolean));
  const duplicate = rows.some((row) => row.role === "user" && row.kind === "text" && row.text?.trim() && prompts.has(row.text.trim()));
  const pending = rows.slice(rows.findLastIndex((row) => row.role === "user" && row.kind === "text" && !isVoiceLine(row)) + 1);
  const final = pending.slice(pending.findLastIndex((row) => row.kind === "activity") + 1)
    .some((row) => row.role === "bot" && row.kind === "text" && row.text?.trim() && !row.summarized && !isVoiceLine(row));
  const reason = !rows.every((row) => mine(row.id)) ? "another writer"
    : edited || (!joined && !appended(rows[0].id, branch[at - 1] ?? null)) ? "edit or regenerate"
    : (pick && !joined && based(pick.version) !== parentOf(tip)) || (kids.get(parentOf(rows[0].id)) ?? []).some((id) => id !== rows[0].id && mine(id)) ? "branch switch"
    : turns > JOIN_TURNS ? `${turns} user turns` : undefined;
  const lateReason = rows.some((row) => row.kind === "compaction") ? "compaction"
    : duplicate ? "duplicate user text"
    : pending.some((row) => row.role === "bot") && !final ? "unfinished bot turn" : undefined;
  const longer = branch.length > trunk.length || (branch.length === trunk.length && rows.at(-1)!.at > hidden.at(-1)!.at);
  return {
    first: { ...rows[0], parentId: main }, tip, missed: hidden.filter((row) => row.kind === "text").length, reason, lateReason,
    end: late ? longer ? tip : main : undefined,
  };
}

const fragmentPartSchema = z.object({
  kind: z.literal("fragment"),
  value: z.object({ firstSeq: z.number(), index: z.number(), count: z.number(), data: z.string() }),
});

function parseStamp(stamp: string): { seq: number; writer: string } | undefined {
  const at = stamp.indexOf(":");
  if (at <= 0) return undefined;
  const seq = Number(stamp.slice(0, at));
  return Number.isSafeInteger(seq) ? { seq, writer: stamp.slice(at + 1) } : undefined;
}

function readStoredVersion(db: DatabaseSync, threadId: string, writer: string, seq: number): SyncVersion | undefined {
  // SAFETY: sync_v2_packets.json is a NOT NULL TEXT column.
  const row = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?").get(threadId, writer, seq) as { json: string } | undefined;
  if (!row) return undefined;
  // SAFETY: Stored packets are validated before insert into sync_v2_packets.
  const parsed = JSON.parse(row.json) as SyncVersion | { kind: "fragment"; value: { firstSeq: number; index: number; count: number; data: string } };
  if (parsed.kind !== "fragment") return visibleVersion(parsed);
  const part = fragmentPartSchema.parse(parsed).value;
  // SAFETY: Selects the NOT NULL json TEXT column for each fragment in sequence order.
  const rows = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq BETWEEN ? AND ? ORDER BY seq")
    .all(threadId, writer, part.firstSeq, part.firstSeq + part.count - 1) as Array<{ json: string }>;
  if (rows.length !== part.count) return undefined;
  const bytes = Buffer.concat(rows.map((entry) => Buffer.from(fragmentPartSchema.parse(JSON.parse(entry.json)).value.data, "base64")));
  // SAFETY: Fragment payloads encode a validated SyncVersion JSON object.
  return visibleVersion(JSON.parse(bytes.toString("utf8")) as SyncVersion);
}

function mergedCompaction(row: Message, merged: ReadonlyArray<{ id: string }>, positions: ReadonlyMap<string, number>, branch: ReadonlySet<string>) {
  const parsed = readContextCompaction({ value: row.compaction });
  if (parsed.status !== "valid") return row.compaction;
  const summary = parsed.value;
  const cut = positions.get(summary.coveredThroughId);
  if (!cut) return row.compaction;
  const inserted = merged.slice(0, cut).filter(item => !branch.has(item.id)).map(item => item.id);
  if (!inserted.length) return row.compaction;
  return { ...summary, uncoveredIds: [...new Set([...(summary.uncoveredIds ?? []), ...inserted])] };
}

const before = (a: Message, b: Message) => a.at < b.at || (a.at === b.at && a.id < b.id);
const independent = (row: Message) => !row.turnLineId && !row.replySource && Boolean(row.kind === "note" || row.routineRun || row.comm || row.from || row.origin);
const isPrompt = (row: Message) => !isBotInitiated(row) && !isVoiceLine(row);
const replies = (row: Message) => isAskUserCard(row) || (row.kind === "text" && row.replySource !== "commentary");
/** A post began its turn, so it answers no prompt, unless it names one. */
const woken = (row: Message) => !row.turnLineId && (row.turnStart === "note" || row.turnStart === "alarm");
/** A bot's words from before 1.0.357: they say neither what began their turn nor which prompt it goes on with. */
const unnamed = (row: Message) => row.role === "bot" && row.kind === "text" && !row.turnStart && !row.turnLineId && !row.quick && !independent(row) && !isVoiceLine(row);
/** What came back for each "Message to @X" of a line: the two are one piece. A job handed over begins with a chip of its own: its result is a post. */
const broughtBack = (line: Message[]) => new Map([...askedBy(line)].filter(([, asked]) => isAsk(asked)));
/** What stands in a line by itself. A message to another bot is its turn's own doing. */
const postsIn = (line: Message[], back = broughtBack(line)) => line.filter((row) => independent(row) && !isAsk(row) && !back.has(row));
/** What stands below the last prompt of a replaced line and its answer has no part in: posts, and what they woke the bot for. A wake waits for the running turn, so of the turns that name no post the first to reply below a prompt that started one is its answer, also under a post, and so is all that was written right on the prompt. */
function besideAnswer(line: Message[], writtenOn: (row: Message) => string | null | undefined): Message[] {
  const last = line.findLastIndex(isPrompt);
  const rows = line.slice(last + 1);
  // a reply goes where its message is, and what a late one woke the bot for goes with it
  const goesWith = broughtBack(line);
  const posts = new Set(postsIn(line, goesWith));
  const named = new Map(rows.map((row) => [row.id, row.turnLineId ?? row.replyTurnId ?? (woken(row) ? row.id : undefined)]));
  // a tool line names no turn: it goes with the row below it that does, the last ones with the row above them
  const turns = new Map<Message, string | undefined>();
  let below = named.get(rows.findLast((row) => named.get(row.id) ?? posts.has(row))?.id ?? "");
  for (const row of rows.toReversed()) {
    const turn = named.get(row.id) ?? named.get(row.card?.replyId ?? "");
    turns.set(row, turn ?? (replies(row) ? undefined : below));
    below = turn ?? below;
  }
  const apart = new Set(rows.filter(woken).map((row) => turns.get(row)));
  for (const turn of apart) {
    const waker = rows.findIndex((row) => turns.get(row) === turn && (posts.has(row) || goesWith.has(row)));
    const message = goesWith.get(rows[waker]!);
    if (message) for (const row of rows.slice(waker)) if (turns.get(row) === turn) goesWith.set(row, message);
  }
  const own = new Set([...line.slice(0, last + 1).flatMap((row) => [row.id, row.replyTurnId]), ...rows.filter((row) => !posts.has(row) && !apart.has(turns.get(row)) && writtenOn(row) === line[last]?.id).map((row) => turns.get(row))]);
  own.delete(undefined);
  let [posted, answered] = [false, (last > 0 && !line[last]!.turnModel) || rows.some((row) => replies(row) && own.has(turns.get(row)))];
  const stands = (row: Message) => {
    if (posts.has(row)) return posted = true;
    if (isVoiceLine(row) || row.kind === "compaction") return false;
    const turn = turns.get(row);
    // 1.0.356 moves the post alone, so what it woke the bot for can stand here without it
    if (apart.has(turn)) return woken(row) ? posted = true : posted && !row.turnStart;
    // text that names no turn can't be told from the answer
    if (answered && !own.has(turn) && (turn || row.kind !== "text")) return posted;
    if (turn) own.add(turn);
    answered ||= replies(row);
    return false;
  };
  const beside = new Set<Message>();
  for (const row of rows) if (goesWith.has(row) ? beside.has(goesWith.get(row)!) : stands(row)) beside.add(row);
  return [...beside];
}
/** Whether a turn of `above`, read upwards, goes on in `below`, so that no other prompt goes between the two. A prompt is answered on the PC it was typed on (`by`), and after its answer only the same turn goes on, or what the person answers to its question card: what a note or a routine woke the bot for is its own. */
function turnGoesOn(above: Iterable<Message>, below: Iterable<Message>, by: (row: Message) => string | undefined): boolean {
  const line: Message[] = [];
  for (const row of above) {
    line.unshift(row);
    if (isPrompt(row)) break;
  }
  const cut = line.length;
  for (const row of below) {
    line.push(row);
    if (isPrompt(row)) break;
  }
  const back = broughtBack(line);
  /** Where the message to a bot stands that a row is, or brings the reply to before the words of its turn: a late reply is a post. */
  const sent = (at: number) => {
    const message = isAsk(line[at]!) ? line[at] : back.get(line[at]!);
    const from = message ? line.indexOf(message) : -1;
    return from >= 0 && line.slice(from, at).some(replies) ? -1 : from;
  };
  const beside = (at: number) => isVoiceLine(line[at]!) || (independent(line[at]!) && sent(at) < 0);
  const last = new Map<string | undefined, Message>();
  const apart = new Set<string | undefined>();
  const begun = new Set<string | undefined>();
  for (let at = cut - 1; at >= 0; at--) {
    const row = line[at]!;
    if (last.has(by(row))) continue;
    if (beside(at)) apart.add(by(row));
    else if (isPrompt(row) || replies(row)) last.set(by(row), row);
    else begun.add(by(row));
  }
  const more = new Set<string | undefined>();
  for (let at = cut; at < line.length; at++) {
    const row = line[at]!;
    const writer = by(row);
    const from = last.get(writer);
    if (isPrompt(row)) return more.size > 0 || (from !== undefined && row.answersCard === from.id);
    if (sent(at) >= 0 && sent(at) < cut) return true;
    if (from && isPrompt(from) && (!beside(at) || begun.has(writer))) return true;
    if (beside(at)) apart.add(writer);
    else if (!from) continue;
    else if (!replies(row)) {
      if (!apart.has(writer)) more.add(writer);
    } else if (from.replyTurnId && row.replyTurnId === from.replyTurnId) return true;
    else {
      last.delete(writer);
      more.delete(writer);
    }
  }
  return more.size > 0;
}

function withoutParent(message: Message): Omit<Message, "parentId"> {
  const { parentId: _parentId, ...rest } = message;
  return rest;
}

function versionSaw(version: SyncVersion, writer: string, otherWriter: string, otherSeq: number): boolean {
  return (writer === otherWriter && version.seq >= otherSeq) || (version.seen[otherWriter] ?? 0) >= otherSeq;
}

/** Tells of each row below a replaced prompt, from the top down, whether it goes away with it: `saw` is whether the PC that wrote it had the prompt. A bot's row goes as the typed one above it, but all a PC wrote before it had the prompt stays, with the rest of that turn. */
function goesWith(): (writer: string | undefined, typed: boolean, saw: boolean) => boolean {
  const apart = new Set<string | undefined>();
  let gone = true;
  return (writer, typed, saw) => {
    if (typed) {
      gone = saw;
      apart.delete(writer);
    }
    if (!saw) apart.add(writer);
    return gone && !apart.has(writer);
  };
}

/** What a run changes on its card. A row that differs in nothing else is the same card. */
function besideRun({ text: _text, routineRun, ...message }: Message) {
  return { ...withoutParent(message), runId: routineRun?.runId };
}

/** The card of a routine run that has ended, among versions of it that have not: a run never starts again. */
function endedRun(native: readonly SyncVariant[]): SyncVariant | undefined {
  // SAFETY: Frontier row values are validated Message envelopes.
  const cards = native.map((item) => ({ item, message: item.version.value as Message }));
  const ended = cards.filter(({ message }) => message.routineRun && !["queued", "running", "waiting"].includes(message.routineRun.status));
  const end = ended[0];
  if (!end || ended.length === cards.length || !cards.every(({ message }) => message.kind === "routine.run" && isDeepStrictEqual(besideRun(message), besideRun(end.message)))) return undefined;
  return ended.every(({ message }) => isDeepStrictEqual(withoutParent(message), withoutParent(end.message))) ? end.item : undefined;
}

// Older PCs wrote a failed delivery on the same card the asking PC answered.
function deliveredAnswer(native: readonly SyncVariant[]) {
  // SAFETY: Frontier row values are validated Message envelopes.
  const rows = native.map(({ version }) => ({ message: version.value as Message, origin: version.origin }));
  const answer = rows.find(({ message: { card } }) => card?.answered === "allow" || card?.answered === "deny");
  const card = answer?.message.card;
  if (!answer || !card?.requestId || !card.tool || card.routineRequest) return;
  const failed = { ...answer.message, card: { ...card, answered: "unavailable", dismissed: true } };
  if (rows.every(row => row === answer || isDeepStrictEqual(row.message, failed))) return answer;
}

/** Whether a row is kept in versions that differ in more than their place. */
export function hasTwoVersions(engine: ReturnType<typeof createSyncEngine>, task: SyncScope, id: string): boolean {
  // SAFETY: Frontier row values are validated Message envelopes.
  const [first, ...rest] = engine.variants(task, "row", id).filter((item) => !item.version.legacy).map((item) => withoutParent(item.version.value as Message));
  return rest.some((other) => !isDeepStrictEqual(other, first));
}

/** Of places on one line, the lowest: it keeps the others above the row. Every PC finds the same. Without `id` the places are known not to stand below the row. */
function lowestPlace(db: DatabaseSync, threadId: string, id: string | undefined, all: ReadonlyArray<string | null>, parents: Record<string, string | null> = {}): string | undefined {
  const places = [...new Set(all)];
  if (places.length < 2) return;
  const holds = (from: string, wanted: string) => leadsTo(db, threadId, from, wanted, parents);
  return places.find((place): place is string => place !== null && (!id || !holds(place, id)) && places.every((other) => other === place || other === null || holds(place, other)));
}

/** The place of a row with two versions that holds both. Neither version is written over. */
export function lowerPlace(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, id: string, parents: Record<string, string | null>): string | undefined {
  if (!hasTwoVersions(engine, task, id)) return;
  // SAFETY: Frontier row values are validated Message envelopes.
  return lowestPlace(db, task.threadId, id, engine.variants(task, "row", id).filter((item) => !item.version.legacy).map((item) => (item.version.value as Message).parentId ?? null), parents);
}

interface MoveHistory {
  heads: SyncVariant[];
  prior: Map<string, { role: string; parent: string | null; flat: number }>;
  picks?: StatementSync;
}

/** Try the incoming page on the worker. Only the temporary rows change, so other chats can keep writing. */
export function findAlongside(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, { changes, moved, parents }: SyncMovePage): SyncPlacement {
  const { threadId } = task;
  const rows: SyncPlacement["rows"] = [];
  let leaf = storedLeaf(db, threadId);
  let end: string | undefined;
  const aboveNotices = (id: string): string | null => {
    const visited = new Set<string>();
    let at: string | null = id;
    while (at && !visited.has(at)) {
      visited.add(at);
      const message = readMessage(threadId, at);
      if (!message || !isConflictNotice(message)) break;
      at = message.parentId ?? null;
    }
    return at;
  };
  // Choosing a head can update sync_v2_looked. Finish that write before opening the snapshot.
  const trial: MoveHistory = { heads: engine.variants(task, "head"), prior: new Map() };
  db.exec("SAVEPOINT try_page");
  try {
    db.exec(`
      CREATE TEMP TABLE trial (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT, PRIMARY KEY(thread_id, id));
      CREATE TEMP VIEW messages AS
        SELECT rowid, thread_id, id, at, role, kind, text, json FROM main.messages m
          WHERE NOT EXISTS (SELECT 1 FROM trial t WHERE t.thread_id = m.thread_id AND t.id = m.id)
        UNION ALL SELECT rowid, thread_id, id, at, role, kind, text, json FROM trial;
    `);
    let last = Number(db.prepare("SELECT MAX(rowid) AS last FROM main.messages").get()!.last ?? 0);
    const save = db.prepare(`INSERT OR REPLACE INTO trial(rowid, thread_id, id, at, role, kind, text, json)
      VALUES (COALESCE((SELECT rowid FROM messages WHERE thread_id = ?1 AND id = ?2), ?3), ?1, ?2, ?4, ?5, ?6, ?7, ?8)`);
    const put = (source: Message) => {
      const row = redactToolMessage(source);
      trial.prior.delete(row.id);
      save.run(threadId, row.id, ++last, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
    };
    for (const change of changes) {
      // SAFETY: The engine validates message rows and heads before staging them.
      if (change.kind === "row") put(change.value as Message);
      else if (change.kind === "head") leaf = change.value as string | null;
    }
    for (const { id, from } of moved) {
      const now = leaf;
      if (from === now || pathHolds(db, threadId, now, new Set([from]))) continue;
      const to = parents[id];
      const above = aboveNotices(from)!;
      // they hang below the row itself and move with it
      if (pathHolds(db, threadId, above, new Set([id]))) continue;
      let next: SyncPlacement["rows"];
      if (to && pathHolds(db, threadId, above, new Set([to]))) {
        const shared = now ? findSharedOrder(db, engine, task, id, to, above, aboveNotices(now)!, {}, trial) : undefined;
        // the shown lines already hang below the row's new parent: they stay between the two
        next = shared?.rows ?? [{ id, parentId: above }];
        if (shared && shared.tip !== now) end = shared.tip;
      } else {
        const joined = findConcurrentMerge(db, engine, { writer: engine.writerId }, task, to ?? "", [above], null, trial);
        if (!joined) continue;
        next = [...joined.rows.map(({ message }) => ({ ...message, parentId: message.parentId ?? null })), { id, parentId: joined.tip }];
      }
      for (const row of next) put({ ...readMessage(threadId, row.id)!, ...row });
      if (end !== undefined) leaf = end;
      rows.push(...next);
    }
    const shown = new Set<string>();
    for (const { from } of moved) if (pathHolds(db, threadId, leaf, new Set([from]))) shown.add(from);
    return { rows, end, leaf, shown };
  } finally {
    db.exec("ROLLBACK TO try_page; RELEASE try_page");
  }
}

export function findConflicts(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, task: SyncScope, after: number, through: number, leaf: string | null): SyncResolutions {
  const ids = new Set<string>();
  const changes = db.prepare(`SELECT row_id AS id FROM sync_v2_changes WHERE thread = ? AND conflict = 1
    AND cursor > ? AND cursor <= ? AND kind = 'row' ORDER BY cursor`);
  for (const { id } of changes.iterate(task.threadId, after, through)) if (id) ids.add(String(id));
  return findReparentConflictResolutions(db, engine, task, [...ids], leaf);
}

/** Auto-merges row frontier conflicts where one writer changed only `parentId` and the other patched only content. */
export function findReparentConflictResolutions(
  db: DatabaseSync,
  engine: ReturnType<typeof createSyncEngine>,
  task: SyncScope,
  rowIds: readonly string[],
  leaf: string | null,
): SyncResolutions {
  const resolved = new Map<string, { message: Message; origin?: string }>();
  const parents: Record<string, string | null> = {};
  let shown = leaf;
  for (const id of rowIds) {
    const native = engine.variants(task, "row", id).filter((item) => !item.version.legacy);
    if (native.length < 2) continue;
    const answer = deliveredAnswer(native);
    if (answer) {
      resolved.set(id, answer);
      continue;
    }
    const end = endedRun(native);
    const bare = end ? besideRun : withoutParent;
    const parentOnly: Array<{ item: SyncVariant; baseWriter: string; baseSeq: number; baseParent: string | null; targetParent: string | null }> = [];
    const others: SyncVariant[] = [];
    for (const item of native) {
      // SAFETY: Frontier row values are validated Message envelopes.
      const msg = item.version.value as Message;
      const targetParent = msg.parentId ?? null;
      let cur = item.version;
      let baseWriter: string | undefined;
      let baseSeq: number | undefined;
      let baseParent: string | null | undefined;
      const seen = new Set<string>();
      while (cur.baseStamp && !seen.has(cur.baseStamp)) {
        seen.add(cur.baseStamp);
        const ref = parseStamp(cur.baseStamp);
        if (!ref) break;
        const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
        if (!prior || prior.kind !== "row") break;
        // SAFETY: Stored row packet values are validated Message envelopes.
        const priorMsg = prior.value as Message;
        if (!isDeepStrictEqual(bare(msg), bare(priorMsg))) break;
        cur = prior;
        baseWriter = ref.writer;
        baseSeq = ref.seq;
        baseParent = priorMsg.parentId ?? null;
      }
      if (baseWriter !== undefined && baseSeq !== undefined && targetParent !== baseParent) {
        parentOnly.push({ item, baseWriter, baseSeq, baseParent: baseParent ?? null, targetParent });
      } else {
        others.push(item);
      }
    }
    if (!parentOnly.length) continue;
    // two PCs that each put the same row elsewhere by themselves: nobody has to choose
    if (!others.length && !end) {
      // SAFETY: Frontier row values are validated Message envelopes.
      const [first, ...rest] = parentOnly.map(({ item }) => bare(item.version.value as Message));
      if (new Set(parentOnly.map(({ targetParent }) => targetParent)).size < 2 || !rest.every((row) => isDeepStrictEqual(row, first))) continue;
    }
    // Content edits must agree on one content and keep the pre-reparent parentId from the common base.
    // SAFETY: Frontier row values are validated Message envelopes.
    const content = (end ?? others[0] ?? parentOnly[0]!.item).version;
    // SAFETY: Frontier row values are validated Message envelopes.
    const contentRef = content.value as Message;
    // SAFETY: Frontier row values are validated Message envelopes.
    const sameContent = others.every((item) => isDeepStrictEqual(bare(item.version.value as Message), bare(contentRef)));
    if (!sameContent) continue;
    const compatible = parentOnly.every((entry) =>
      others.every((content) => {
        // SAFETY: Frontier row values are validated Message envelopes.
        const contentMsg = content.version.value as Message;
        return versionSaw(content.version, content.writerId, entry.baseWriter, entry.baseSeq)
          && (contentMsg.parentId ?? null) === entry.baseParent;
      }),
    );
    if (!compatible) continue;
    // a place below the row itself would close a loop
    const free = parentOnly.filter(({ targetParent }) => !leadsTo(db, task.threadId, targetParent, id, parents));
    if (!free.length) continue;
    const lowest = lowestPlace(db, task.threadId, id, free.map(({ targetParent }) => targetParent), parents);
    const picked = free.find(({ targetParent }) => targetParent === lowest) ?? [...free].sort((a, b) => (a.item.writerId < b.item.writerId ? 1 : a.item.writerId > b.item.writerId ? -1 : b.item.version.seq - a.item.version.seq))[0]!;
    parents[id] = picked.targetParent;
    resolved.set(id, { message: { ...contentRef, parentId: picked.targetParent }, origin: content.origin });
    for (const { targetParent: to } of free) {
      const shared = to && lowest && to !== lowest && shown ? findSharedOrder(db, engine, task, id, to, lowest, shown, parents) : undefined;
      if (!shared) continue;
      for (const { id: other, parentId } of shared.rows) {
        parents[other] = parentId;
        const known = resolved.get(other) ?? { message: readMessage(task.threadId, other)!, origin: engine.variants(task, "row", other)[0]?.version.origin };
        resolved.set(other, { ...known, message: { ...known.message, parentId } });
      }
      shown = shared.tip;
      break;
    }
  }
  return { rows: [...resolved.values()], end: shown && shown !== leaf ? shown : undefined };
}

/** Deterministically merges concurrent multi-PC bot/routine branches in `(at, id)` time order, keeping intentional edit and branch-switch forks intact. */
export function findConcurrentMerge(
  db: DatabaseSync,
  engine: ReturnType<typeof createSyncEngine>,
  device: { writer: string },
  task: SyncScope,
  main: string,
  others: readonly string[],
  own: string | null,
  trial?: MoveHistory,
): SyncMerge | undefined {
  const candidates = [...new Set(others)].filter((id) => id && id !== main).sort();
  if (!candidates.length) return undefined;

  type RowEntry = { position: number; message: Message; flat: boolean; notice: boolean };
  const rowCache = new Map<string, RowEntry | null>();
  const rowStmt = db.prepare("SELECT rowid AS position, json, json_type(json, '$.parentId') IS NULL AS flat FROM messages WHERE thread_id = ? AND id = ?");
  const prevStmt = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
  const headQuery = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ?
    AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`);
  // What this PC brought from the old format is never merged by time, and another merge would hide it for good: it joins first.
  if (own && others.includes(own) && !headQuery.get(task.threadId, device.writer)) return undefined;
  const creationHeadStmt = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ?
    AND json_extract(json, '$.kind') = 'head' ORDER BY seq LIMIT 1`);
  const prevPacketStmt = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?");
  const childrenStmt = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?");
  const childIds = db.prepare("SELECT id, kind FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?");
  const rootChildrenStmt = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND json_type(json, '$.parentId') = 'null'");

  const readEntry = (id: string): RowEntry | null => {
    let cached = rowCache.get(id);
    if (cached !== undefined) return cached;
    // SAFETY: Selects rowid, stored Message JSON, and a 0/1 flag.
    const row = rowStmt.get(task.threadId, id) as { position: number; json: string; flat: number } | undefined;
    if (!row) {
      rowCache.set(id, null);
      return null;
    }
    const message = rowToMessage(row);
    cached = { position: row.position, message, flat: row.flat === 1, notice: isConflictNotice(message) };
    rowCache.set(id, cached);
    return cached;
  };

  const virtualParent = new Map<string, string | null>();
  const originalParent = new Map<string, string | null>();
  const touched = new Map<string, { message: Message; origin?: string }>();

  const rawParentOf = (id: string): string | null | undefined => {
    if (virtualParent.has(id)) return virtualParent.get(id)!;
    const entry = readEntry(id);
    if (!entry) return undefined;
    if (!entry.flat) return entry.message.parentId ?? null;
    // SAFETY: Selects id TEXT or undefined.
    const prior = prevStmt.get(task.threadId, entry.position) as { id: string } | undefined;
    return prior?.id ?? null;
  };

  const lift = (id: string | null): string | null | undefined => {
    const visited = new Set<string>();
    let cur = id;
    while (cur !== null) {
      if (visited.has(cur)) return undefined;
      visited.add(cur);
      const entry = readEntry(cur);
      if (!entry) return undefined;
      if (!entry.notice) return cur;
      const up = rawParentOf(cur);
      if (up === undefined) return undefined;
      cur = up;
    }
    return null;
  };

  const parentOf = (id: string): string | null | undefined => {
    const up = rawParentOf(id);
    return up === undefined ? undefined : lift(up);
  };

  const based = (stamp: string | null | undefined): string | null | undefined => {
    if (!stamp) return null;
    const ref = parseStamp(stamp);
    if (!ref) return undefined;
    const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
    if (!prior) return undefined;
    return z.string().nullable().parse(prior.value);
  };

  type Creation = { writer: string; version: SyncVersion };
  const creationCache = new Map<string, Creation | null>();
  const creationOf = (id: string): Creation | null => {
    if (creationCache.has(id)) return creationCache.get(id)!;
    const native = engine.variants(task, "row", id).filter((item) => !item.version.legacy);
    if (!native.length) {
      creationCache.set(id, null);
      return null;
    }
    let curWriter = native[0]!.writerId;
    let cur = native[0]!.version;
    const seen = new Set<string>();
    while (cur.baseStamp) {
      if (seen.has(cur.baseStamp)) {
        creationCache.set(id, null);
        return null;
      }
      seen.add(cur.baseStamp);
      const ref = parseStamp(cur.baseStamp);
      if (!ref) {
        creationCache.set(id, null);
        return null;
      }
      const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
      if (!prior) {
        creationCache.set(id, null);
        return null;
      }
      curWriter = ref.writer;
      cur = prior;
    }
    const found = cur.legacy ? null : { writer: curWriter, version: cur };
    creationCache.set(id, found);
    return found;
  };

  // SAFETY: creationOf follows the base stamps of validated row versions.
  const initialRow = (created: Creation) => created.version.value as Message;
  const creationHead = (created: Creation) => {
    const row = creationHeadStmt.get(task.threadId, created.writer, created.version.seq);
    const head = row && packetSchema.parse(JSON.parse(String(row.json)));
    return head?.value === created.version.rowId ? head : undefined;
  };

  /** Whether a typed line its PC had seen stands beside this one, so it can be an edit of that. */
  const besideTyped = ({ writer, version }: Creation): boolean => {
    const parents = new Set([rawParentOf(version.rowId), parentOf(version.rowId)]);
    // SAFETY: Both statements select the messages.json TEXT column.
    const beside = [...parents].flatMap((parent) => (parent ? childrenStmt.all(task.threadId, parent) : rootChildrenStmt.all(task.threadId)) as Array<{ json: string }>).map(rowToMessage);
    return beside.some((row) => {
      if (row.id === version.rowId || row.role !== "user" || row.kind !== "text") return false;
      const created = creationOf(row.id);
      return !created || versionSaw(version, writer, created.writer, created.version.seq);
    });
  };

  /** Where a row stood for the PC that wrote `by`. */
  const parentFor = ({ writer, version }: Creation, id: string, first: Creation): string | null => {
    const item = history(db, engine, task, id).find((item) => !item.version.legacy && versionSaw(version, writer, item.writerId, item.version.seq));
    // SAFETY: Row versions carry validated Message envelopes.
    return (item ? item.version.value as Message : initialRow(first)).parentId ?? null;
  };

  // An edit replaces the prompt on its creation head's old path, even if that prompt has since moved.
  const originalAppend = (row: Message, until?: string): Creation | undefined => {
    const visited = new Set<string>();
    let created = creationOf(row.id);
    while (created && !visited.has(created.version.rowId)) {
      if (created.version.rowId === until) return created;
      visited.add(created.version.rowId);
      const head = creationHead(created);
      if (!head) return;
      const parent = initialRow(created).parentId ?? null;
      let id = based(head.baseStamp);
      if (id === parent || row.role !== "user" || row.kind !== "text") return created;
      let replaced: Creation | null = null;
      while (id && !visited.has(id)) {
        const previous = creationOf(id);
        if (!previous || !versionSaw(created.version, created.writer, previous.writer, previous.version.seq)) break;
        const message = initialRow(previous);
        const above = parentFor(created, id, previous);
        if (above === parent) {
          if (message.role === "user" && message.kind === "text") replaced = previous;
          break;
        }
        visited.add(id);
        id = above;
      }
      // no typed line to edit there: the end had fallen back, and nobody chose that
      if (!replaced) return besideTyped(created) ? undefined : created;
      created = replaced;
    }
  };

  /** Whether 1.0.352 or older wrote it below an end that had fallen back: its head then stands on the newest end of its own. */
  const slipped = (created: Creation): boolean => {
    const base = creationHead(created)?.baseStamp;
    return Boolean(base) && parseStamp(base!)?.writer === created.writer && based(base) !== (initialRow(created).parentId ?? null);
  };

  const concurrentCreations = (a: { writer: string; version: SyncVersion }, b: { writer: string; version: SyncVersion }): boolean =>
    a.writer !== b.writer
    && !versionSaw(a.version, a.writer, b.writer, b.version.seq)
    && !versionSaw(b.version, b.writer, a.writer, a.version.seq);

  const frontierHeads = (trial?.heads ?? engine.variants(task, "head")).filter((item) => !item.version.legacy);
  const writerForHead = (headId: string): string | undefined => {
    const match = frontierHeads.find((item) => item.version.value === headId);
    if (match) return match.writerId;
    if (headId === own) return device.writer;
    return creationOf(headId)?.writer;
  };

  const lastHead = (writer: string): SyncVersion["value"] | undefined => {
    // SAFETY: Selects sync_v2_packets.json TEXT rows for head packets.
    const last = headQuery.get(task.threadId, writer) as { json: string } | undefined;
    // SAFETY: Stored head packets are validated SyncVersion JSON objects.
    return last && (JSON.parse(last.json) as SyncVersion).value;
  };

  const isAncestor = (ancestor: string, descendant: string): boolean => {
    const fast = pathHolds(db, task.threadId, descendant, new Set([ancestor]));
    if (fast !== undefined) return fast;
    const visited = new Set<string>();
    for (let cur: string | null | undefined = descendant; cur && !visited.has(cur); cur = parentOf(cur)) {
      if (cur === ancestor) return true;
      visited.add(cur);
    }
    return false;
  };

  const isManualSwitch = (headId: string, chainSet: ReadonlySet<string>, otherSet: ReadonlySet<string>, fork: string | null): boolean => {
    const headWriter = writerForHead(headId);
    if (!headWriter) return true;
    // SAFETY: Selects sync_v2_packets.json TEXT rows for head packets.
    const picks = headQuery.all(task.threadId, headWriter) as Array<{ json: string }>;
    // SAFETY: Stored head packets are validated SyncVersion JSON objects.
    const pick = picks.map((row) => ({ writerId: headWriter, version: JSON.parse(row.json) as SyncVersion })).find((item) => !engine.automatic(task, item));
    if (!pick || pick.version.value !== headId) return false;
    const baseHead = based(pick.version.baseStamp);
    if (baseHead === null || baseHead === undefined) return false;
    if (chainSet.has(baseHead) || isAncestor(baseHead, headId)) return false;
    // From one version to another within its own line, a PC chose nothing about the other line.
    const climbed = new Set<string>();
    let from: string | null | undefined = baseHead;
    while (from && !chainSet.has(from) && !otherSet.has(from) && !climbed.has(from)) {
      climbed.add(from);
      from = parentOf(from);
    }
    if (from && (from === fork || !otherSet.has(from))) return false;
    // A head-only commit jumping off-chain is setActiveLeaf; a row-paired commit below a concurrent fork is an edit inside that branch.
    // SAFETY: Selects sync_v2_packets.json TEXT or undefined.
    const priorRow = prevPacketStmt.get(task.threadId, headWriter, pick.version.seq - 1) as { json: string } | undefined;
    // SAFETY: Stored packets are validated JSON objects with kind and rowId fields.
    const pairedRow = priorRow ? JSON.parse(priorRow.json) as { kind?: string; rowId?: string } : undefined;
    return !(pairedRow?.kind === "row" && (pairedRow.rowId === headId || movedRow(db, task.threadId, headWriter, pick.version.seq - 1)));
  };

  /** Whether someone switched between the two lines: rows written below a pick hide it from isManualSwitch. */
  const picked = (a: ReadonlySet<string>, b: ReadonlySet<string>, fork: string | null, edit?: Creation): boolean => {
    const ids = JSON.stringify([...a, ...b]);
    if (trial && !trial.picks) {
      db.prepare(`CREATE TEMP TABLE picks AS SELECT writer, seq, json, json_extract(json, '$.value') AS id
        FROM sync_v2_packets WHERE thread = ? AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL`).run(task.threadId);
      db.exec("CREATE INDEX picks_by_id ON picks(id)");
      trial.picks = db.prepare("SELECT writer, seq, json FROM picks WHERE id IN (SELECT value FROM json_each(?))");
    }
    const matches = trial?.picks?.iterate(ids) ?? db.prepare(`SELECT writer, seq, json FROM sync_v2_packets WHERE thread = ? AND json_extract(json, '$.kind') = 'head'
      AND json_extract(json, '$.legacy') IS NULL AND json_extract(json, '$.value') IN (SELECT value FROM json_each(?))`).iterate(task.threadId, ids);
    for (const row of matches) {
      // SAFETY: Stored head packets are validated SyncVersion JSON objects.
      const version = JSON.parse(String(row.json)) as SyncVersion & { value: string };
      const { value, baseStamp } = version;
      const before = based(baseStamp);
      const writer = String(row.writer);
      // the rows it left can have moved since: who had seen the edit and put the line above it back chose that
      const back = edit && value !== fork && a.has(value) && versionSaw(version, writer, edit.writer, edit.version.seq) && before !== value;
      if (!before || before === fork || !(back || (value === fork ? a.has(before) || b.has(before) : (a.has(value) ? b : a).has(before)))) continue;
      const paired = readStoredVersion(db, task.threadId, writer, Number(row.seq) - 1);
      if (!(paired?.kind === "row" && paired.rowId === value) && !movedRow(db, task.threadId, writer, Number(row.seq) - 1)) return true;
    }
    return false;
  };

  const originOf = (id: string): string | undefined => engine.variants(task, "row", id)[0]?.version.origin;

  const move = (row: Message, parent: string | null, answersCard = row.answersCard, compaction = row.compaction) => {
    const old = parentOf(row.id);
    if (old === undefined || (old === parent && answersCard === row.answersCard && compaction === row.compaction)) return;
    if (!originalParent.has(row.id)) originalParent.set(row.id, old);
    virtualParent.set(row.id, parent);
    const message = { ...row, parentId: parent };
    if (answersCard !== undefined) message.answersCard = answersCard;
    if (compaction !== undefined) message.compaction = compaction;
    touched.set(row.id, { message, origin: originOf(row.id) });
  };

  /** The edited or retried versions of `row` that hang on `parent` beside it. */
  function* versionsBeside(row: Message, parent: string | null): Generator<Message> {
    const createdRow = creationOf(row.id);
    if (!createdRow) return;
    // A version written on this PC can hang under a notice of its own below that parent.
    const parents = new Set([parent]);
    for (const at of parents) {
      // SAFETY: Both statements select the messages.json TEXT column.
      const rawSiblings = (at === null ? rootChildrenStmt.all(task.threadId) : childrenStmt.all(task.threadId, at)) as Array<{ json: string }>;
      for (const sibRow of rawSiblings) {
        const sib = rowToMessage(sibRow);
        if (isConflictNotice(sib)) {
          parents.add(sib.id);
          continue;
        }
        if (sib.id === row.id || sib.role !== row.role || parentOf(sib.id) !== parent) continue;
        const createdSib = creationOf(sib.id);
        if (!createdSib || concurrentCreations(createdRow, createdSib)) continue;
        // A writer can see the earlier row before its head and still append to the previous end.
        const later = versionSaw(createdRow.version, createdRow.writer, createdSib.writer, createdSib.version.seq) ? createdRow : createdSib;
        const head = creationHead(later);
        if (head && based(head.baseStamp) === (initialRow(later).parentId ?? null)) continue;
        yield sib;
      }
    }
  }

  const findFork = (headA: string, headB: string) => {
    const chainA: string[] = [];
    const chainB: string[] = [];
    const indexA = new Map<string, number>();
    const indexB = new Map<string, number>();
    let curA: string | null = headA;
    let curB: string | null = headB;
    let fork: string | null = null;
    while (curA !== null || curB !== null) {
      if (curA !== null) {
        if (indexB.has(curA)) { fork = curA; break; }
        if (indexA.has(curA)) return undefined;
        indexA.set(curA, chainA.length);
        chainA.push(curA);
        const up = parentOf(curA);
        if (up === undefined) return undefined;
        curA = up;
      }
      if (curB !== null) {
        if (indexA.has(curB)) { fork = curB; break; }
        if (indexB.has(curB)) return undefined;
        indexB.set(curB, chainB.length);
        chainB.push(curB);
        const up = parentOf(curB);
        if (up === undefined) return undefined;
        curB = up;
      }
    }
    const idsA = (fork === null ? chainA : chainA.slice(0, indexA.get(fork))).reverse();
    const idsB = (fork === null ? chainB : chainB.slice(0, indexB.get(fork))).reverse();
    const setA = new Set(idsA);
    const setB = new Set(idsB);
    if (fork !== null) {
      setA.add(fork);
      setB.add(fork);
    }
    return {
      fork,
      branchA: idsA.map((id) => touched.get(id)?.message ?? readEntry(id)!.message),
      branchB: idsB.map((id) => touched.get(id)?.message ?? readEntry(id)!.message),
      setA,
      setB,
    };
  };

  /** Two lines below `fork` in one, by time, with each prompt and its answer in one piece. */
  const byTurns = (a: Message[], b: Message[], fork: string | null): Message[] => {
    function* above(line: Message[], at: number) {
      while (at > 0) yield line[--at]!;
      const seen = new Set<string>();
      for (let id = fork; id && !seen.has(id); id = parentOf(id) ?? null) {
        const row = touched.get(id)?.message ?? readEntry(id)?.message;
        if (!row) return;
        seen.add(id);
        yield row;
      }
    }
    function* below(line: Message[], at: number) {
      while (at < line.length) yield line[at++]!;
    }
    const goesOn = (line: Message[], at: number) => turnGoesOn(above(line, at), below(line, at), (row) => creationOf(row.id)?.writer);
    // A tool step can be megabytes. Only a user row can be the prompt above the fork.
    const prior = db.prepare(`SELECT role, json_extract(json, '$.parentId') AS parent, json_type(json, '$.parentId') IS NULL AS flat
      FROM messages WHERE thread_id = ? AND id = ?`);
    const seen = new Set<string>();
    let top: Message | undefined;
    for (let id = fork; id && !seen.has(id);) {
      seen.add(id);
      // SAFETY: Columns select the role, nullable parent id and a missing-field flag.
      const row = trial?.prior.get(id) ?? prior.get(task.threadId, id) as { role: string; parent: string | null; flat: number } | undefined;
      if (!row) break;
      trial?.prior.set(id, row);
      if (row.role === "user") {
        const entry = readEntry(id);
        if (entry && !entry.notice && isPrompt(entry.message)) {
          top = entry.message;
          break;
        }
      }
      id = row.flat || virtualParent.has(id) ? rawParentOf(id) ?? null : row.parent;
    }
    const asked = { a: top, b: top };
    /** Whether `row` waits for the turn that goes on in the other line: a prompt does, and what is older than the question there. */
    const waits = (row: Message, question: Message | undefined, line: Message[], at: number) => (isPrompt(row) || Boolean(question && before(row, question))) && goesOn(line, at);
    const merged: Message[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const [x, y] = [a[i]!, b[j]!];
      const waitsForA = waits(y, asked.a, a, i);
      const first = waitsForA === waits(x, asked.b, b, j) ? before(x, y) : waitsForA;
      if (first && isPrompt(x)) asked.a = x;
      if (!first && isPrompt(y)) asked.b = y;
      merged.push(first ? a[i++]! : b[j++]!);
    }
    return [...merged, ...a.slice(i), ...b.slice(j)];
  };

  let currentTip = lift(main);
  if (!currentTip) return undefined;
  let mergedAny = false;
  const ends = [main];
  const onPath = new Set<string>();

  // an end further up another one's line comes after it: joined first, it leaves the rest of that line without its question
  const inner = new Set(candidates.filter((id) => candidates.some((end) => end !== id && isAncestor(id, end))));
  candidates.sort((a, b) => Number(inner.has(a)) - Number(inner.has(b)));
  for (const rawOther of candidates) {
    const other = lift(rawOther);
    const split: ReturnType<typeof findFork> = other && other !== currentTip ? findFork(currentTip, other) : undefined;
    if (other && (other === currentTip || split?.branchB.length === 0)) ends.push(rawOther);
    if (!other || !split || !split.branchB.length) continue;
    if (!split.branchA.length) {
      // The other end stands further down the same line and shows both. A pick never stops above it: it goes to the newest end of a version.
      currentTip = other;
      ends.push(rawOther);
      continue;
    }
    const firstA: Message = split.branchA[0]!;
    const firstB: Message = split.branchB[0]!;
    const separateAnswers = firstA.answersCard && firstB.answersCard && firstA.answersCard !== firstB.answersCard;
    const createdA = originalAppend(firstA);
    const createdB = originalAppend(firstB);
    if (!createdA || !createdB) continue;
    const appends = createdA.version.rowId === firstA.id && createdB.version.rowId === firstB.id;
    // two lines one PC wrote in turn are no two answers to one question
    const inTurn = appends && createdA.writer === createdB.writer;
    const bothTyped = !isBotInitiated(firstA) && !isBotInitiated(firstB) && !separateAnswers && !inTurn;
    if (bothTyped && createdA.version.rowId === createdB.version.rowId) {
      // A bot wrote below the original while its author corrected it on another PC.
      // Of corrections made in a row, each replaces the one before it.
      const replaced = [originalAppend(firstA, firstB.id), originalAppend(firstB, firstA.id)].find((created) => created && [firstA.id, firstB.id].includes(created.version.rowId));
      if (!replaced) continue;
      const original = replaced.version.rowId;
      const edited: Message[] = original === firstA.id ? split.branchB : split.branchA;
      const tail = (original === firstA.id ? split.branchA : split.branchB).slice(1);
      const edit = creationOf(edited[0]!.id);
      // a question whose author had not seen the original was joined below it: it keeps its place in the chat, with its answer
      const goes = goesWith();
      const stay = tail.filter((row) => {
        const added = creationOf(row.id);
        return !goes(added?.writer, !isBotInitiated(row), !added || versionSaw(added.version, added.writer, replaced.writer, replaced.version.seq));
      });
      // Comparing two parents of a moved answer must not switch it back onto the edit.
      if (original === firstA.id && !frontierHeads.some(({ version }) => version.value === main) && !postsIn(tail).length && !stay.length) continue;
      const [line, beside] = original === firstA.id ? [split.setA, split.setB] : [split.setB, split.setA];
      if (!edit || !tail.length || picked(line, beside, split.fork, original === createdA.version.rowId ? undefined : edit)) continue;
      // a later question goes with the original only once the author of the edit had seen the end of all of it
      if (!stay.some(isPrompt) && (stay.length || !postsIn(tail).length) && ![...edited, ...tail].some(isAskUserCard)) {
        const asked = tail.findIndex(isPrompt);
        const unseen = tail.findIndex((row, at) => {
          const added = asked >= 0 && at >= asked ? creationOf(row.id) : null;
          const head = added && creationHead(added);
          return head && !versionSaw(edit.version, edit.writer, added.writer, head.seq);
        });
        if (unseen >= 0) stay.push(...tail.slice(tail.findLastIndex((row, at) => at <= unseen && isPrompt(row))));
      }
      // the author of the edit can have seen the start of an answer that went on
      const late = tail.every((row) => isBotInitiated(row) || isVoiceLine(row)) && tail.some((row) => {
        const added = creationOf(row.id);
        return added && concurrentCreations(edit, added);
      });
      // or have had all on the screen that a person typed below it
      const left = [original, ...tail.map((row) => row.id)].indexOf(based(creationHead(edit)?.baseStamp) ?? "");
      const writtenOn = (row: Message) => { const added = creationOf(row.id); return added && initialRow(added).parentId; };
      // words that name nothing can be the answer or what a post woke the bot for: their line stays whole, as 1.0.356 left it
      if (tail.slice(tail.findLastIndex(isPrompt) + 1).some(unnamed)) stay.push(...late ? tail.filter(independent) : []);
      else if (late || (left >= 0 && !tail.slice(left).some(isPrompt))) stay.push(...besideAnswer([initialRow(replaced), ...tail], writtenOn));
      if (!late && !stay.length) continue;
      const lines = new Set([...split.setA, ...split.setB]);
      const moveVersions = (row: Message, parent: string | null) => {
        const old = parentOf(row.id) ?? null;
        move(row, parent);
        if (old !== parent) for (const sib of versionsBeside(row, old)) if (!lines.has(sib.id)) move(sib, parent);
      };
      let kept = original;
      for (const row of tail) if (!stay.includes(row)) {
        moveVersions(row, kept);
        kept = row.id;
      }
      currentTip = edited[0]!.id;
      for (const row of byTurns(edited.slice(1), tail.filter((row) => stay.includes(row)), currentTip)) {
        moveVersions(row, currentTip);
        currentTip = row.id;
      }
      ends.push(rawOther);
      mergedAny = true;
      continue;
    }
    if ((!mergedAny && isManualSwitch(currentTip, split.setA, split.setB, split.fork)) || isManualSwitch(other, split.setB, split.setA, split.fork)) continue;
    const lateEdit: Message | undefined = split.setB.has(createdA.version.rowId) ? firstA : split.setA.has(createdB.version.rowId) ? firstB : undefined;
    if (lateEdit) {
      const source = lateEdit === firstA ? createdA : createdB;
      const parent = parentOf(source.version.rowId);
      if (parent && parent !== split.fork && !isAncestor(lateEdit.id, parent)) {
        move(lateEdit, parent);
        // the other end may be this PC's own, which its next head replaces: join the two now
        candidates.push(lateEdit === firstA ? rawOther : currentTip);
        currentTip = lateEdit === firstA ? currentTip : other;
        mergedAny = true;
      }
      continue;
    }
    if ((!appends && !concurrentCreations(createdA, createdB)) || picked(split.setA, split.setB, split.fork)) continue;

    const answers = new Map<string, string>();
    if (split.branchA.some(isAskUserCard) || split.branchB.some(isAskUserCard)) {
      let prefix: Message[] | undefined;
      for (const branch of [split.branchA, split.branchB]) {
        const replies = branch.filter((row) => answersQuestion(row) && row.answersCard === undefined);
        if (!replies.length) continue;
        for (const reply of replies) answers.set(reply.id, "");
        if (!prefix) {
          prefix = [];
          const visited = new Set<string>();
          for (let id = split.fork; id && !visited.has(id); id = parentOf(id) ?? null) {
            visited.add(id);
            prefix.push(touched.get(id)?.message ?? readEntry(id)!.message);
          }
          prefix.reverse();
        }
        const saw = (reply: Message, card: Message) => {
          const sent = creationOf(reply.id);
          const asked = creationOf(card.id);
          return !sent || !asked || versionSaw(sent.version, sent.writer, asked.writer, asked.version.seq);
        };
        for (const [card, state] of askStates([...prefix, ...branch], undefined, undefined, false, saw)) {
          if (state.state === "answered" && state.by) answers.set(state.by.id, card.id);
        }
      }
    }

    const merged: Message[] = [];
    // An earlier version puts its own last line behind one that had seen it, also before it reads this join: any other order closes a loop there.
    const waits = (seen: Creation, line: Message[], by: Creation) => {
      const end = !slipped(by) && versionSaw(by.version, by.writer, seen.writer, seen.version.seq) ? lastHead(seen.writer) : undefined;
      return line.some((row) => row.id === end);
    };
    if (waits(createdA, split.branchA, createdB)) merged.push(...split.branchB.splice(0));
    else if (waits(createdB, split.branchB, createdA)) merged.push(...split.branchA.splice(0));
    merged.push(...byTurns(split.branchA, split.branchB, split.fork));

    const positions = new Map(merged.map((row, index) => [row.id, index]));
    const compactionAt = (row: Message, index: number) => row.kind === "compaction"
      ? mergedCompaction(row, merged, positions, split.setA.has(merged[index]!.id) ? split.setA : split.setB)
      : row.compaction;
    for (let k = 0; k < merged.length; k++) {
      const row = merged[k]!;
      const expected = k === 0 ? split.fork : merged[k - 1]!.id;
      const currentParent = parentOf(row.id);
      move(row, expected, answers.get(row.id), compactionAt(row, k));
      if (touched.has(row.id)) onPath.add(row.id);
      if (currentParent === undefined || currentParent === expected) continue;

      // Keep intentional edit/retry siblings sharing the same parentId so version switching stays intact.
      for (const sib of versionsBeside(row, currentParent)) {
        if (positions.has(sib.id)) continue;
        move(sib, expected, sib.answersCard, compactionAt(sib, k));
        positions.set(sib.id, k);
      }
    }
    // An inactive edit inherits the merged prefix up to the point where it branches off.
    for (const [parent, index] of positions) {
      for (const child of childIds.iterate(task.threadId, parent)) {
        const id = String(child.id);
        if (positions.has(id)) continue;
        positions.set(id, index);
        if (child.kind !== "compaction") continue;
        const row = touched.get(id)?.message ?? readEntry(id)!.message;
        // the other PCs know its parent without this PC's notices
        move(row, lift(parent) ?? null, row.answersCard, compactionAt(row, index));
      }
    }
    currentTip = merged.at(-1)!.id;
    ends.push(rawOther);
    mergedAny = true;
  }

  if (!mergedAny && currentTip === lift(main)) return undefined;
  // From the top down: a PC that has only some of them still shows every line of its own.
  const down: string[] = [];
  let waiting = onPath.size;
  for (let id: string | null | undefined = currentTip; id && waiting; id = parentOf(id)) {
    if (!onPath.has(id)) continue;
    down.push(id);
    waiting--;
  }
  const rows: SyncMergeRow[] = [];
  for (const id of new Set([...down.reverse(), ...touched.keys()])) {
    const entry = touched.get(id)!;
    const oldParent = originalParent.get(id) ?? null;
    const original = readEntry(id)!.message;
    if ((entry.message.parentId ?? null) === oldParent && entry.message.answersCard === original.answersCard && entry.message.compaction === original.compaction) continue;
    rows.push({ message: entry.message, oldParent, origin: entry.origin });
  }
  if (!rows.length && currentTip === main) return undefined;
  return { rows, tip: currentTip, ends };
}
