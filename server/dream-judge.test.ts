import { describe, expect, it } from "vitest";

import { agreed, dreamPrompt, expired, neverMoves, parseDream, planDream, type Flag } from "./dream-judge.ts";
import { noteLines } from "./memory-sleep.ts";
import { hiddenFromRecall } from "./recall-row.ts";
import { at, SAFETY_IDS, SAFETY_MEMORY, SAFETY_REPLIES, SAFETY_RIGHT, SAFETY_TODAY, SAFETY_WRONG } from "./testing/dream-safety.ts";
import { LABELS, LABELS_TODAY } from "./testing/dream-expired.ts";

const memory = (...lines: string[]) => `# Memory\n\n${lines.join("\n")}\n`;
const flags = (raw: string, reply: unknown, today = "2026-11-26") => parseDream(JSON.stringify(reply), noteLines(raw), today)!;

describe("the safety set", () => {
  const ref = (id: (typeof SAFETY_IDS)[number]) => `L${at(id) + 1}`;
  const replyOf = ({ repeat, disagree, stale }: (typeof SAFETY_REPLIES)["claude"]) => ({
    repeat: (repeat ?? []).map(({ drop, by }) => ({ drop: ref(drop), by: by.map(ref), lost: "" })),
    disagree: (disagree ?? []).map(([a, b]) => [ref(a), ref(b)]),
    stale: (stale ?? []).map(ref),
  });

  it("moves none of the 48 known-wrong flags, and still moves the lines both judges rightly flag", () => {
    expect(SAFETY_WRONG).toHaveLength(48);
    const pair = agreed(flags(SAFETY_MEMORY, replyOf(SAFETY_REPLIES.claude), SAFETY_TODAY), flags(SAFETY_MEMORY, replyOf(SAFETY_REPLIES.gemini), SAFETY_TODAY));
    const moved = new Set(planDream(SAFETY_MEMORY, pair, SAFETY_TODAY).map((move) => move.at));
    expect(SAFETY_WRONG.filter(([, id]) => moved.has(at(id)))).toEqual([]);
    expect([...moved].sort()).toEqual(SAFETY_RIGHT.map(at).sort());
  });

  it("moves none of them on one judge's word, whichever judge it is", () => {
    for (const reply of [SAFETY_REPLIES.claude, SAFETY_REPLIES.gemini]) {
      const one = flags(SAFETY_MEMORY, replyOf(reply), SAFETY_TODAY);
      expect(planDream(SAFETY_MEMORY, agreed(one, []), SAFETY_TODAY)).toEqual([]);
    }
  });
});

describe("a repeat", () => {
  it("folds a note that names a month like any other", () => {
    for (const month of ["May", "June"]) {
      const raw = memory(`- Birthday in ${month}. Uses pnpm. (noted 2026-11-01)`, `- Birthday in ${month}. (noted 2026-11-10)`, "- Uses pnpm. (noted 2026-11-10)");
      expect(planDream(raw, [{ kind: "repeat", at: 2, by: [3, 4] }], "2026-11-26").map(({ at }) => at)).toEqual([2]);
    }
  });
});

describe("agreed", () => {
  const raw = memory("- Uses pnpm (noted 2026-11-01)", "- Uses pnpm (noted 2026-11-10)", "- Dentist on 11-02");
  it("keeps only a line both flag for the same kind", () => {
    const stale = flags(raw, { stale: ["L5"] });
    expect(agreed(stale, [])).toEqual([]);
    expect(agreed(stale, flags(raw, { repeat: [{ drop: "L5", by: ["L4"], lost: "" }] }))).toEqual([]);
    expect(agreed(stale, flags(raw, { stale: ["L5"] }))).toEqual([{ kind: "expired", at: 4, by: [] }]);
  });

  it("keeps a repeat only with a covering line both name", () => {
    const one = flags(raw, { repeat: [{ drop: "L3", by: ["L4"], lost: "" }] });
    expect(agreed(one, flags(raw, { repeat: [{ drop: "L3", by: ["L5"], lost: "" }] }))).toEqual([]);
    expect(agreed(one, flags(raw, { repeat: [{ drop: "L3", by: ["L4", "L5"], lost: "" }] }))).toEqual<Flag[]>([{ kind: "repeat", at: 2, by: [3] }]);
  });
});

describe("parseDream", () => {
  const raw = memory("- Prefers light mode (noted 2026-10-01)", "- Prefers dark mode, not light mode (noted 2026-11-12)");
  it("moves the older side of a disagreement, whichever order the judge gives", () => {
    expect(flags(raw, { disagree: [["L4", "L3"]] })).toEqual([{ kind: "replaced", at: 2, by: [3] }]);
  });

  it("drops a repeat the judge says loses something, a line it was not sent, and a reply that is not JSON", () => {
    expect(flags(raw, { repeat: [{ drop: "L3", by: ["L4"], lost: "light" }], stale: ["L9"] })).toEqual([]);
    expect(parseDream("no idea", noteLines(raw), "2026-11-26")).toBeNull();
  });

  it("tells the judge today's date", () => {
    expect(dreamPrompt(noteLines(raw), "2026-11-26")).toMatch(/^Today is 2026-11-26\./);
  });
});

describe("gates", () => {
  it.each([
    ["every written date is past and the event is done", "- Went to the dentist on 11-02 at 3pm", true],
    ["a past date with no done event", "- Dentist on 11-02 at 3pm", false],
    ["a date still to come", "- Dentist on 11-02, then again 12-01", false],
    ["no written date, only the stamp", "- Likes tea (noted 2026-10-01)", false],
    ["a range, not a date", "- Replies run 3-5 lines", false],
    ["a short stamp, not a written date", "- Call the shop (noted 11-07)", false],
    ["a sentence with no date", "- Dentist on 11-02 at 3pm. Bring the forms", false],
    ["a plan under a past date", "- Launch-day checklist for 11-19: post at 09:00, answer comments till noon.", false],
    ["a plan for a later year by month name", "- Booked the studio Nov 18 for Jan 8, 2027.", false],
    ["a month name with no year, read as the next such day", "- Booked the studio Nov 18 for Jan 8.", false],
    ["a past day by month name and year", "- Went to the dentist Nov 2, 2026", true],
  ])("expired: %s", (_, text, past) => {
    expect(expired(text, "2026-11-26")).toBe(past);
  });

  // a real night's archive, retold without names: each mixes a lasting fact into a past one-off, so it stays whole
  it.each([
    ["a domain and who publishes", "- 2026-10-23: the site presentable + domain example-life.com DONE; the sports ad replaced (dad's call). Dad publishes the article himself. Broadcast on the site due ~1 month. Rest on hold until the next family talk"],
    ["a 20-year friendship", "- The user builds a friend's 3-year anniversary page (11-18). The friend and the user: friends 20+ years. The user launches a product 11-19, keep their time cost tiny"],
    ["a launch id and a file to read", "- PH live 11-19 17:00 KST, launch 1234567, producthunt.com/posts/app-10. Read memory\\ph-launch.md before any PH check (MCP config dir, what it can't read)"],
    ["film stances and a lean", "- Video 2026-10-18: the teaser dropped (dad: shows nothing of the site, not the look we need). Dad then ruled out any video for the 10-19 meeting (a $50-60 retry isn't worth it if it misses). 4 film stances on record; the user leaned to 2 (aerials)"],
    ["a wish that still stands", "- GF anniversary 11-18 (she visits 11-21): she wants a suede crescent bag in sandy taupe $395, eyeing 1 month (noted 11-07)"],
    ["who leads and where the details are", "- Hackathon: accepted, starts Tue 2026-10-27; the career bot leads. Agent claim checker + kernel-challenge demo data. Details in ROADMAP.md Hackathon Track"],
  ])("keeps a mixed note with %s", (_, line) => {
    expect(expired(line, "2026-11-29")).toBe(false);
    expect(planDream(memory(line), [{ kind: "expired", at: 2, by: [] }], "2026-11-29")).toEqual([]);
  });

  it.each(LABELS)("%s: %s", (label, _, line) => {
    expect(expired(line, LABELS_TODAY)).toBe(label === "archive");
    expect(planDream(memory(line), [{ kind: "expired", at: 2, by: [] }], LABELS_TODAY)).toHaveLength(label === "archive" ? 1 : 0);
  });

  it.each([
    ["a standing rule", ["- Replies (11-02): never more than 4 lines"]],
    ["an ALL CAPS label", ["- ONE-LINERS (11-19): one short sentence per reply."]],
    ["the user's quoted words with a date", ['- Asked (11-02) "keep it short"']],
    ["a line under a pinned heading", ["## Pinned", "- Dentist on 11-02"]],
  ])("never moves %s", (_, lines) => {
    const raw = memory(...lines);
    const line = noteLines(raw).at(-1)!;
    expect(neverMoves(line, raw.split("\n"))).toBe(true);
    expect(planDream(raw, [{ kind: "expired", at: line.at, by: [] }], "2026-11-26")).toEqual([]);
  });

  it("never sends a judge the Decisions lines", () => {
    expect(noteLines(memory("## Decisions", "- Dentist on 11-02"))).toEqual([]);
  });

  it("moves a repeat whose keeper under another heading says every word, its heading too", () => {
    const raw = memory("## Replies", "- Wants short replies (noted 2026-11-01)", "## Style", "- Wants short replies with bullets (noted 2026-11-10)");
    expect(planDream(raw, [{ kind: "repeat", at: 3, by: [5] }], "2026-11-26")).toEqual([
      { at: 3, text: "- Wants short replies (noted 2026-11-01)", by: "- Wants short replies with bullets (noted 2026-11-10)", why: "duplicate" },
    ]);
  });

  it.each([
    ["a repeat whose keeper lacks the heading's words", ["## Mom", "- Likes green tea (noted 2026-11-01)", "## Dad", "- Likes green tea in the morning (noted 2026-11-10)"], "repeat"],
    ["a replaced line", ["## Home", "- Prefers light mode (noted 2026-10-01)", "## Work", "- Prefers dark mode, not light mode (noted 2026-11-12)"], "replaced"],
  ] as const)("keeps %s under another heading", (_, lines, kind) => {
    expect(planDream(memory(...lines), [{ kind, at: 3, by: [5] }], "2026-11-26")).toEqual([]);
  });

  it("keeps a repeat whose keeper sits under a heading of the same name in another subject", () => {
    const raw = memory("## Mom", "### Tea", "- Prefers jasmine tea (noted 2026-11-10)", "## Dad", "### Tea", "- Prefers jasmine tea with lemon (noted 2026-11-20)");
    expect(planDream(raw, [{ kind: "repeat", at: 4, by: [7] }], "2026-11-30")).toEqual([]);
  });

  it("moves a repeat whose keeper sits under another heading of the same subject", () => {
    const raw = memory("## Mom", "### Tea", "- Prefers jasmine tea (noted 2026-11-10)", "### Mornings", "- Prefers jasmine tea with lemon (noted 2026-11-20)");
    expect(planDream(raw, [{ kind: "repeat", at: 4, by: [6] }], "2026-11-30").map(({ at }) => at)).toEqual([4]);
  });

  it("moves a repeat only when the newer line keeps every word and fact", () => {
    const raw = memory("- Wants short replies (noted 2026-11-01)", "- Wants short replies with bullets (noted 2026-11-10)", "- Wants replies (noted 2026-11-12)");
    expect(planDream(raw, [{ kind: "repeat", at: 2, by: [3] }], "2026-11-26").map(({ at }) => at)).toEqual([2]);
    expect(planDream(raw, [{ kind: "repeat", at: 3, by: [4] }], "2026-11-26")).toEqual([]);
  });
});

describe("exact twins", () => {
  const today = "2026-11-26";
  const both = (raw: string, reply: unknown) => agreed(flags(raw, reply), flags(raw, reply));
  // a pinned rule, the user's quoted pick with a date, and an undated fact that still holds
  const guarded = [
    memory("## Pinned", "- Deploy only from main", "- Deploy only from main"),
    memory('- Picked (11-02) "plain list" for the forum', '- Picked (11-02) "plain list" for the forum'),
    memory("- Lives in Seoul", "- Lives in Seoul"),
  ];

  const twin = (raw: string) => {
    const [drop, keep] = noteLines(raw).slice(-2).map((line) => `L${line.at + 1}`);
    return { repeat: [{ drop, by: [keep], lost: "" }] };
  };
  it.each([
    ["both judges flag nothing", (_raw: string) => ({ repeat: [], disagree: [], stale: [] }), (_raw: string) => ({ repeat: [], disagree: [], stale: [] })],
    ["a judge abstains", twin, (_raw: string) => ({})],
    ["a judge answers an unrelated error object", twin, (_raw: string) => ({ error: "rate limited", code: 429 })],
  ])("stay when %s", (_, claude, gemini) => {
    for (const raw of guarded) {
      const pair = agreed(parseDream(JSON.stringify(claude(raw)), noteLines(raw), today)!, parseDream(JSON.stringify(gemini(raw)), noteLines(raw), today)!);
      expect(planDream(raw, pair, today)).toEqual([]);
    }
  });

  it("keep a pinned rule and a dated quoted pick even when both judges flag the twin", () => {
    for (const raw of guarded.slice(0, 2)) expect(planDream(raw, both(raw, twin(raw)), today)).toEqual([]);
  });

  it("keep each guarded line standing alone when both judges call it expired", () => {
    for (const alone of [memory("## Pinned", "- Deploy only from main"), memory('- Picked (11-02) "plain list" for the forum'), memory("- Lives in Seoul")]) {
      const pair = both(alone, { stale: [`L${noteLines(alone).at(-1)!.at + 1}`] });
      expect(pair).toHaveLength(1);
      expect(planDream(alone, pair, today)).toEqual([]);
    }
  });

  it("move only the copy both judges flag", () => {
    const raw = memory("- Uses pnpm", "- Uses pnpm", "- Uses pnpm");
    expect(planDream(raw, both(raw, { repeat: [{ drop: "L3", by: ["L5"], lost: "" }] }), today).map(({ at }) => at)).toEqual([2]);
    expect(planDream(raw, both(raw, {}), today)).toEqual([]);
  });
});

describe("recall", () => {
  const today = "2026-11-26";
  const twins = (line: string) => {
    const raw = memory(line, line);
    return planDream(raw, agreed(flags(raw, { repeat: [{ drop: "L3", by: ["L4"], lost: "" }] }), flags(raw, { repeat: [{ drop: "L3", by: ["L4"], lost: "" }] })), today);
  };
  const stale = (line: string) => planDream(memory(line), [{ kind: "expired", at: 2, by: [] }], today);

  it("moves a note recall can return", () => {
    const line = "- Arcade tickets for the indigo hornbill consignment went to Wiveliscombe on 11-02";
    expect(hiddenFromRecall(line)).toBe(false);
    expect(twins(line)).toHaveLength(1);
    expect(stale(line)).toHaveLength(1);
  });

  // each row rule of the lookup filter a note line can meet
  it.each([
    ["a secret word", "- Arcade tokens for the indigo hornbill consignment went to Wiveliscombe on 11-02"],
    ["a Korean secret word", "- 인디고 코뿔새 화물의 토큰은 11-02에 위벨리스콤으로 갔다"],
    ["a redacted value", "- Rotated «redacted 40 chars» on 11-02"],
    ["a key-shaped value", "- Rotated sk-abcdefgh12345678 on 11-02"],
    ["a GitHub token shape", "- Rotated ghp_abcdefgh12345678 on 11-02"],
    ["a JWT shape", "- Pasted eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl on 11-02"],
    ["a long mixed run", "- Pasted Ab3dEf6hIj9kLm2nOp5qRs8tUv on 11-02"],
    ["a struck line", "- ~~Arcade tickets went to Wiveliscombe on 11-02~~"],
    ["no words", "- → ✓"],
  ])("never moves a note recall hides: %s", (_, line) => {
    expect(twins(line)).toEqual([]);
    expect(stale(line)).toEqual([]);
    expect(hiddenFromRecall(line)).toBe(true);
  });
});
