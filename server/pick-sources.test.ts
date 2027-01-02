import { deepStrictEqual } from "node:assert";
import { expect, it, vi } from "vitest";

import { answerPrefix } from "../shared/open-question.ts";
import { replyTurns } from "./pick-sources.ts";
import type { Message } from "./store.ts";
import { replyTurns as original } from "./testing/reply-turns.ts";

it.each([false, true])("bounds reads for 40 waiting lines in a long chat (card present: %s)", withCard => {
  const rows: Message[] = Array.from({ length: 100_000 }, (_, i) => ({
    id: String(i), at: i, parentId: i ? String(i - 1) : null,
    role: i % 10 === 9 ? "user" : "bot", kind: "text", text: "blue",
  }));
  if (withCard) rows[0] = { ...rows[0]!, kind: "options", card: { title: "", subtitle: "Which?", askUser: true, options: ["blue", "red"] } };
  const ids = rows.slice(-400).filter(row => row.role === "user").map(row => row.id);
  let reads = 0;
  const messages = new Proxy(rows, {
    get(target, key) {
      if (/^\d+$/.test(String(key))) reads++;
      // SAFETY: The proxy forwards every property unchanged to the original array.
      return target[key as keyof Message[]];
    },
  });
  expect(replyTurns(messages, ids, "").size).toBe(40);
  expect(reads).toBeLessThanOrEqual(5 * rows.length + 405 * ids.length);
});

it("files one reply in a long chat without a map of its lines", () => {
  const rows = Array.from({ length: 3_000 }, (_, i): Message => ({ id: String(i), at: i, parentId: i ? String(i - 1) : null, role: i % 10 === 9 ? "user" : "bot", kind: "text", text: "blue" }));
  rows[2_990] = { ...rows[2_990]!, kind: "options", card: { title: "", subtitle: "Which?", askUser: true, options: ["blue", "red"] } };
  const { set } = Map.prototype;
  let entries = 0;
  vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    entries++;
    return set.call(this, key, value);
  });
  const found = replyTurns(rows, ["2999"], "");
  vi.restoreAllMocks();
  expect(entries).toBeLessThan(100);
  deepStrictEqual([...found], [...original(rows, ["2999"], "")]);
});

it("uses the last branch when the same reply appears twice", () => {
  const card: Message = { id: "q", at: 1, role: "bot", kind: "options", card: { title: "", subtitle: "Which?", askUser: true, options: [] } };
  const reply: Message = { id: "a", at: 2, role: "user", kind: "text", text: "blue" };
  const rows: Message[] = [
    card, reply,
    { id: "after", at: 3, role: "bot", kind: "text", text: "OK" },
    { ...card, id: "other", parentId: null }, reply,
    { id: "b", parentId: "after", at: 4, role: "user", kind: "text", text: "red" },
  ];
  const ids = ["b", "a", "b", "missing"];
  deepStrictEqual([...replyTurns(rows, ids, "")], [...original(rows, ids, "")]);
});

function chat(seed: number) {
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  const rows: Message[] = [];
  const cards: Message[] = [];
  const pick = <T>(items: T[]) => items[draw(items.length)]!;
  const id = (i: number) => String(i);
  const words = ["Blue", "Red", "B", "the first", "Actually, green", "Show me", "> Blue\nRed", "", "Wait, red"];
  const count = 12 + draw(50);
  for (let i = 0; i < count; i++) {
    const row: Message = { id: i && !draw(12) ? pick(rows).id : id(i), role: "bot", kind: "text", at: draw(100) };
    if (i && !draw(4)) row.parentId = pick([null, "missing", id(i + 1), pick(rows).id, pick(rows).parentId]);
    else if (i && !draw(2)) row.parentId = rows[i - 1]!.id;
    const kind = i ? draw(12) : 0;
    if (kind < 3) {
      row.kind = "options";
      row.card = {
        title: "Choose", subtitle: pick(["Which?", "Color?", "A - Blue B - Red", "Long ".repeat(30)]),
        options: pick([[], ["Red", "Blue"], ["A - Red", "B - Blue"]]), askUser: true,
      };
      if (!draw(2)) row.card.staysOpen = true;
      if (!draw(4)) row.card.answered = "Blue";
      if (!draw(4)) row.card.answeredBy = id(i + 1 + draw(4));
      if (!draw(8)) row.card.dismissed = true;
      if (!draw(8)) row.card.requestId = "live";
      cards.push(row);
    } else if (kind === 3) {
      row.kind = "activity";
      row.tool = { name: "show_image", summary: "blue.png" };
    } else if (kind === 4) {
      row.kind = "screen";
      row.image = "shown.png";
      row.text = "Blue";
    } else if (kind === 5) {
      row.text = pick(["A it is", "Which?", "A - Blue B - Red"]);
    } else {
      row.role = "user";
      row.text = pick(words);
      if (!draw(4)) row.answersCard = pick([pick(cards).id, "unknown", "", pick(cards).id]);
      if (!draw(4)) row.text = answerPrefix(pick(cards)) + row.text;
      if (!draw(4)) row.actedAt = draw(100);
      if (!draw(12)) row.call = { id: "voice" };
      if (!draw(12)) row.from = { botId: "other", name: "Other", color: "blue" };
    }
    rows.push(row);
  }
  const ids = rows.filter(row => row.role === "user" || !draw(5)).map(row => row.id);
  ids.unshift(rows.at(-1)!.id, "unknown", rows.at(-1)!.id);
  return { rows, ids };
}

it("keeps every reply field and the order of replies across branches and edits", () => {
  for (let seed = 1; seed <= 2_500; seed++) {
    const { rows, ids } = chat(seed);
    deepStrictEqual([...replyTurns(rows, ids, "pictures")], [...original(rows, ids, "pictures")], `seed ${seed}`);
  }
});
