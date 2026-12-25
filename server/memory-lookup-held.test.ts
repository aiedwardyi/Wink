import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { buildRecallIndex, createMemoryLookup, RECALL_HEADER } from "./memory-lookup.ts";
import { backNow, pickMark, renderResting, RESTING_FILE, type RestLine, type RestNight } from "./note-rest.ts";
import { applyPicks, currentOnly, currentPicks, PICKS_FILE, type PickEntry } from "./picks.ts";
import { clean, words } from "./recall-row.ts";
import { createRestBack } from "./rest-back.ts";
import { ensureWorkspace, picksPrompt, readMemoryTopic, restingNow, returnedSince, workspaceDir } from "./workspace.ts";

const LIVES = Number(process.env.LOOKUP_LIVES ?? 35);
const STATES = ["awake", "running", "resting", "told", "returning", "changed since", "changed awake"] as const;
const DAY = 24 * 60 * 60_000;
const START = Date.now() - 60 * DAY;
const SHELVES = Array.from({ length: 36 }, (_, n) => ({ kind: "pick" as const, key: `shelf row ${n}`, picked: `${"plain oak boards along the wall with a narrow lip and a round edge ".repeat(8)}number ${n}`, said: "", at: START - (n + 1) * 60_000 }));

function dice(seed: number) {
  let state = seed * 2_654_435_761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return (below: number) => Math.floor(next() * below);
}

async function live(seed: number) {
  const roll = dice(seed + 1);
  const of = (letters: string) => letters[roll(letters.length)]!;
  const word = seed % 2
    ? () => Array.from({ length: 2 + roll(2) }, () => of("바노다로무버소자초코터파호구니두루모카타포")).join("")
    : () => Array.from({ length: 2 + roll(3) }, () => of("bdfgklmnprstvz") + of("aeiou")).join("") + of("bdgkmnprt") + "z";
  const phrase = (length: number) => {
    let text = word();
    while (text.length < length) text += ` ${word()}`;
    // a word cut in half can be one that keeps a choice awake
    return text.length > length ? text.slice(0, Math.max(5, length)).replace(/ \S*$/, "") : text;
  };
  const size = () => (roll(2) ? 5 + roll(70) : 5 + roll(396));
  const state = STATES[seed % STATES.length]!;
  const key = `${word()} ${word()}`;
  // one row has no room for all parts of such a choice
  const wide = !roll(4);
  const reverts = !wide && !roll(5);
  // a card without a title is filed under its answer
  const untitled = !wide && !reverts && !roll(6);
  const picked = untitled ? key : phrase(reverts ? 82 + roll(120) : wide ? 300 + roll(100) : 5 + roll(roll(4) ? 40 : 200));
  const later = state.startsWith("changed");
  const changes = Array.from({ length: wide && !later ? 0 : roll(6) ? (later ? 1 + roll(3) : roll(4)) : 7 }, () => (roll(6) ? `${roll(2) ? `${key} ` : ""}${phrase(size())}` : picked).slice(0, 400).trim());
  if (reverts) changes.splice(-1, 1, phrase(20), picked);
  const behind = !wide && !reverts && !roll(6);
  if (behind) changes.splice(-1, 1, phrase(400));
  const said = wide ? phrase(300 + roll(100)) : [picked, phrase(size()), `${key} ${picked} ${phrase(size())}`][roll(3)]!.slice(0, 400).trim();
  // a second thing shares the maker's name with the changes
  const extra = dice(seed + 5_000_001);
  const beyond = !reverts && !behind && changes.length > 0 && !extra(2);
  const maker = `${word()} ${word()}`;
  if (beyond) for (const [at, change] of changes.entries()) if (change !== picked) changes[at] = `${maker} ${change}`.slice(0, 400).trim();
  const card = wide || untitled || behind || roll(2) ? { asked: phrase(behind ? 280 : wide ? 200 + roll(100) : 5 + roll(296)), over: Array.from({ length: roll(3) }, () => phrase(5 + roll(60))) } : {};

  const botId = `held-${process.pid}-${seed}`;
  ensureWorkspace(botId);
  const save = (name: string, text: string) => writeFileSync(join(workspaceDir(botId), "memory", name), text);
  const timeline = (count: number) => applyPicks("", [...SHELVES, { kind: "pick", key, picked, said, ...card, at: START }, ...changes.slice(0, count).map((change, at) => ({ kind: "tweak" as const, key, said: change, at: START + (at + 1) * DAY }))])!.text;
  const entryNow = (): PickEntry => currentPicks(readMemoryTopic(botId, PICKS_FILE)).find((each) => each.key === key)!;
  save(PICKS_FILE, timeline(later ? changes.length - 1 : changes.length));

  let night: RestNight[] = [];
  if (state !== "awake" && state !== "running" && state !== "changed awake") {
    const entry = entryNow();
    const line: RestLine = { kind: "pick", id: entry.id, text: `${key}: ${picked}`, why: "small-unused", back: false, mark: pickMark(entry) };
    night = [{ runId: "night-1", at: START + 10 * DAY, lines: [line] }];
    save(RESTING_FILE, renderResting(night));
    expect(restingNow(botId), `${seed} rests`).toHaveLength(1);
  }
  const back = createRestBack({
    resting: restingNow, timeline: (id) => readMemoryTopic(id, PICKS_FILE), generate: () => null, enabled: () => true, busy: () => false, alone: () => false, back: () => true,
    returned: (id, system) => returnedSince(id, system),
  });
  const session = { system: picksPrompt(botId), told: [] as string[] };
  const heard: string[] = [];
  const rows: string[] = [];
  const notices: string[] = [];
  const hears = (note: ReturnType<typeof back.opens>) => {
    if (!note) return;
    heard.push(note.text);
    notices.push(note.text);
    note.given();
    session.told.push(...back.settled(botId, "t", true));
  };
  if (state === "told" || state === "returning" || state === "changed since") save(RESTING_FILE, renderResting(backNow(night, night[0]!.lines, START + 11 * DAY)));
  if (state === "told" || state === "changed since") hears(back.opens(botId, "t", session));
  if (later) save(PICKS_FILE, timeline(changes.length));

  const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, clock: () => 0 });
  await lookup.refresh(botId);
  const entry = entryNow();
  const fields = [...new Set([entry.picked, entry.said ?? "", entry.asked ?? "", (entry.over ?? []).join("; "), ...entry.tweaks.map((tweak) => tweak.said)].map((field) => clean(field)))].filter(Boolean);
  const newest = clean(entry.tweaks.at(-1)?.said ?? entry.picked);
  const wrong: string[] = [];
  const holds = (part: string, texts = [...heard, ...rows]) => texts.some((text) => clean(text).includes(part));
  // back to the first answer, its words stand in the line as that too
  const change = entry.tweaks.at(-1)?.said;
  const holdsNewest = () => (change === undefined ? holds(newest) : [session.system, ...notices, ...rows].some((text) => [`"${change}" (`, ` + ${change}`, `latest change: ${newest}`].some((each) => text.includes(each))));
  // the answer may follow the owner's whole sentence that has it inside, and a cut piece of that sentence may lie in the answer
  const parts = new Set<string>();
  let sent = 0;
  let twice = 0;
  for (const turn of [0, 1, 2]) {
    const titled = !roll(3);
    const beside = !titled && !roll(3);
    const wanted = [...new Set(Array.from({ length: 1 + roll(beside ? 2 : 3) }, () => fields[roll(fields.length)]!))];
    const some = wanted.flatMap((field) => {
      const all = words(field);
      // more words than search reads from one message would ask for nothing
      const few = wanted.length > 1 ? 3 : 5;
      const from = roll(Math.max(1, all.length - few + 1));
      return all.slice(from, from + few);
    });
    const message = titled ? `${key}?` : `${beside || some.length < 2 ? `${key} ` : ""}${some.join(" ")}?`;
    for (let ask = 0; ask <= fields.length; ask++) {
      const running = state !== "awake" || turn > 0 || ask ? session : undefined;
      const note = back.opens(botId, "t", running);
      const needed = [...new Set([...(entry.tweaks.length ? [newest] : []), ...wanted])].filter((field) => !holds(field)).reduce((sum, field) => sum + field.length + 20, key.length + 2);
      const found = lookup.take(botId, "t", "c", message, running?.system, [...(running?.told ?? []), ...(note?.marks ?? [])])[0];
      if (found === RECALL_HEADER) wrong.push("the heading goes out alone");
      const row = found?.split("\n")[1]?.replace(/^- \S+ \S+ /, "") ?? "";
      const update = picksPrompt(botId, { delivered: session.system }).split("\n").filter((line) => !session.system.includes(line)).join("\n");
      if (!turn && !ask) heard.push(session.system);
      heard.push(update);
      session.system = picksPrompt(botId, { delivered: session.system });
      hears(note);
      const now = row.slice(key.length + 2).split(" | ").filter(Boolean).map((part) => part.replace(/^(?:latest change|picked|earlier): |^\.\.\. | \.\.\.$/g, "").replace(/^\.\.\. /, ""));
      twice += now.filter((part, at) => (fields.includes(part) && !(change !== undefined && part === newest && part === clean(entry.picked)) && holds(part, [session.system, ...notices])) || parts.has(part) || now.indexOf(part) !== at).length;
      for (const part of now) parts.add(part);
      if (row && entry.tweaks.length && !holdsNewest() && !row.startsWith(`${key}: latest change: ${newest}`)) wrong.push("the newest change does not come first");
      rows.push(row);
      sent += words(row).length;
      lookup.accepted(botId, "t");
      // what one search has room for goes out with the first answer; a long first answer nobody asked for can wait
      const full = row.length >= 600;
      if (!holdsNewest() && (entry.tweaks.length || !full)) wrong.push("the newest change is missing");
      if (titled ? holds(newest.slice(0, 40).trim()) : wanted.every((field) => holds(field))) break;
      if (titled || !full || ask === fields.length || needed <= 1_400) wrong.push("what was asked for is missing");
      if (titled || !full) break;
    }
  }
  const index = await buildRecallIndex([{ source: `memory/${PICKS_FILE}`, tier: 0, text: currentOnly(readMemoryTopic(botId, PICKS_FILE)!), mtime: START }]);
  const terms = index.terms(`${key} ${words(fields[extra(fields.length)]!).slice(0, 5).join(" ")}`);
  let rooms = 0;
  for (const hit of ["", session.system].flatMap((told) => index.gate(terms, index.hits(terms), told, new Set(told && session.told)))) {
    // a lone run for the count tries every room
    for (let room = 40 + (process.env.LOOKUP_LIVES ? 0 : extra(20)); room <= 1_400; room += process.env.LOOKUP_LIVES ? 1 : 20) {
      rooms++;
      if (hit.within!(room).some(({ text }) => text.length > room)) {
        wrong.push(`a row is longer than its room of ${room}`);
        break;
      }
    }
  }
  index.close();
  if (beyond) {
    const place = word();
    const others = Array.from({ length: 1 + extra(2) }, (_, at) => ({ rival: !extra(3), text: `${maker} ${place} ${word()}${at}: ${phrase(extra(2) ? 600 + extra(50) : 5 + extra(600))}` }));
    for (const [at, { rival, text }] of others.entries()) {
      if (!rival) save(`second-${at}.md`, `- ${text}\n`);
      else save(PICKS_FILE, applyPicks(readMemoryTopic(botId, PICKS_FILE)!, [{ kind: "pick", key: text.split(":")[0]!, picked: phrase(20), said: "", at: START + 12 * DAY }, ...Array.from({ length: 1 + extra(12) }, (_, n) => ({ kind: "tweak" as const, key: text.split(":")[0]!, said: `${maker} ${phrase(60 + extra(200))}`, at: START + (13 + n) * DAY }))])!.text);
    }
    save("supplies.md", Array.from({ length: 150 }, (_, at) => `- crate${at} holds rope${at} and paint${at}`).join("\n"));
    await lookup.refresh(botId);
    const found = lookup.take(botId, "t2", "c2", `${maker} ${place}?`, session.system, session.told)[0]?.split("\n").slice(1).map((row) => row.replace(/^- \S+ \S+ (?:- )?/, "")) ?? [];
    // the search's own room, and on top the two rows 1.0.355 found
    if (found.join("").length > 1_400 + 2 * 720) wrong.push("a search is longer than its room");
    const files = [PICKS_FILE, "supplies.md", ...others.flatMap(({ rival }, at) => (rival ? [] : [`second-${at}.md`]))].sort();
    const whole = await buildRecallIndex(files.map((name) => ({ source: `memory/${name}`, tier: 1, text: name === PICKS_FILE ? currentOnly(readMemoryTopic(botId, name)!) : readMemoryTopic(botId, name)!, mtime: START })));
    const asked = whole.lines.terms(`${maker} ${place}`);
    const best = new Map<string, string>();
    for (const { topic, text, of } of whole.lines.gate(asked, whole.lines.hits(asked), session.system, new Set(session.told))) if (!best.has(topic)) best.set(topic, of?.part ?? text.replace(/^- /, ""));
    whole.close();
    if ([...best.values()].slice(0, 2).some((part) => !found.some((row) => row.includes(part)))) wrong.push("a line 1.0.355 found is missing");
    if (found.length < others.length || (others.length === 1 && !found.some((row) => row.startsWith(others[0]!.text.split(":")[0]!)))) wrong.push("the second thing asked for is missing");
    if (others.some(({ rival, text }) => !rival && found.some((row) => row.startsWith(text.split(":")[0]!) && row !== text))) wrong.push("a note is not whole");
  }
  return { state, wrong: wrong.map((what) => `life ${seed}, ${state}: ${what}`), twice, sent, rooms };
}

it("leaves the session with a choice's newest change and what was asked for, and sends neither twice", async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  const lives = [];
  for (let seed = 0; seed < LIVES; seed++) lives.push(await live(seed));
  if (process.env.LOOKUP_LIVES) process.stdout.write(JSON.stringify({ lives: LIVES, wrong: lives.filter(({ wrong }) => wrong.length).length, twice: lives.reduce((sum, { twice }) => sum + twice, 0), words: lives.reduce((sum, { sent }) => sum + sent, 0), rooms: lives.reduce((sum, { rooms }) => sum + rooms, 0) }));
  expect(lives.flatMap(({ wrong }) => wrong)).toEqual([]);
  expect(lives.reduce((sum, { twice }) => sum + twice, 0)).toBe(0);
}, 10_000 + LIVES * 400);
