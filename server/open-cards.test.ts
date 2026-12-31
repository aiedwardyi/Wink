import { statSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

import { answerPrefix, askStates, isAskUserCard } from "../shared/open-question.ts";
import { settledAsk } from "./ask-user.ts";
import { startBootReads } from "./boot-reads.ts";
import { coldListRows } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import * as mdb from "./message-db.ts";
import { applySyncedRows, fillRowLists, messageDatabase, optionRows } from "./message-db.ts";
import { plainlyOpen } from "./open-cards.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeRows } from "./testing/remove-rows.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { chance: (part: number) => next() < part, below: (count: number) => Math.floor(next() * count) };
}

const TITLES = ["Ship it?", "Which door?", "Which door opens first?", "Lunch?"];
const OPTIONS = [[], [], ["Yes", "No"], ["No", "Later"], ["Yes"]];

/** A made-up chat: branches, edits, cards of two askers, taps, quotes, calls, webhook lines, patched and removed rows, rows stored before their parent. A `long` one has hundreds of cards, most with a question of their own. */
function madeUp(seed: number, mine?: string, long = false) {
  const { chance, below } = random(seed);
  const flat = chance(0.1);
  const rows: Message[] = [];
  const cards: Message[] = [];
  let tip: string | null = null;
  const count = long ? 1_100 + below(300) : 5 + below(60);
  const [branched, marked] = long ? [0.004, seed % 2 ? 0.05 : 0.7] : [0.12, 0.15];
  for (let i = 0; i < count; i++) {
    const id = `r${i}`;
    if (!flat && rows.length && chance(branched)) tip = chance(long ? 0 : 0.1) ? null : rows[below(rows.length)]!.id;
    const base = { id, at: i + 1, ...(flat ? {} : { parentId: tip }) };
    const card = cards.length ? cards[Math.max(0, cards.length - 1 - below(long && chance(0.3) ? cards.length : 4))]! : undefined;
    const kind = below(10);
    let row: Message;
    if (kind < 3) {
      const options = OPTIONS[below(OPTIONS.length)]!;
      row = { ...base, role: "bot", kind: "options", ...(mine && { from: { botId: chance(0.7) ? mine : "peer", name: "Ada", color: "blue" } }),
        card: { title: "Question", subtitle: long && chance(0.9) ? `Trip ${i}?` : TITLES[below(TITLES.length)]!, options, askUser: true, ...(chance(0.8) && { staysOpen: true }), ...(chance(0.1) && { requestId: "live" }),
          ...(chance(marked) && { answered: "Yes" }), ...(chance(0.15) && { dismissed: true }) } };
      cards.push(row);
    } else if (kind < 5) row = { ...base, role: "bot", kind: chance(0.5) ? "text" : "activity", text: "Yes" };
    else {
      const words = ["go on", "Yes", " No\n", "\u00a0Later ", "", "thanks"][below(6)]!;
      const link = card && chance(0.2);
      const quote = card && chance(0.2);
      row = { ...base, role: "user", kind: "text", text: quote ? `${answerPrefix(card)}${words}` : words, ...(link && { answersCard: chance(0.1) ? "" : card.id }),
        ...(chance(0.05) && { webhook: true }), ...(chance(0.05) && { stopped: true, steered: true }), ...(chance(0.05) && { from: { botId: "peer", name: "Bo", color: "red" } }),
        ...(chance(0.08) && { call: { id: "call", ...(chance(0.3) && { order: true }) } }), ...(chance(0.08) && { author: { kind: chance(0.5) ? "host" : "guest", name: "Petra" } }), ...(card && chance(0.05) && { joinedAsk: card.id }) } as Message;
    }
    rows.push(row);
    tip = id;
  }
  // the other PC's rows arrive in an order of their own
  if (!flat && chance(0.3)) for (let moves = 1 + below(3); moves; moves--) rows.splice(below(rows.length), 0, ...rows.splice(below(rows.length), 1 + below(5)));
  const patched = rows.filter((row) => !flat && row.id !== "r0" && chance(0.05)).map((row): Message =>
    row.card ? { ...row, card: { ...row.card, ...(chance(0.5) ? { answered: "No" } : { dismissed: true }) } }
      : chance(0.5) ? { ...row, parentId: `r${below(Number(row.id.slice(1)) || 1)}` } : { ...row, text: "Yes" });
  return { rows, patched, head: chance(0.7) ? tip : rows[below(rows.length)]!.id, removed: !flat && chance(0.2) ? rows[below(rows.length)]!.id : undefined };
}

function save(threadId: string, seed: number, mine?: string, long?: boolean) {
  const { rows, patched, head, removed } = madeUp(seed, mine, long);
  applySyncedRows(threadId, rows, head);
  applySyncedRows(threadId, patched);
  if (removed) removeRows(fresh(), threadId, [removed]);
}

/** What was open to the bot on the shown path, read from the whole of it. */
const shown = (store: Store, threadId: string, botId: string) => [...askStates(store.activePath(threadId))]
  .flatMap(([card, { state }]) => (state === "waiting" && (card.from?.botId ?? botId) === botId ? [card.id] : []));

/** The first search: it read every card, then the path back to the oldest one not marked closed. */
function firstSearch(store: Store, threadId: string, botId: string) {
  const maybe = new Set(optionRows(threadId).flatMap((row) => (isAskUserCard(row) && !row.card!.answered && !row.card!.dismissed && (row.from?.botId ?? botId) === botId ? [row.id] : [])));
  const rows: Message[] = [];
  const left = new Set(maybe);
  if (maybe.size) store.findLastOnPath(threadId, (row) => rows.push(row) > 0 && left.delete(row.id) && !left.size);
  return [...askStates(rows.reverse())].flatMap(([card, { state }]) => (state === "waiting" && maybe.has(card.id) ? [card.id] : []));
}

it("finds what the shown path says, and what the first search said, in 600 made-up chats", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  let open = 0, first = 0;
  const wrong: number[] = [];
  for (let seed = 1; seed <= 600; seed++) {
    const group = seed % 3 ? undefined : store.createGroup("Crew", [bot.id])!;
    if (group && seed % 2) store.patchGroup(group.id, { hosted: { roomId: `room${seed}` } });
    const threadId = group?.threadId ?? store.createTask(bot.id, "", false)!.threadId;
    save(threadId, seed, group && bot.id);
    const found = fresh().otherChatCards(bot.id, "")!.filter((card) => card.threadId === threadId).map(({ card }) => card.id);
    const right = shown(fresh(), threadId, bot.id);
    if (JSON.stringify(found) !== JSON.stringify(right)) wrong.push(seed);
    if (JSON.stringify(firstSearch(fresh(), threadId, bot.id)) !== JSON.stringify(right)) first++;
    open += right.length;
    if (group) store.deleteGroup(group.id);
    else store.deleteTask(bot.id, threadId);
  }
  expect({ wrong, first }).toEqual({ wrong: [], first: 0 });
  expect(open).toBeGreaterThan(200);
}, 120_000);

it("calls a card open from its own rows only where the whole chat does, in 600 made-up chats", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const wrong: string[] = [];
  let told = 0, open = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const { threadId } = store.createTask(bot.id, "", false)!;
    save(threadId, seed);
    const [cold, whole] = [fresh(), fresh()];
    const [rows, path] = [whole.messagesFor(threadId), whole.activePath(threadId)];
    for (const { id } of rows.filter(isAskUserCard)) {
      const waits = path.some((row) => row.id === id) && settledAsk(rows, id, path) === null;
      const plain = plainlyOpen(threadId, cold.activeLeaf(threadId), id);
      if (plain && !waits) wrong.push(`${seed} ${id}`);
      open += Number(waits);
      told += Number(plain);
    }
    expect(cold.loaded(threadId)).toBe(false);
    store.deleteTask(bot.id, threadId);
  }
  expect(wrong).toEqual([]);
  expect(told / open).toBeGreaterThan(0.8);
}, 120_000);

it("finds what the shown path says where hundreds of cards came later", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const wrong: number[] = [];
  let open = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const { threadId } = store.createTask(bot.id, "", false)!;
    save(threadId, seed, undefined, true);
    const right = shown(fresh(), threadId, bot.id);
    if (JSON.stringify(fresh().otherChatCards(bot.id, "")!.map(({ card }) => card.id)) !== JSON.stringify(right)) wrong.push(seed);
    open += right.length;
    store.deleteTask(bot.id, threadId);
  }
  expect(wrong).toEqual([]);
  expect(open).toBeGreaterThan(200);
}, 120_000);

/** A chat of `count` lines with three cards from its first days, some cards closed since, and much typed after. */
function longChat(store: Store, botId: string, count: number) {
  const { threadId } = store.createTask(botId, "", false)!;
  const card = (subtitle: string, more: object = {}): Partial<Message> => ({ role: "bot", kind: "options", card: { title: "Question", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true, ...more } });
  const special: Record<number, Partial<Message>> = {
    100: card("Ship it?"), 110: card("Which door?", { options: ["Left", "Right"] }), 120: card("Lunch?", { options: ["Soup"] }),
    130: card("Old one?", { answered: "Yes" }), 140: card("Name it?", { options: [] }), 141: { role: "user", kind: "text", text: "Orbit" },
  };
  const rows = Array.from({ length: count }, (_, i): Message => ({ id: `m${i}`, at: i + 1, parentId: i ? `m${i - 1}` : null,
    ...(special[i] ?? (i % 4 ? { role: "bot", kind: "text", text: "ok" } : { role: "user", kind: "text", text: "go on" })) } as Message));
  applySyncedRows(threadId, rows, `m${count - 1}`);
  return threadId;
}

it("takes a quote for the card above it, not for a later one of the same words", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = store.createTask(bot.id, "", false)!;
  const ask = (subtitle: string, more: object = {}) => store.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Question", subtitle, options: [], askUser: true, staysOpen: true, ...more } });
  const door = ask("Which door?", { dismissed: true });
  ask("Lunch?");
  store.appendMessage(threadId, { role: "user", kind: "text", text: `${answerPrefix(door)}Left` });
  ask("Which door?");
  expect(store.otherChatCards(bot.id, bot.threadId)!.map(({ card }) => card.card!.subtitle)).toEqual(["Lunch?", "Which door?"]);
});

it("reads a few rows for three old cards, however long the chat below them is", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const threadId = longChat(store, bot.id, 20_000);
  store.branchMessage(threadId, "m19996", "go on, please");
  const started = fresh();
  const titles = () => started.otherChatCards(bot.id, bot.threadId)!.map(({ card }) => card.card!.subtitle);
  const count = countRows();
  expect(titles()).toEqual(["Ship it?", "Which door?", "Lunch?"]);
  expect(count.rows).toBeLessThan(200);
  started.patchMessage(threadId, "m110", { card: { ...started.row(threadId, "m110")!.card!, dismissed: true } });
  started.appendMessage(threadId, { role: "user", kind: "text", text: "Soup", answersCard: "m120" });
  count.rows = 0;
  expect(titles()).toEqual(["Ship it?"]);
  expect(count.rows).toBeLessThan(200);
});

it("asks the database no more for a chat another PC's rows left in hundreds of pieces", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = store.createTask(bot.id, "", false)!;
  const titles = Array.from({ length: 10 }, (_, i) => `Trip ${i}?`);
  const rows = Array.from({ length: 2_000 }, (_, i): Message => ({ id: `m${i}`, at: i + 1, parentId: i ? `m${i - 1}` : null, role: "bot", kind: "text", text: "ok",
    ...(i < titles.length && { kind: "options", card: { title: "Question", subtitle: titles[i]!, options: ["Yes", "No"], askUser: true, staysOpen: true } }) }));
  for (let i = 100; i < rows.length - 1; i += 5) [rows[i], rows[i + 1]] = [rows[i + 1]!, rows[i]!];
  applySyncedRows(threadId, rows, "m1999");
  const count = countRows();
  expect([...mdb.stretchesUp(threadId, "m1999", 1)].length).toBeGreaterThan(500);
  const walk = count.statements;
  count.statements = 0;
  expect(store.otherChatCards(bot.id, bot.threadId)!.map(({ card }) => card.card!.subtitle)).toEqual(titles);
  expect(count.statements - walk).toBeLessThan(200);
});

it.each([[["A", "B"]], [[]]])("reads no more once hundreds of cards were asked and answered since (choices: %s)", (options) => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = store.createTask(bot.id, "", false)!;
  const rows: Message[] = [];
  const add = (row: object) => rows.push({ id: `m${rows.length}`, at: rows.length + 1, parentId: rows.at(-1)?.id ?? null, ...row } as Message);
  const ask = (subtitle: string, more: object = {}) => add({ role: "bot", kind: "options", card: { title: "Question", subtitle, options, askUser: true, staysOpen: true, ...more } });
  for (const subtitle of ["Ship it?", "Which door?", "Lunch?"]) ask(subtitle);
  for (let i = 0; i < 400; i++) {
    ask(`Trip ${i}?`, { answered: "A" });
    add({ role: "user", kind: "text", text: "A", answersCard: rows.at(-1)!.id });
  }
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const count = countRows();
  expect(store.otherChatCards(bot.id, bot.threadId)!.map(({ card }) => card.card!.subtitle)).toEqual(["Ship it?", "Which door?", "Lunch?"]);
  // the last typed lines, not noted yet, are read as they are
  expect(count.rows).toBeLessThan(20 + mdb.ASK_BATCH);
});

it("seeks every noted row by its key, never along the chat", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  longChat(store, bot.id, 2_000);
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  const asked = new Set<string>();
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    asked.add(sql);
    return prepare(sql);
  });
  expect(store.otherChatCards(bot.id, bot.threadId)).toHaveLength(3);
  const keyed = [...asked].filter((sql) => /FROM ask_rows a INDEXED BY sqlite_autoindex/.test(sql));
  expect(keyed.length).toBeGreaterThan(3);
  for (const sql of keyed) expect(String(prepare(`EXPLAIN QUERY PLAN ${sql}`).all()[0]!.detail)).toMatch(/PRIMARY KEY \(thread_id=\? AND key[=>]\?/);
});

it("reads one row more for each other chat without a card", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const base = countRows();
  store.otherChatCards(bot.id, bot.threadId);
  const alone = base.rows;
  for (let i = 0; i < 5; i++) store.appendMessage(store.createTask(bot.id, "", false)!.threadId, { role: "user", kind: "text", text: "hello" });
  base.rows = 0;
  expect(store.otherChatCards(bot.id, bot.threadId)).toEqual([]);
  expect(base.rows).toBeLessThanOrEqual(alone + 5);
});

it("says it does not know while older rows are being noted, goes on where a stop left it, and is right once all are in", async () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const threads = Array.from({ length: 60 }, (_, i) => {
    const { threadId } = store.createTask(bot.id, "", false)!;
    save(threadId, 1_000 + i);
    return threadId;
  });
  const old = store.createTask(bot.id, "", false)!.threadId;
  const ask = (subtitle: string) => store.appendMessage(old, { role: "bot", kind: "options", card: { title: "Question", subtitle, options: ["Yes"], askUser: true, staysOpen: true } });
  const [answered, replaced, deleted] = [ask("Answered meanwhile?"), ask("Taken back meanwhile?"), ask("Deleted meanwhile?")];
  ask("Old and open?");
  const steps = () => messageDatabase().prepare("SELECT thread_id, position, parent_position FROM worker_step_rows s WHERE parent IS NOT NULL AND " +
    "parent_position IS NOT (SELECT MAX(rowid) FROM messages WHERE thread_id = s.thread_id AND rowid < s.position) ORDER BY thread_id, position").all();
  const branches = steps();
  const left = () => Number(messageDatabase().prepare("SELECT last FROM ask_rows_unfilled").get()?.last ?? 0);
  const newest = Number(messageDatabase().prepare("SELECT MAX(rowid) AS last FROM messages").get()!.last);
  // as a file from before these tables has it, too big to be filled while it opens
  messageDatabase().exec("CREATE TABLE padding AS SELECT zeroblob(17000000)");
  messageDatabase().exec("DELETE FROM ask_rows; INSERT INTO ask_rows_unfilled SELECT MAX(rowid) FROM messages; DELETE FROM worker_steps; INSERT INTO jumps_unread SELECT DISTINCT thread_id FROM messages");
  expect(steps()).toEqual([]);

  vi.spyOn(console, "warn").mockImplementation(() => {});
  let read = 0;
  await fillRowLists(async (step) => {
    const found = await coldListRows(step);
    if (++read > 1) mdb.closeMessageDb();
    else {
      // all of these land between the read of the keys and their save
      expect(fresh().otherChatCards(bot.id, bot.threadId)).toBeUndefined();
      ask("Opened meanwhile?");
      fresh().patchMessage(old, answered.id, { card: { ...answered.card!, answered: "Yes" } });
      applySyncedRows(old, [{ ...store.row(old, replaced.id)!, parentId: answered.id, kind: "text", text: "taken back", card: undefined }]);
      removeRows(fresh(), old, [deleted.id]);
    }
    return found;
  });
  const stopped = left();
  expect(stopped).toBeGreaterThan(0);
  expect(stopped).toBeLessThan(newest);
  expect(fresh().otherChatCards(bot.id, bot.threadId)).toBeUndefined();

  await startBootReads({ dataDir: DATA_DIR, now: 0, askThreads: [], reportThreads: [], roomThreads: [], paneWakes: { chats: [], deviceId: "" } });
  await fillRowLists(coldListRows);
  expect(left()).toBe(0);
  expect(branches.length).toBeGreaterThan(50);
  expect(steps()).toEqual(branches);
  const cards = fresh().otherChatCards(bot.id, bot.threadId)!;
  for (const threadId of threads) expect(cards.filter((card) => card.threadId === threadId).map(({ card }) => card.id)).toEqual(shown(fresh(), threadId, bot.id));
  expect(cards.filter((card) => card.threadId === old).map(({ card }) => card.card!.subtitle)).toEqual(["Old and open?", "Opened meanwhile?"]);
});

it("saves a typed line in at most nine pages, and prepares the write once", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const db = messageDatabase();
  const type = (count: number) => { for (let i = 0; i < count; i++) store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `line ${i}` }); };
  type(1_500);
  db.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE)");
  const prepare = vi.spyOn(db, "prepare");
  type(640);
  expect(prepare.mock.calls.filter(([sql]) => sql.includes("INTO messages"))).toEqual([]);
  // a commit is one frame a page
  const frame = Number(db.prepare("PRAGMA page_size").get()!.page_size) + 24;
  expect(statSync(`${mdb.messageDbFile()}-wal`).size / frame / 640).toBeLessThan(9);
});

it("follows a renamed group and forgets a deleted chat and a left group", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const peer = store.createBot({}, { seedMessages: false });
  const group = store.createGroup("Crew", [bot.id, peer.id])!;
  const task = store.createTask(bot.id, "", false)!;
  const ask = (threadId: string, subtitle: string, botId?: string) => store.appendMessage(threadId, { role: "bot", kind: "options", ...(botId && { from: { botId, name: "Ada", color: "blue" } }),
    card: { title: "Question", subtitle, options: ["Yes"], askUser: true, staysOpen: true } });
  ask(group.threadId, "Ship it?", bot.id);
  ask(group.threadId, "Theirs?", peer.id);
  ask(task.threadId, "Lunch?");
  const open = () => store.otherChatCards(bot.id, bot.threadId)!.map(({ card, group: name }) => [card.card!.subtitle, name]);
  store.patchGroup(group.id, { name: "Opening day" });
  expect(open()).toEqual(expect.arrayContaining([["Ship it?", "Opening day"], ["Lunch?", undefined]]));
  expect(open()).toHaveLength(2);
  store.deleteTask(bot.id, task.threadId);
  expect(open()).toEqual([["Ship it?", "Opening day"]]);
  store.patchGroup(group.id, { memberIds: [peer.id] });
  expect(open()).toEqual([]);
});
