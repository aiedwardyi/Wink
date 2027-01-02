import { expect, it } from "vitest";
import { planCompaction } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { tidyNote } from "./tidy-note.ts";

const from = { botId: "p", name: "Lilac", color: "blue" };
const comm = { groupId: "g", withBotId: from.botId, withName: from.name, withColor: from.color };
type Said = "Ask" | "Answer" | "Told" | "Step" | "Alarm" | "Peer";

function chat(seed: number) {
  const pick = (n: number) => (seed = seed * 48_271 % 2_147_483_647) % n;
  const messages: Message[] = [];
  const said: { kind: Said; text: string }[] = [];
  const row = (kind: Said, words: number, patch: Partial<Message>) => {
    const at = said.length;
    const text = `${kind} ${at}: ${"word ".repeat(1 + pick(words))}end ${at}.`;
    said.push({ kind, text });
    messages.push({ id: "m" + at, at, role: "bot", kind: "text", text, ...patch } as Message);
  };
  const told = (turnStart: "note" | "alarm") => row("Told", 90, { engine: "claudeAgent", turnStart });
  const work = () => {
    const kind = pick(5);
    if (kind < 2) row("Step", 300, { kind: "note" });
    if (kind === 1) told("note");
    if (kind === 2) { row("Alarm", 20, { role: "user", origin: "pc" }); told("alarm"); }
    if (kind === 3) { row("Peer", 60, { role: "user", from, comm }); row("Peer", 60, { comm: { ...comm, peer: "reply" } }); }
    if (kind === 4) messages.push({ id: "tool" + messages.length, at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } } as Message);
  };
  for (let i = 0; i < 60; i++) {
    row("Ask", 40, { role: "user", ...(i && pick(4) === 0 && { replyToId: "m" + pick(said.length) }) });
    row("Answer", 80, { engine: "claudeAgent", turnStart: "typed", replySource: "final_answer" });
    for (let k = pick(5); k; k--) work();
  }
  for (let k = pick(20); k; k--) work();
  const plan = planCompaction({ messages, contextWindow: 1_000_000 });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const day = (at: number) => `-- day ${Math.floor(at / 40)} --\n`;
  let last = "";
  const transcript = plan.transcript.map((line) => {
    const at = /\b(?:Ask|Answer|Told|Step|Alarm|Peer) (\d+): /.exec(line.withoutQuote ?? line.text)?.[1];
    if (at === undefined || day(Number(at)) === last) return line;
    last = day(Number(at));
    return { ...line, day: last, text: last + line.text, ...(line.withoutQuote && { withoutQuote: last + line.withoutQuote }) };
  });
  return { said, transcript, pick, day };
}

it("keeps the person's lines, the newest reports, the order and the days in 300 made-up chats", () => {
  const lost: Record<string, number> = { typed: 0, reports: 0, cut: 0, order: 0, days: 0, room: 0 };
  for (let round = 1; round <= 300; round++) {
    const { said, transcript, pick, day } = chat(round * 7_919);
    const asks = said.flatMap(({ kind }, at) => kind === "Ask" ? [at] : []);
    const newest = said.flatMap(({ kind }, at) => kind === "Told" && at > asks.at(-1)! ? [at] : []);
    const size = (at: number) => said[at]!.text.length + 300;
    const enough = said.reduce((sum, { kind }, at) => at >= asks.at(-40)! && (kind === "Ask" || kind === "Answer" || kind === "Told") ? sum + size(at) : sum, 2_000);
    const wide = round % 2 === 0;
    const room = Math.ceil((wide ? enough : 3_000 + pick(enough)) / 3);
    const text = tidyNote({ transcript, summarized: false, room, driverKind: "claudeAgent", model: "opus" }).map((part) => part.slice(part.indexOf("\n") + 1)).join("\n");
    const given: number[] = [];
    let shown = "";
    for (const line of text.split("\n")) {
      if (line.startsWith("-- day ")) shown = line + "\n";
      const at = /^(?:\w+: |  )?(?:\[[^\]]*\] )?(Ask|Answer|Told|Step|Alarm|Peer) (\d+): /.exec(line);
      if (!at || !said[Number(at[2])]!.text.startsWith(at[1]!)) continue;
      given.push(Number(at[2]));
      if (!line.endsWith(`end ${at[2]}.`)) lost.cut!++;
      if (shown && shown !== day(Number(at[2]))) lost.days!++;
    }
    const has = new Set(given);
    if (given.some((at, i) => i && at <= given[i - 1]!)) lost.order!++;
    if (Math.ceil(text.length / 3) > room) lost.room!++;
    const kept = asks.filter((at) => has.has(at));
    if (kept.length !== asks.length - asks.indexOf(kept[0] ?? 0) || (wide && kept.length < 40)) lost.typed!++;
    const older = given.filter((at) => at < asks.at(-1)! && /^A/.test(said[at]!.kind)).reduce((sum, at) => sum + said[at]!.text.length, 0);
    if (newest.some((at) => !has.has(at) && (wide || older > size(at)))) lost.reports!++;
  }
  expect(lost).toEqual({ typed: 0, reports: 0, cut: 0, order: 0, days: 0, room: 0 });
}, 60_000);
