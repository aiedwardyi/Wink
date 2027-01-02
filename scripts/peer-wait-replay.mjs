// node scripts/peer-wait-replay.mjs <timing file>
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const words = ([, code, turn]) => (code === "a" || code === "a!") && turn > 0;
const person = ([, code]) => code === "p" || code === "p+";
const percentiles = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return [0.5, 0.9, 1].map(p => sorted[Math.ceil(p * sorted.length) - 1] ?? null);
};

function turns(rows) {
  const last = new Map();
  for (const row of rows) if (words(row)) last.set(row[2], row);
  return rows.filter(row => words(row) && last.get(row[2]) === row);
}

function opportunities({ handoffs, chats }) {
  const ends = new Map(Object.entries(chats).map(([id, chat]) => [id, turns(chat.rows)]));
  const until = new Map();
  return handoffs.toSorted((a, b) => a.at - b.at).map(({ dst, src, at, ask, len, start }) => {
    const { engines, rows } = chats[dst];
    const engine = engines.findLast(([t]) => t <= at)?.[1];
    const canJoin = ["claudeAgent", "codex", "grokAgent"].includes(engine);
    // Several sends can share one inbound row. Match by arrival and length, independent of start.
    const q = rows.find(([t, k, size]) => t >= at && k === "q" && size === len);
    const queued = q?.[0] ?? start;
    const before = rows.filter(([t]) => t >= at && t < queued);
    const boundary = rows.find(([t, k]) => t > queued && (k === "p" || k === "q"))?.[0] ?? Infinity;
    const end = q && ends.get(dst).find(([t]) => t >= queued && t < boundary)?.[0];
    const service = end == null ? null : end - queued;
    const available = Math.max(at, until.get(dst) ?? 0);
    // Count only a distinct note-led turn with no intervening person or other handoff.
    let priority = queued;
    const preceding = ends.get(dst).filter(([t]) => t >= available && t < queued);
    for (let i = 1; i < preceding.length; i++) {
      const left = preceding[i - 1][0];
      const right = preceding[i][0];
      const span = before.filter(([t]) => t > left && t <= right);
      if (!span.some(([, k]) => k === "n") || span.some(r => person(r) || r[1] === "q")) continue;
      priority = left;
      break;
    }
    until.set(dst, end ?? queued);
    const step = before.find(row => words(row) || row[1] === "s")?.[0] ?? queued;
    const liveEnd = ends.get(dst).find(([t]) => t >= at && t < queued)?.[0] ?? queued;
    const actions = before.filter(([t, k]) => k === "s" && t > step && t < liveEnd);
    const tail = before.find(r => words(r) && r[0] > step && r[0] <= liveEnd);
    return { at, dst, src, ask, len, engine, canJoin, queued, start, priority, service, step,
      liveEnd, actions, tail, missing: !q, people: before.filter(person).map(r => r[0]) };
  });
}

function score(items, policy, days) {
  const reads = [], answers = [], offers = [];
  const used = new Set(), admissions = new Map(), delayed = new Set();
  let tokens = 0, saved = 0, joined = 0, within = 0, unsafe = 0;
  for (const item of items) {
    const { at, dst, queued, priority, canJoin, step, service, actions, tail, liveEnd, len, people } = item;
    const slot = dst + "/" + liveEnd;
    const admitted = admissions.get(slot) ?? { count: 0, chars: 0 };
    const plan = policy(Object.freeze({ ...item, ...admitted }));
    const own = plan.priority ? priority : queued;
    const live = canJoin && plan.live && step < own;
    const read = live ? step : own;
    offers.push(live ? 0 : own - at);
    reads.push(read - at);
    if (canJoin && read <= step && read - at <= 60_000) within++;
    let answer = service == null ? null : own + service;
    if (live) {
      joined++;
      admissions.set(slot, { count: admitted.count + 1, chars: admitted.chars + len });
      tokens += plan.tokens ?? 0;
      // Best case for an optional call. Each recorded action can answer only one message.
      const action = actions.find(row => !used.has(row) && !people.some(t => t >= at && t <= row[0]));
      if (plan.reply === "tool" && action) {
        used.add(action);
        answer = action[0];
        tokens += plan.callTokens ?? 0;
        saved++;
      } else if (plan.reply === "tail" && tail) {
        answer = liveEnd;
        unsafe++;
        saved++;
      } else {
        tokens += plan.fallbackTokens ?? 0;
      }
    }
    if (own < queued && answer != null && answer >= own) {
      for (const t of people) if (t > own && t < answer) delayed.add(dst + "/" + t);
    }
    if (answer != null) answers.push(answer - at);
  }
  return { offer: percentiles(offers), read: percentiles(reads), answer: percentiles(answers),
    unknownAnswers: items.length - answers.length, joined, within, tokensPerDay: Math.round(tokens / days),
    extraTurns: saved ? -saved : 0, laterPeople: delayed.size, unaddressedText: unsafe };
}

export function replay(data, ways = {}) {
  const items = opportunities(data);
  const days = Math.max(1, Math.ceil(Math.max(...items.map(m => m.start)) / 86_400_000));
  const observed = percentiles(items.map(m => m.start - m.at));
  const today = score(items, () => ({}), days);
  const matched = items.filter(m => !m.missing);
  const reconstructed = percentiles(matched.map(m => m.queued - m.at));
  const calibrated = [0, 1].every(i => reconstructed[i] != null && Math.abs(reconstructed[i] - observed[i]) <= observed[i] * 0.1);
  return { n: items.length, days, capable: items.filter(m => m.canJoin).length, matched: matched.length,
    observed, reconstructed, calibrated, today,
    ...Object.fromEntries(Object.entries(ways).map(([name, policy]) => [name, score(items, policy, days)])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: node scripts/peer-wait-replay.mjs <timing file>");
  const trials = new URL("./peer-wait-trials.mjs", import.meta.url);
  const ways = existsSync(trials) ? (await import(trials)).default : {};
  const result = replay(JSON.parse(readFileSync(file, "utf8")), ways);
  console.log(JSON.stringify(result, null, 2));
  if (!result.calibrated) process.exitCode = 1;
}
