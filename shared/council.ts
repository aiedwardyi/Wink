// One question to several bots: who was asked, what each answered, and what they decide together.
// The server and every screen count the same rows with these functions.

type CouncilSeat = { botId: string; name: string; color?: string; engine?: string };
export type CouncilEnd = "failed" | "limit" | "stopped";
/** An open question's verdict, written from the answers; `agree` holds the bots that say it. */
export type CouncilVerdict = { decision: string; reason: string; agree: string[] };
/** Saved on the question's row. A seat with no answer row and no end is still open: only the PC that asked says it stopped. */
export type Council = { seats: CouncilSeat[]; ends?: Record<string, CouncilEnd>; verdict?: CouncilVerdict };
/** Saved on an answer's row. `pick` says the decision in one spelling (a field named key is masked on its way to the windows); without it the bot made no clear pick. `full`: a normal turn's answer, shown as its own message. */
export type CouncilVote = { pick?: string; decision?: string; reason?: string; model?: string; full?: true };
export type CouncilSeatState = "asked" | "lookup" | "work" | CouncilEnd;
/** What a running question adds for the windows open now. */
export type LiveCouncil = { id: string; seats: Record<string, CouncilSeatState>; judging?: true; verdict?: CouncilVerdict };

/** A question's card as a shared group's teammates get it, by the group's own line ids. */
export type RoomCouncil = { id: string; council: Council; answers: { id: string; botId: string; vote: CouncilVote }[]; live?: Omit<LiveCouncil, "id"> };

type VoteRow = { id: string; turnLineId?: string; from?: { botId: string }; vote?: CouncilVote };
export type CouncilSide = { key: string; decision: string; reason: string; botIds: string[] };
export type CouncilView = {
  seats: Array<CouncilSeat & { state: CouncilSeatState | "in" | "unclear" | "open"; rowId?: string; vote?: CouncilVote }>;
  /** the picks, most bots first */
  sides: CouncilSide[];
  /** all asked but those that ended without an answer */
  total: number;
  /** bots whose answer is still coming */
  missing: number;
  /** more than half of the clear picks say the same, and no answer still coming can turn it */
  decided: boolean;
  /** all are in and no side has more than half */
  tie: boolean;
  percent: number;
};

/** 기차예요 is 기차 said politely. Any other word may turn it round, like 기차는 안 돼요; after one syllable the ending may belong to the word, like 필요. */
function politely(name: string, key: string) {
  return name.length > 1 && key.startsWith(name) && /^이?(?:요|에요|예요|입니다)$/u.test(key.slice(name.length));
}

/** Another bot's tag can bring one in that was not asked: its answer stands in the chat, but only a seat votes. */
export const hasSeat = (council: Council, botId: string) => council.seats.some((seat) => seat.botId === botId);

function sidesOf(council: Council, written: CouncilVerdict | undefined, votes: ReadonlyMap<string, CouncilVote>): CouncilSide[] {
  const read = [...votes].flatMap(([botId, vote]) => vote.pick ? [{ botId, key: vote.pick, decision: vote.decision ?? vote.pick, reason: vote.reason ?? "" }] : []);
  // an answer in the same words as one the verdict was written from belongs to it
  const agreed = new Set(read.flatMap(({ botId, key }) => written?.agree.includes(botId) ? [key] : []));
  const sides: CouncilSide[] = written ? [{ key: "", decision: written.decision, reason: written.reason, botIds: council.seats.flatMap(({ botId }) => written.agree.includes(botId) && votes.has(botId) ? [botId] : []) }] : [];
  for (const { botId, key: own, decision, reason } of read) {
    if (written?.agree.includes(botId)) continue;
    if (agreed.has(own)) { sides[0]!.botIds.push(botId); continue; }
    const key = read.find((other) => politely(other.key, own))?.key ?? own;
    const side = sides.find((one) => one.key === key);
    if (side) side.botIds.push(botId);
    else sides.push({ key, decision: read.find((other) => other.key === key)?.decision ?? decision, reason, botIds: [botId] });
  }
  return sides.sort((a, b) => b.botIds.length - a.botIds.length);
}

/** The card's whole state from the saved rows, plus what is live now. */
export function councilView(questionId: string, council: Council, rows: Iterable<VoteRow>, live?: LiveCouncil): CouncilView {
  const written = live?.verdict ?? council.verdict;
  const answers = new Map<string, { rowId: string; vote: CouncilVote }>();
  // the first is the seat's answer: a bot tagged later under the same question votes once
  for (const row of rows) if (row.vote && row.turnLineId === questionId && row.from && hasSeat(council, row.from.botId) && !answers.has(row.from.botId)) answers.set(row.from.botId, { rowId: row.id, vote: row.vote });
  const seats = council.seats.map((seat) => {
    const answer = answers.get(seat.botId);
    // a verdict can name a bot whose own line made no clear pick
    const clear = answer?.vote.pick || written?.agree.includes(seat.botId);
    const state = answer ? (clear ? "in" as const : "unclear" as const) : live?.seats[seat.botId] ?? council.ends?.[seat.botId] ?? "open" as const;
    return { ...seat, state, ...answer };
  });
  const missing = seats.filter(({ state }) => ["asked", "lookup", "work", "open"].includes(state)).length;
  const sides = sidesOf(council, written, new Map([...answers].map(([botId, { vote }]) => [botId, vote])));
  const total = answers.size + missing;
  const clear = sides.reduce((sum, side) => sum + side.botIds.length, 0);
  const top = sides[0]?.botIds.length ?? 0;
  const over = !missing && !live?.judging;
  const decided = top * 2 > clear + missing && (over || top > 1);
  return {
    seats, sides, total, missing,
    decided,
    tie: over && top > 0 && !decided,
    percent: top && top === total ? 100 : Math.min(99, Math.round((top / Math.max(1, total)) * 100)),
  };
}
