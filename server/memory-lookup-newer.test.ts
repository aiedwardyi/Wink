import { describe, expect, it } from "vitest";

import { buildRecallIndex, RECALL_HEADER } from "./memory-lookup.ts";
import { toldMark } from "./note-rest.ts";
import { applyPicks, currentPicks, picksBlock, PICKS_FILE, shownPicks, touchedAt } from "./picks.ts";

type Card = [key: string, picked: string, topic: string, phrase?: string];
type Pair = [query: string, old: Card, newer: Card, unrelated: Card];

const pairs: Pair[] = [
  ["van broke down",
    ["How do guests get home?", "Hire taxis", "wedding shuttle route"],
    ["Ride after the reception", "Charter a coach", "shuttle route for the wedding"],
    ["What do drivers earn?", "Pay by hour", "wedding shuttle wage"]],
  ["empty pantry",
    ["Food for the hike", "Pack pears", "trail snacks"],
    ["What goes in the daypack?", "Dried apricots", "weekend trail snacks"],
    ["Path to the summit", "Follow blue paint", "trail markers"]],
  ["misplaced parcel",
    ["Where should the courier leave crates?", "Porch", "delivery location"],
    ["Crates: where can the courier leave them?", "Side shed", "drop point"],
    ["When should the courier leave crates?", "Before lunch", "delivery time"]],
  ["printer jam",
    ["Archive format", "Hard copies", "invoices", "save expense receipts"],
    ["Tax evidence", "Phone scans", "proof of purchase", "saving expense receipts"],
    ["Meal allowance", "Up to twelve", "expense limit", "expense receipts cap"]],
  ["missing oars",
    ["Who checks the boats?", "River crew", "fleet maintenance", "canoe inspection duty"],
    ["Morning rounds", "Dock staff", "safety lead", "canoe inspection duty"],
    ["Sailboat repairs", "Club members", "mast maintenance", "sailboat inspection duty"]],
  ["frozen projector",
    ["Room 12 display", "Use the wall", "room 12 screen"],
    ["Screen for room 12", "Install a monitor", "screen in room 12"],
    ["Screen for room 21", "Rent a television", "screen in room 21"]],
  ["torn envelope",
    ["How to ship the posters", "Flat mailer", "print packaging"],
    ["Shipping posters", "Cardboard tube", "artwork dispatch"],
    ["How to ship the mugs", "Bubble wrap", "ceramic packaging"]],
  ["burnt crust",
    ["Oven setting", "Low heat", "sourdough baking temperature"],
    ["Heat for the loaf", "Medium heat", "baking sourdough temperature"],
    ["Timer for the loaf", "Half an hour", "sourdough baking duration"]],
  ["midnight ringing",
    ["Who covers pager duty?", "Desk lead", "overnight calls"],
    ["Who is covering pager duty?", "Floor manager", "emergency roster"],
    ["When is pager duty?", "Friday", "overnight schedule"]],
  ["dripping hose",
    ["Irrigation timer", "Sunrise", "garden routine", "water tomato seedlings"],
    ["Sprinkler schedule", "After sunset", "vegetable care", "watering tomato seedlings"],
    ["Greenhouse lighting", "Six hours", "lamp timer", "light tomato seedlings"]],
  ["관객 불만",
    ["입장 순서", "선착순", "공연 좌석 배정"],
    ["자리 정하는 법", "추첨", "공연의 좌석 배정"],
    ["매표 방식", "현장 판매", "공연 좌석 판매"]],
  ["냉장고 고장",
    ["간식 메뉴", "수박", "야유회 과일"],
    ["후식으로 뭘 살까", "귤 한 상자", "봄 야유회 과일"],
    ["마실 것", "보리차", "야유회 음료"]],
  ["안내판 분실",
    ["동창회는 어디에서 열어?", "시청 광장", "친구 모임 장소"],
    ["어디에서 동창회를 열어?", "강변 공원", "행사 위치"],
    ["동창회는 언제 열어?", "토요일 오후", "친구 모임 날짜"]],
  ["빈 상자",
    ["반품 접수", "편의점", "반송 장소", "택배 수거 지점"],
    ["물건 돌려주기", "경비실", "물품 반환", "택배의 수거 지점"],
    ["기사 방문", "낮 열두 시", "방문 일정", "택배 수거 시간"]],
  ["바닥 얼룩",
    ["복도 당번", "총무", "청소 인력", "현관 청소 담당"],
    ["출입구 관리", "야간 직원", "근무 배치", "현관 청소 담당"],
    ["교실 당번", "반장", "교내 인력", "교실 청소 담당"]],
  ["창문 파손",
    ["교실 17 커튼", "흰색", "교실 17 가림막"],
    ["17 교실의 커튼", "연두색", "17 교실의 가림막"],
    ["18 교실의 커튼", "남색", "18 교실의 가림막"]],
  ["필름 부족",
    ["졸업 사진은 어디에 보관할까", "외장 디스크", "학창 시절 기록"],
    ["졸업 사진을 어디에 보관할까", "온라인 앨범", "추억 저장"],
    ["가족 사진은 어디에 보관할까", "책장", "집안 기록"]],
  ["강아지 구토",
    ["사료 급여량", "반 컵", "강아지 식사 분량"],
    ["한 끼에 얼마나 줄까", "한 컵", "강아지의 식사 분량"],
    ["밥 주는 시각", "아침 일곱 시", "강아지 식사 시간"]],
  ["빗물 누수",
    ["누가 천막을 설치해?", "운동부", "축제 준비팀"],
    ["천막 설치는 누가 해?", "방송부", "작업 담당자"],
    ["천막 설치는 언제 해?", "일요일", "축제 준비일"]],
  ["목소리 떨림",
    ["낭독 원고", "동화", "연습 자료", "발표 대본 선택"],
    ["무대에서 읽을 글", "수필", "공연 내용", "발표 대본을 선택"],
    ["인쇄 담당", "편집부", "복사 업무", "발표 대본 인쇄"]],
];

const newerLabel = /\b(newer|newest|latest|current|updated|a later one)\b(?! change:)/i;

async function recall(query: string, cards: Card[], held?: "front" | "told" | "marked", tweak?: string) {
  const text = applyPicks("", cards.flatMap(([key, picked], n) => {
    const at = new Date(2026, 2, 2 + 28 * n, 12).getTime();
    const changes = tweak ? [{ kind: "tweak" as const, key, said: tweak, at: at + 60_000 }] : [];
    return [{ kind: "pick" as const, key, picked, said: "", at }, ...changes];
  }))!.text;
  const entries = currentPicks(text);
  expect(entries).toHaveLength(cards.length);
  const latest = entries.find((entry) => entry.key === cards.at(-1)![0])!;
  const hints = new Map<string, { topic: string; keys: string[] }>();
  for (const entry of entries) {
    if (held && entry === latest) continue;
    const [key, , topic, phrase] = cards.find(([name]) => name === entry.key)!;
    hints.set(entry.id, { topic, keys: [key === cards[0]![0] ? query : "", phrase ?? ""].filter(Boolean) });
  }
  const front = held === "front" || held === "told" ? picksBlock(text, Infinity, Date.now(), new Set(hints.keys())) : "";
  if (held === "front" || held === "told") expect(front).toContain(latest.picked);
  const file = { source: `memory/${PICKS_FILE}`, tier: 0 as const, text, mtime: 0 };
  const index = await buildRecallIndex([file], new Set(), shownPicks(held === "front" ? front : ""), hints);
  try {
    const marks = new Set(held === "marked" ? [toldMark(latest)] : []);
    return index.choices!(query, {}, held === "told" ? front : undefined, marks, new Set()).map(({ source, date, text }) => `- ${source}, ${date}: ${text}`);
  } finally {
    index.close();
  }
}

describe("a later choice about the same thing", () => {
  it.each(pairs)("leads the earlier match for %s", async (query, old, newer) => {
    const rows = await recall(query, [old, newer]);
    expect(rows[0]).toContain(newer[1]);
    expect(rows[0]).toMatch(newerLabel);
    expect(rows[1]).toContain(old[1]);
  });

  it.each(pairs)("leaves a different decision out for %s", async (query, old, _, unrelated) => {
    const rows = await recall(query, [old, unrelated]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(old[1]);
    expect(rows[0]).not.toMatch(newerLabel);
  });

  const [query, old, newer] = pairs[2]!;
  it.each(["front", "told"] as const)("says the newer answer again beside the older one when it is in the prompt (%s)", async (held) => {
    const rows = await recall(query, [old, newer], held);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(newer[1]);
    expect(rows[1]).toContain(old[1]);
    for (const row of rows) expect(row).toMatch(newerLabel);
  });

  it("never repeats the marked answer or presents the old one as current", async () => {
    const rows = await recall(query, [old, newer], "marked");
    expect(rows.join("\n")).not.toContain(newer[1]);
    if (rows.length) expect(rows[0]).toMatch(newerLabel);
  });

  it("keeps only the newest answer when the pair would overflow", async () => {
    const large = ([key, picked, ...rest]: Card): Card => [key, `${picked} ${"가나다".repeat(120)}끝`, ...rest];
    const tweak = `${"다른 문장".repeat(76)}끝`;
    const rows = await recall(query, [large(old), large(newer)], undefined, tweak);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(large(newer)[1]);
    expect(rows[0]).toContain(tweak);
    expect(rows[0]).toMatch(newerLabel);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
  });

  it("keeps every later answer that fits, newest first", async () => {
    const last: Card = ["Where can a courier leave the crates?", "Loading bay", "receiving area"];
    const rows = await recall(query, [old, newer, last]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain(last[1]);
    expect(rows[1]).toContain(newer[1]);
    expect(rows[2]).toContain(old[1]);
  });

  it("keeps the newest answer when more than ten updates compete", async () => {
    const changes = Array.from({ length: 22 }, (_, n): Card => [`Crate drop ${n}`, `Locker ${n}`, old[2]]);
    const rows = await recall(query, [old, ...changes]);
    expect(rows).toHaveLength(10);
    expect(rows[0]).toContain("Locker 21");
    expect(rows[0]).toMatch(newerLabel);
  });
});

describe("a replacement named by a night", () => {
  const records = [
    ["After the concert", "Charter a coach", "transport"],
    ["귀가 방법", "지하철 이용", "막차"],
    ["Midnight ride", "Book taxis", "airport pickup"],
    ["숙소 이동", "호텔 셔틀", "정류장"],
    ["Dinner departure", "Take the tram", "return trip"],
    ["손님 배웅", "직접 운전", "주차장"],
    ["Last leg", "Call a van", "car service"],
    ["야간 일정", "근처에서 숙박", "객실"],
  ] as const;
  const query = "stranded audience";
  type State = "front" | "told" | "marked" | "missing" | "withheld" | "oversize" | "private";

  async function linked(count: number, state?: State) {
    const text = applyPicks("", records.slice(0, count).flatMap(([key, picked], n) => {
      const at = new Date(2026, 1, 1 + n * 21, 12).getTime();
      const last = n === count - 1;
      const tweaks = last && state === "oversize" ? ["가", "나", "다", "라"].map((word, i) =>
        ({ kind: "tweak" as const, key, said: word.repeat(390), at: at + (i + 1) * 60_000 })) : [];
      return [{ kind: "pick" as const, key, picked: last && state === "withheld" ? "Private key" : picked, said: "", at }, ...tweaks];
    }))!.text;
    const entries = currentPicks(text);
    expect(entries).toHaveLength(count);
    const ids = records.slice(0, count).map(([key]) => entries.find((entry) => entry.key === key)!.id);
    const latest = entries.find((entry) => entry.id === ids.at(-1))!;
    if (state === "oversize") expect(Buffer.byteLength(latest.tweaks.map(({ said }) => said).join(""))).toBeGreaterThan(4096);
    const hints = new Map<string, { topic: string; keys: string[]; by?: string[] }>();
    for (const [n, id] of ids.entries()) {
      const by = ids[n + 1];
      if (by) hints.set(id, { topic: records[n]![2], keys: n ? [] : [query], by: [state === "missing" && n === count - 2 ? "2026-09-01 12:00" : by] });
    }
    const front = picksBlock(text, Infinity, Date.now(), new Set(hints.keys()));
    const marks = new Set(state === "marked" ? [toldMark(latest)] : []);
    const file = { source: `memory/${PICKS_FILE}`, tier: 0 as const, text, mtime: 0 };
    const index = await buildRecallIndex([file], new Set(), shownPicks(state === "front" ? front : ""), hints);
    try {
      const context = state === "private" ? { shared: shownPicks(picksBlock(text, Infinity, Date.now(), new Set([latest.id]))) } : {};
      return index.choices!(query, context, state === "told" ? front : undefined, marks, new Set()).map(({ text }) => text);
    } finally {
      index.close();
    }
  }

  it.each([2, 3, 8])("follows the links across %i differently named choices, newest first", async (count) => {
    const rows = await linked(count);
    const expected = records.slice(0, count).reverse();
    expect(rows).toHaveLength(expected.length);
    for (const [n, [, picked]] of expected.entries()) expect(rows[n]).toContain(picked);
    expect(rows[0]).toMatch(newerLabel);
  });

  it.each(["front", "told", "marked"] as const)("recognizes the end of a chain already held (%s)", async (state) => {
    const rows = await linked(3, state);
    if (state === "marked") expect(rows.join("\n")).not.toContain(records[2][1]);
    else expect(rows[0]).toContain(records[2][1]);
    for (const row of rows) expect(row).toMatch(newerLabel);
  });

  it.each(["missing", "withheld", "oversize", "private"] as const)("holds back the whole chain if the last answer is %s", async (state) => {
    expect(await linked(3, state)).toEqual([]);
  });
});

it.each(["day", "minute"])("puts the later of two answers of the same %s first", async (same) => {
  const at = (n: number) => ({ at: Date.UTC(2026, 8, 1, 9) + (same === "day" ? n * 60_000 : 0), ...(same === "day" ? { binding: "unbound" as const } : {}) });
  const text = applyPicks("", [["Orchid freight", "Let the courier deliver"], ["Courier clearance", "Ask me first"]].map(([key, picked], n) => ({ kind: "pick" as const, key: key!, picked: picked!, said: picked!, ...at(n) })))!.text;
  const [older, later] = currentPicks(text);
  expect(touchedAt(older!)).toBe(touchedAt(later!));
  const index = await buildRecallIndex([{ source: `memory/${PICKS_FILE}`, tier: 0 as const, text, mtime: 0 }], new Set(), new Set(), new Map([[older!.id, { topic: "gate access", keys: ["orchid gatehouse"], by: [later!.id] }]]));
  const rows = index.choices!("orchid gatehouse", {}, undefined, new Set(), new Set()).map((hit) => hit.text);
  index.close();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatch(/newer answer.*Ask me first/);
});

const tapped = (at: number): object => ({ tapped: true, binding: { at, thread: "t", questionId: `q${at}`, messageId: `m${at}`, files: [], overPictures: [], named: true } });

describe("what the card asked", () => {
  const ask = "May the staff share the marigold stencil only for the school fundraiser?";
  const more = Array.from({ length: 9 }, (_, n) => ({ key: `Orchid shelf ${n}`, picked: `Board ${n}`, said: `Board ${n}`, asked: `Orchid shelf ${n}, which board goes beside the lantern?` }));
  const heard = async (query: string, { front = "", shared, cards = [] }: { front?: "" | "title" | "question"; shared?: boolean; cards?: { key: string; picked: string; said: string; asked: string }[] } = {}) => {
    const text = applyPicks("", [{ key: "Orchid printing", picked: "Yes, share the design", said: "Yes, share the design", asked: ask }, ...cards].map((card, n) => ({ kind: "pick" as const, ...card, at: Date.UTC(2026, 8, 1) + n * 60_000, ...tapped(Date.UTC(2026, 8, 1) + n * 60_000) })))!.text;
    const entries = currentPicks(text);
    const line = front && `${picksBlock(text).split("\n")[0]}\n- ${front === "title" ? "Orchid printing" : ask} (09-01): Yes, share the design`;
    const index = await buildRecallIndex([{ source: `memory/${PICKS_FILE}`, tier: 0 as const, text, mtime: 0 }], new Set(), shownPicks(line), new Map(entries.map((entry) => [entry.id, { topic: entry.key, keys: [] }])));
    try {
      const hits = index.choices!(query, shared ? { shared: shownPicks(`${picksBlock(text).split("\n")[0]}\n- Orchid printing (09-01): Yes, share the design`) } : {}, undefined, new Set(), new Set());
      expect(Buffer.byteLength([RECALL_HEADER, ...hits.map((hit) => `- ${hit.source}, ${hit.date}: ${hit.text}`)].join("\n"))).toBeLessThanOrEqual(4096);
      return hits.map((hit) => hit.text);
    } finally {
      index.close();
    }
  };
  const whole = `Orchid printing (the card asked: ${ask}): Yes, share the design`;

  it("stands behind the title of an answer that is sent", async () => {
    expect(await heard("orchid printing")).toEqual([whole]);
    expect(await heard("marigold stencil")).toEqual([whole]);
  });

  it("comes with the answer in front once the message names a word only the question has", async () => {
    expect(await heard("marigold stencil", { front: "title" })).toEqual([whole]);
    expect(await heard("orchid printing", { front: "title" })).toEqual([]);
    expect(await heard("marigold stencil", { front: "question" })).toEqual([]);
  });

  it("is not for a group whose brief shows the title alone", async () => {
    expect((await heard("marigold stencil", { shared: true })).join()).not.toMatch(/fundraiser|card asked/);
  });

  it("takes no answer's place and no more than is left of the 4 KB", async () => {
    const long = more.map((card, n) => ({ ...card, picked: `Board ${n}. ${"wide oak ".repeat(36)}`.trim() }));
    const rows = await heard("orchid lantern stencil printing", { cards: long });
    expect(rows).toHaveLength(10);
    expect(rows.filter((row) => row.includes("the card asked: ")).length).toBeGreaterThan(0);
    expect(rows.filter((row) => !row.includes("the card asked: ")).length).toBeGreaterThan(0);
  });
});

describe("a group", () => {
  const mark = "... (cut here, the whole answer is in memory/decisions.md) ...";
  const heard = async (said: string, remarks: string[], show: (text: string) => string) => {
    const text = applyPicks("", [{ kind: "pick", key: "Catering invoice", picked: said, said, at: Date.UTC(2026, 8, 1), ...tapped(Date.UTC(2026, 8, 1)) },
      ...remarks.map((each, n) => ({ kind: "tweak" as const, key: "Catering invoice", said: each, at: Date.UTC(2026, 8, 2 + n) }))])!.text;
    const index = await buildRecallIndex([{ source: `memory/${PICKS_FILE}`, tier: 0 as const, text, mtime: 0 }], new Set(), new Set(), new Map([[currentPicks(text)[0]!.id, { topic: "meal costs", keys: ["who pays the cook"] }]]));
    try {
      return index.choices!("who pays the cook", { shared: shownPicks(show(text)) }, undefined, new Set(), new Set()).map((hit) => hit.text).join("\n");
    } finally {
      index.close();
    }
  };
  const remarks = ["Pay from my personal savings", "Put this on hold", "Use the team budget"];

  it("hears of an answer only the remarks its own short card shows", async () => {
    const short = (text: string) => `${picksBlock(text).split("\n")[0]}\n- Catering invoice (09-01): Charge the office + now: "Use the team budget" (09-04) (+2 tweaks on file)`;
    const got = await heard("Charge the office", remarks, short);
    expect(got).toContain("Use the team budget");
    expect(got).not.toContain("personal savings");
    expect(got).not.toContain("on hold");
    expect(await heard("Charge the office", remarks, picksBlock)).toContain("personal savings");
  });

  it("hears nothing more of an answer that stands cut in its brief", async () => {
    const said = `Charge the office. ${"Keep the paper slip. ".repeat(40)}My savings account is the last resort. ${"Keep the paper slip. ".repeat(40)}Only under 90 dollars.`;
    const cut = (text: string) => picksBlock(text).split("\n").map((line) => (line.startsWith("- ") ? line.slice(0, 200) + mark + line.slice(-100) : line)).join("\n");
    expect(await heard(said, [], picksBlock)).toContain("last resort");
    expect(await heard(said, [], cut)).toBe("");
  });
});

describe("which question a later answer replaces", () => {
  const short: [string, Card, Card][] = [
    ["damaged parcel", ["Delivery destination", "Atrium", "drop zone", "courier dropoff"], ["Van unloading", "Vestibule", "reception desk", "courier dropoff"]],
    ["기차 연착", ["도착 지점", "주차장", "만남 장소", "손님 픽업"], ["마중 위치", "광장", "자동차 대기", "손님 픽업"]],
    ["missing scarf", ["Winter coats", "Cedar rack", "cloakroom", "jacket storage"], ["Rain gear", "Small cupboard", "jacket storage"]],
    ["weekend plans", ["Pet handoff", "Anna", "night care", "puppy sitter"], ["Who is our puppy sitter?", "Zoe", "animal care"]],
    ["rental return", ["Key handover", "Mailbox", "visitor access", "spare keys"], ["Backup copies", "Locker", "entry supplies", "apartment spare keys"]],
  ];

  it.each(short)("finds the later answer through a two-word phrase for %s", async (query, old, newer) => {
    const rows = await recall(query, [old, newer]);
    expect(rows[0]).toContain(newer[1]);
    expect(rows[0]).toMatch(newerLabel);
  });

  it("follows a title match through a later phrase match", async () => {
    const rows = await recall("scratch marks", [
      ["Grand piano location", "Staircase", "stage seating"],
      ["Location for grand piano", "Doorway", "event planning", "concert instrument placement"],
      ["Performance spot", "Alcove", "music venue", "concert instrument placement"],
    ]);
    expect(rows[0]).toContain("Alcove");
    expect(rows[1]).toContain("Doorway");
  });

  it("keeps the wing qualifier when several titles match in different orders", async () => {
    const rows = await recall("faded fabric sample", [
      ["North wing curtain fabric", "Cotton", "atrium"],
      ["Curtain fabric for north wing", "Linen", "corridor"],
      ["South wing curtain fabric", "Polyester", "drapery"],
      ["Fabric for east wing curtain", "Wool", "window treatments"],
    ]);
    expect(rows[0]).toContain("Linen");
    expect(rows.join("\n")).not.toMatch(/Wool|Polyester/);
  });

  it("follows the venue question past the date and organizer under a shared topic", async () => {
    const rows = await recall("lost directions", [
      ["Where is the film festival?", "Harbor", "film festival"],
      ["When is the film festival?", "Saturday", "film festival"],
      ["Film festival is where?", "Station", "festival location"],
      ["Who runs the film festival?", "Mario", "film festival"],
    ]);
    expect(rows[0]).toContain("Station");
    expect(rows.join("\n")).not.toMatch(/Saturday|Mario/);
  });

  it("keeps who and when apart under one Korean topic", async () => {
    const rows = await recall("담당자 연락처", [
      ["누가 전시회 준비를 맡아", "현수", "전시회 준비"],
      ["언제 전시회 준비를 해", "내일", "전시회 준비"],
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("현수");
  });

  it("never presents the old answer alone if its replacement in front is withheld", async () => {
    const rows = await recall("courier delay", [
      ["Mail delivery time", "Noon", "mail delivery"],
      ["Delivery time for mail", "Private key", "dispatch hour"],
    ], "front");
    expect(rows.join("\n")).not.toContain("Private key");
    if (rows.length) {
      expect(rows[0]).toMatch(newerLabel);
      expect(rows[0]).toMatch(/\b(front|prompt)\b/i);
    }
  });
});
