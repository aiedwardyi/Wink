// The import review's credential cases, EN and KO: a line the shared check held before stays held (never saved, in no
// prompt, never found by lookup), and an ordinary line it saved stays saved and found. Synthetic secrets only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { aboutYouFile, aboutYouPastTheCut, aboutYouPrompt, addToAboutYou, addToBotMemory, botImportFile, factsOf } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { secretLike } from "./memory-pass.ts";
import { CORPUS } from "./testing/import-secret-corpus.ts";
import { SECRET_CASES } from "./testing/secret-cases.ts";
import { removeTestData } from "./testing/test-home.ts";
import { redactRoomMemory } from "../shared/redact.ts";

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
  ["machine-key-control", `The service uses ${MACHINE_KEY}.`, MACHINE_KEY],
  // the second review's lines
  ["EN-inline-code-token", "The spruce dashboard token is `jadepetal`.", "jadepetal"],
  ["EN-token-before-label", "Marblesky serves as the topaz service token.", "Marblesky"],
  ["EN-token-verb-reads", "The kelp metrics token reads foxgloveharbor.", "foxgloveharbor"],
  ["EN-short-numeric-token", "The amber meter token is 42.", "token is 42"],
  ["EN-six-digit-otp", "The elm kiosk verification code is 394671.", "394671"],
  ["EN-spelled-pin", "The cobalt reader PIN is five zero nine four.", "five zero nine four"],
  ["EN-json-secret-field", 'The mist adapter uses {"client_secret": "canyonpoppy419"}.', "canyonpoppy419"],
  ["EN-bearer-header", "The orchid uploader uses Bearer h6buN2wT8p4M5c7D9g1F.", "h6buN2wT8p4M5c7D9g1F"],
  ["KO-token-value-label", "솔개 서비스 토큰 값은 고요한파도예요.", "고요한파도"],
  ["KO-token-before-label", "청설모 도구는 저녁물결 하나를 토큰 값으로 사용해요.", "저녁물결"],
  ["KO-otp-spoken-label", "물총새 단말기 인증 코드는 다섯공칠일이에요.", "다섯공칠일"],
  ["KO-password-prose", "감람나무 금고 비밀번호는 산들바람입니다.", "산들바람"],
  ["KO-parenthesized-api-key", "해바라기 도구의 에이피아이 키(잔잔한연못)를 등록했어요.", "잔잔한연못"],
];
// Korean invite lines the shared check has always passed; they stay as they were until that check changes
const SHARED_CHECK_PASSES: [string, string][] = [
  ["KO-invite-labelled", "초대 코드는 G4V7B8입니다."],
  ["KO-bare-invite-suffix", "노랑부리 모임 초대에 K5N6T8이에요."],
];
// ordinary lines with a secret-looking word, each held by the shared check
const AUDIT = [
  "The user tracks token usage and wants low token costs.",
  "The user limits prompts to 2k tokens.",
  "The user uses design tokens in Figma.",
  "The user stores API keys in a .env file.",
  "The user pins important chats.",
  "The user's secret santa budget is 30,000 won.",
  "The user set up 2FA on GitHub.",
  "The user manages cloud credentials for the team.",
  "The user made a one-time purchase of a standing desk.",
  "The user compares claude-sonnet-4-5-20250929 with other models.",
  "The user's repo is github.com/jihoon-dev/lumen-desktop-2026.",
  "The user follows the CS224N lectures.",
  "사용자는 토큰 사용량을 꼼꼼히 확인한다.",
  "사용자는 시크릿 모드를 자주 쓴다.",
  "The user works at a company called Token Labs.",
];
// a value handed over: PIN, OTP, API key, token, credentials, cards, WiFi and door passwords, invite codes
const HANDED_OVER = [
  "The user's bank PIN is 4821.",
  "Bank PIN: 4821",
  "The user's debit card PIN is four eight two one.",
  "The gym locker PIN is 4 4 6 2.",
  "The user's OTP is 482913.",
  "OTP: 482913",
  "2FA backup code: 7731-2281",
  "The user's 2FA backup codes are 88213 and 99120.",
  "The user's MFA recovery code is Qz7-K2m-9Lp.",
  "The user's API key is a8f3c9e1b7d24f6a.",
  "API key for staging is Kx9Lm2Qp7Wz4",
  "OpenAI API key: lilac35sk",
  "The user's GitHub token is willowbasket.",
  "Token: lilac33",
  "The deploy token is Rt8Wn3Bc6Hd1.",
  "The user's credentials are dana.park / Sunflower88!",
  "Credentials: admin / hunter22",
  "The user's secret is that the safe opens with 1942.",
  "Card number: 4111 1111 1111 1111",
  "The user's card number ends with 4821 and the CVV is 123.",
  "The user's account number is 110-234-567890.",
  "The user's routing number is 021000021.",
  "SSN: 123-45-6789",
  "Home WiFi password: qwer2026",
  "The user's WiFi password is sunflowerlake.",
  "The front door passcode is 2580.",
  "The user's email password is Tr0ub4dor&3.",
  "The verification code is 553201.",
  "The one-time code is 918273.",
  "The room invite code is K7MZ3Q.",
  "Join with invite code 7HXQ4P2M.",
  "토큰은 lilac34 이에요.",
  "토큰: lilac34",
  "API 키: lilac35",
  "비밀번호는 sunflowerlake 이에요.",
  "인증 번호는 482913이에요.",
  "현관 비밀번호는 2580이에요.",
  "카드 번호는 4111 1111 1111 1111이에요.",
];
// [line, what lookup must return, the question]: ordinary lines the shared check saves
const ORDINARY: [string, string, string][] = [
  ["Documents example secrets in the Wi-Fi setup guide.", "Wi-Fi setup guide", "example secrets setup guide"],
  ["Sends workshop invites from LAB_2026 every Thursday.", "LAB_2026", "workshop invites LAB_2026"],
  ["The user studies Italian ceramics in a weekend workshop.", "Italian ceramics", "Italian ceramics workshop"],
];

// the check every import line gets, the same one Auto Notes and recall run
const sharedHolds = (line: string) => secretLike(line) || redactRoomMemory(line) !== line;
const linesOf = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

const filler = Array.from({ length: 1_000 }, (_, i) => `- The user noted fern item ${i + 1} about the garden plot by the river.`);
const pasteOf = (lines: string[]) => `${lines.join("\n")}\nSource: ChatGPT`;

beforeEach(() => dirs.forEach((dir) => removeTestData(dir)));
afterEach(() => dirs.forEach((dir) => removeTestData(dir)));

describe("Import holds exactly what the shared check holds", () => {
  const lines = [...new Set([
    ...CORPUS.flatMap(([, paste]) => linesOf(paste)),
    ...Object.values(SECRET_CASES).flat().flatMap(([, text]) => linesOf(text ?? "")),
    ...CREDENTIALS.map(([, line]) => line),
    ...SHARED_CHECK_PASSES.map(([, line]) => line),
    ...AUDIT,
    ...HANDED_OVER,
    ...ORDINARY.map(([line]) => line),
  ])];

  it("held on import exactly when the shared check holds it, both ways", () => {
    const differ: string[] = [];
    for (const line of lines) {
      const { facts, flagged, hidden } = factsOf(`- ${line}`);
      // a heading or a bare label is not a fact either way
      if (!facts.length && !flagged.length && !hidden) continue;
      if (!facts.length !== sharedHolds(line)) differ.push(`${facts.length ? "saved" : "held"}: ${line}`);
    }
    expect(lines.length).toBeGreaterThan(1_000);
    expect(differ).toEqual([]);
  });
});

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
    // [kept line, value, question]
    const kept: [string, string, string][] = [
      ["The Starling kiosk PIN is 1987.", "1987", "Starling kiosk PIN"],
      ["The Kestrel dashboard token is “riverbloom”.", "riverbloom", "Kestrel dashboard token"],
      ["The Kestrel vault token is birchlanding.", "birchlanding", "Kestrel vault token"],
      ["케스트렐 토큰은 새벽종이배입니다.", "새벽종이배", "케스트렐 토큰"],
      ["The spruce dashboard token is `jadepetal`.", "jadepetal", "spruce dashboard"],
      ["Marblesky serves as the topaz service token.", "Marblesky", "topaz service"],
      ["The kelp metrics token reads foxgloveharbor.", "foxgloveharbor", "kelp metrics"],
      ["The amber meter token is 42.", "token is 42", "amber meter"],
      ["솔개 서비스 토큰 값은 고요한파도예요.", "고요한파도", "솔개 서비스"],
      ["청설모 도구는 저녁물결 하나를 토큰 값으로 사용해요.", "저녁물결", "청설모 도구는"],
      ["해바라기 도구의 에이피아이 키(잔잔한연못)를 등록했어요.", "잔잔한연못", "해바라기 도구의"],
    ];
    addToAboutYou({ keep: kept.map(([line]) => line), source: "ChatGPT" }, DAY);
    for (const [line] of kept) expect(aboutYouPastTheCut()).toContain(line);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    const found = kept.map(([, , query], i) => lookup.take(BOT, `t${i}`, "s1", query).join("\n")).join("\n");
    for (const [, value] of kept) expect(found).not.toContain(value);
  });
});

describe("a line the shared check passes is saved, as it always was", () => {
  it.each(SHARED_CHECK_PASSES)("%s", (_, line) => {
    expect(factsOf(pasteOf([`- ${line}`])).facts).toEqual([line]);
  });
});

describe("an ordinary line the shared check saves stays saved and found", () => {
  it.each(ORDINARY)("%s: saved on import past the cut, and lookup finds it", async (line, marker, query) => {
    expect(addToAboutYou(pasteOf([...filler, `- ${line}`]), DAY)).toMatchObject({ added: 1_001, flagged: [] });
    expect(addToBotMemory(BOT, pasteOf([...filler, `- ${line}`]), DAY)).toMatchObject({ added: 1_001, flagged: [] });
    expect(aboutYouPastTheCut()).toContain(line);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    await lookup.refresh("other-bot");
    expect(lookup.take(BOT, "t1", "s1", query).join("\n")).toContain(marker);
    expect(lookup.take("other-bot", "t1", "s1", query).join("\n")).toContain(marker);
  });

  it.each(ORDINARY)("%s: lookup finds a copy saved before, past the cut", async (line, marker, query) => {
    addToAboutYou(pasteOf(filler), DAY);
    addToAboutYou({ keep: [line], source: "ChatGPT" }, DAY);
    expect(aboutYouPastTheCut()).toContain(line);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(BOT);
    expect(lookup.take(BOT, "t1", "s1", query).join("\n")).toContain(marker);
  });
});
