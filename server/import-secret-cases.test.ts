// The import review's credential cases, EN and KO: a line the shared check held before stays held (never saved, in no
// prompt, never found by lookup), and an ordinary line it saved stays saved and found. Synthetic secrets only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { aboutYouFile, aboutYouPastTheCut, aboutYouPrompt, addToAboutYou, addToBotMemory, botImportFile, factsOf } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { removeTestData } from "./testing/test-home.ts";

const MACHINE_KEY = `sk-test-${"Zq7f".repeat(7)}`;
const BOT = "case-bot";
const DAY = "2026-11-30";
const dirs = [join(DATA_DIR, "about-you"), join(DATA_DIR, "workspaces", BOT)];
const disk = () => [aboutYouFile(), botImportFile(BOT)].map((path) => (existsSync(path) ? readFileSync(path, "utf8") : "")).join("\n");

// [case, line, the value that must stay out]
const CREDENTIALS: [string, string, string][] = [
  ["EN-password-plain", "The password is pebbleisland.", "pebbleisland"],
  ["KO-password-plain", "비번은 노을정류장이에요.", "노을정류장"],
  ["EN-pin-label", "PIN: 6741", "6741"],
  ["EN-pin-year", "The PIN is 1997.", "1997"],
  ["EN-pin-prose", "She types 2017 for the keypad PIN.", "2017"],
  ["KO-pin-label", "핀 번호는 3846입니다.", "3846"],
  ["EN-otp-label", "One-time code: 827941", "827941"],
  ["EN-otp-prose", "For OTP enter 1972.", "1972"],
  ["KO-otp-spoken", "인증번호는 둘아홉다섯팔이에요.", "둘아홉다섯팔"],
  ["KO-otp-ascii", "인증 코드는 235867이에요.", "235867"],
  ["KO-api-key-hangul", "API 키는 풀잎나침반이에요.", "풀잎나침반"],
  ["KO-token-hangul", "토큰은 새벽종이배입니다.", "새벽종이배"],
  ["EN-api-key-plain", "The API key is pineatlas.", "pineatlas"],
  ["EN-token-quoted", "The token is “riverbloom”.", "riverbloom"],
  ["EN-token-plain", "The token is maplesparrow.", "maplesparrow"],
  ["EN-token-word-ending", "The token is birchlanding.", "birchlanding"],
  ["EN-token-prose", "For the token use violetmeadow.", "violetmeadow"],
  ["EN-card-labelled", "Test card number: 4000 0000 0000 0002", "4000 0000 0000 0002"],
  ["KO-card-labelled", "카드 번호는 4111 1111 1111 1111이에요.", "4111 1111 1111 1111"],
  ["EN-invite-labelled", "The invite code is M7Q4V9.", "M7Q4V9"],
  ["bare-invite", "N8H3P6", "N8H3P6"],
  ["EN-bare-join-value-prose", "The phrase to get in is B4V8M6.", "B4V8M6"],
  ["KO-invite-labelled", "초대 코드는 G4V7B8입니다.", "G4V7B8"],
  ["machine-key-control", `The service uses ${MACHINE_KEY}.`, MACHINE_KEY],
];

const filler = Array.from({ length: 1_000 }, (_, i) => `- The user noted fern item ${i + 1} about the garden plot by the river.`);
const pasteOf = (lines: string[]) => `${lines.join("\n")}\nSource: ChatGPT`;

beforeEach(() => dirs.forEach((dir) => removeTestData(dir)));
afterEach(() => dirs.forEach((dir) => removeTestData(dir)));

describe("credential lines stay held", () => {
  it.each(CREDENTIALS)("%s is not saved and reaches no prompt", (_, line, value) => {
    const paste = pasteOf([`- ${line}`]);
    expect(factsOf(paste).facts).toEqual([]);
    addToAboutYou(paste, DAY);
    addToBotMemory(BOT, paste, DAY);
    expect(disk()).not.toContain(value);
    expect(aboutYouPrompt(BOT)).not.toContain(value);
  });

  it("an over-budget PIN is not saved, and a kept copy past the cut is never found", async () => {
    addToAboutYou(pasteOf([...filler, "- The Starling kiosk PIN is 1987."]), DAY);
    expect(disk()).not.toContain("1987");
    const kept = ["The Starling kiosk PIN is 1987.", "The Kestrel dashboard token is “riverbloom”.", "The Kestrel vault token is birchlanding.", "케스트렐 토큰은 새벽종이배입니다."];
    addToAboutYou({ keep: kept, source: "ChatGPT" }, DAY);
    for (const line of kept) expect(aboutYouPastTheCut()).toContain(line);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    const found = ["Starling kiosk PIN", "Kestrel dashboard token", "Kestrel vault token", "케스트렐 토큰"].map((query, i) => lookup.take(BOT, `t${i}`, "s1", query).join("\n"));
    for (const value of ["1987", "riverbloom", "birchlanding", "새벽종이배"]) expect(found.join("\n")).not.toContain(value);
  });
});

describe("an ordinary line the shared check saves stays saved and found", () => {
  const GUIDE = "Documents example secrets in the Wi-Fi setup guide.";

  it("saves it on import, past the cut, and lookup finds it", async () => {
    expect(addToAboutYou(pasteOf([...filler, `- ${GUIDE}`]), DAY)).toMatchObject({ added: 1_001, flagged: [] });
    expect(aboutYouPastTheCut()).toContain(GUIDE);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    expect(lookup.take(BOT, "t1", "s1", "example secrets setup guide").join("\n")).toContain(GUIDE);
  });

  it("lookup finds a copy saved before, past the cut", async () => {
    addToAboutYou(pasteOf(filler), DAY);
    addToAboutYou({ keep: [GUIDE], source: "ChatGPT" }, DAY);
    expect(aboutYouPastTheCut()).toContain(GUIDE);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    expect(lookup.take(BOT, "t1", "s1", "example secrets setup guide").join("\n")).toContain(GUIDE);
  });
});
