import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { pickMark, renderResting, RESTING_FILE } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE } from "./picks.ts";
import { ensureWorkspace, workspaceDir } from "./workspace.ts";

async function fixture(phrases: string[], titles: string[] = []) {
  const botId = randomUUID();
  ensureWorkspace(botId);
  const save = (name: string, text: string) => writeFileSync(join(workspaceDir(botId), "memory", name), text);
  const text = applyPicks("", phrases.map((_, n) => ({
    kind: "pick" as const, key: titles[n] ?? `Panel ${n}`, picked: `Material ${n} selected`, said: "", at: Date.UTC(2026, 10, 2, 0, n),
  })))!.text;
  const lines = currentPicks(text).map((entry, n) => ({
    kind: "pick" as const, id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused" as const,
    back: false, mark: pickMark(entry), ...(phrases[n] ? { about: `sign ${n}`, keys: [phrases[n]!] } : {}),
  }));
  save(PICKS_FILE, text);
  save(RESTING_FILE, renderResting([{ runId: "night-1-choices", at: Date.now(), lines }]));
  const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, clock: () => 0 });
  await lookup.refresh(botId);
  return (query: string) => lookup.take(botId, "t", "c", query, "").join("\n");
}

describe("word forms in night phrases", () => {
  it.each([
    ["Where do the boots go?", "Where should the boots be kept?"],
    ["When does the heating go on?", "When should we start the heating?"],
  ])("finds the card's own question without a night phrase: %s", async (title, near) => {
    const ask = await fixture(["", ""], [title, "Display finish"]);
    expect.soft(ask(title)).toContain("Material 0 selected");
    expect.soft(ask(near)).toContain("Material 0 selected");
  });

  it.each([
    ["Header button", "hedaer buton is grey now?"],
    ["Drying boards", "ordr new dryng bords"],
    ["Header button", "haeder btuton"],
    ["Courier schedule", "cuorier shcedule"],
  ])("repairs typing errors in both words of %s", async (title, query) => {
    const ask = await fixture(["display finish", "evening lights"], [title]);
    expect(ask(query)).toContain("Material 0 selected");
  });

  it.each([
    ["Where do the boots go?", "신발 어디", "신발은 어디에?"],
    ["When does the heating go on?", "난방 언제", "난방은 언제?"],
    ["Where do the boots go?", "boots 어디", "boots는 어디에?"],
    ["When does the heating go on?", "heating 언제", "heating은 언제?"],
    ["Kitchen measures", "국물 양 조절", "국물 양을 조절해줘"],
    ["Kitchen measures", "soup 양 조절", "soup 양을 조절해줘"],
  ])("finds the English choice through its saved phrase %s / %s", async (title, phrase, query) => {
    const ask = await fixture([phrase, "evening lights"], [title]);
    expect(ask(query)).toContain("Material 0 selected");
  });

  it.each([
    ["pack boxes", "packing a box"],
    ["bake cakes", "baking a cake"],
    ["move desks", "moved a desk"],
    ["plan deliveries", "planned a delivery"],
    ["label packages", "labeling a package"],
    ["ship crates", "shipped a crate"],
    ["order trays", "ordering a tray"],
  ])("matches %s when the person says %s", async (phrase, query) => {
    const ask = await fixture([phrase, "evening lights"]);
    expect(ask(query)).toContain("Material 0 selected");
  });

  it.each([
    ["주문", ["주문은", "주문이", "주문을", "주문에", "주문에서", "주문으로"]],
    ["업체", ["업체는", "업체가", "업체를", "업체한테"]],
  ] as const)("recognizes the particle on %s", async (noun, forms) => {
    const ask = await fixture([`${noun} 변경`, "진열대 청소"]);
    for (const form of forms) expect(ask(`${form} 변경`), form).toContain("Material 0 selected");
  });

  it.each([
    ["택배 발송", "택배를 발송했어"],
    ["계약 변경", "계약을 변경할까?"],
    ["표지 인쇄", "표지는 인쇄해줘"],
    ["창고 정리하다", "창고에서 정리했지?"],
    ["예약 취소했어요", "예약을 취소해"],
  ])("matches %s in a short message with a verb ending", async (phrase, query) => {
    const ask = await fixture([phrase, "업체 방문"]);
    expect(ask(query)).toContain("Material 0 selected");
  });

  it.each([
    ["oak", "Can you confirm the oak finish?"],
    ["유약", "새 그릇에 유약을 발라도 돼?"],
  ])("counts a single %s only when few answers mention it", async (word, query) => {
    const phrases = Array.from({ length: 60 }, (_, n) => `surface${n} treatment`);
    const rare = await fixture([`${word} ${word} coating`, ...phrases]);
    const common = await fixture(phrases.map((phrase) => `${word} ${phrase}`));
    expect(rare(query)).toContain("Material 0 selected");
    expect(common(query)).toBe("");
  });

  it("leaves everyday replies alone even beside a phrase about thanking someone", async () => {
    const ask = await fixture(["thanking sponsors", "pack boxes", "업체 변경"]);
    for (const query of ["thank", "thanks", "thanks!", "okay", "what time is it?", "알려줘"]) expect(ask(query), query).toBe("");
  });

  it("finds the card's own question when many other choices mention that one word", async () => {
    const competitors = Array.from({ length: 150 }, (_, n) => `Boots for activity ${n}`);
    const title = "Where do the boots go?";
    const ask = await fixture([title, ...competitors].map(() => ""), [title, ...competitors]);
    expect(ask(title).split("\n")[1]).toContain("Material 0 selected");
  });

  it("keeps a one-word question ahead of other mentions, including a minor typo", async () => {
    const competitors = Array.from({ length: 150 }, (_, n) => `boots for activity ${n}`);
    const ask = await fixture([...competitors, "신발 어디"], [...competitors, "Where do the boots go?"]);
    for (const query of ["Where do the boots go?", "Where do the booots go?", "신발은 어디에?"]) {
      expect.soft(ask(query).split("\n")[1] ?? "", query).toContain("Material 150 selected");
    }
  });

  it("distinguishes Korean questions about the same noun on an English card", async () => {
    const others = Array.from({ length: 150 }, (_, n) => `event${n} notice`);
    const ask = await fixture(["동창회 어디", "동창회 언제", ...others], ["Where is the reunion?", "When is the reunion?"]);
    for (const [query, n] of [["동창회는 어디였지?", 0], ["동창회가 언제야?", 1], ["reunion은 언제?", 1]] as const) {
      const rows = ask(query);
      expect.soft(rows, query).toContain(`Material ${n} selected`);
      expect.soft(rows, query).not.toContain(`Material ${1 - n} selected`);
    }
  });

  it("treats common spoken contractions like the full Korean particles", async () => {
    const ask = await fixture(["연습실 악기", "회의실 의자"]);
    for (const query of ["연습실에서는 악기를", "연습실에선 악기를", "연습실엔 악기가"]) {
      expect.soft(ask(query), query).toContain("Material 0 selected");
    }
  });
});
