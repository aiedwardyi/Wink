import { describe, expect, it } from "vitest";

import { respellsName } from "./name-spelling.ts";

describe("a name in the other alphabet", () => {
  it.each([
    ["이서연", "I am Lee Seoyeon."], ["이서연", "Seo-yeon's PC"], ["이서연", "Seo Yeon Lee"], ["지은", "Jieun said"], ["지은", "Ji-eun said"], ["서준", "Seojun"],
    ["하늘", "Haneul"], ["김민수", "Minsoo is here"], ["박준영", "Junyoung Park"], ["최유진", "Eugene or Yujin"],
    ["Edward", "에드워드, 감사합니다."], ["Morgan", "모건님 PC에 보입니다"], ["Mina Park", "미나가 보냈어요"], ["David", "데이비드는"], ["Michael", "마이클"], ["Sarah", "사라에게"], ["John", "존님"],
  ])("finds %s in: %s", (name, text) => expect(respellsName(name, text, "")).toBe(true));

  it.each([
    ["지은", "Please join us in June. The new jeans are here."], ["서준", "See you soon, Susan is done."], ["하늘", "The hall is only half full."], ["이서연", "Someone is sure. You can sync your PC."],
    ["Morgan", "사진 12장을 모두 찾았습니다. PC에 동기화되는 대로 보입니다."], ["Mina Park", "문제 없이 많은 파일을 보냈습니다."], ["Ann", "안 돼요. 아니요, 안녕하세요."], ["Edward", "어디에 두었어요? 이따 봐요."],
  ])("does not take ordinary words for %s: %s", (name, text) => expect(respellsName(name, text, "")).toBe(false));

  // What the pattern this walk replaced answered for each of these 1,040 pairs.
  it("hears ordinary names in ordinary words as before", () => {
    const names = "Edmund,Morgan,Mina Park,David,Michael,Sarah,John,Ann,George,Christopher,Kate,Steve,Grace,Blake,Quentin,Zoe,Thomas,Phoebe,Hannah,Whitney,Jake,Luke,Rachel,Oliver,Emma,Ryan".split(",");
    const words = "에드먼드,모건님,미나가,데이비드는,마이클,사라에게,존님,앤,조지,크리스토퍼,케이트,스티브,그레이스,블레이크,퀜틴,조이,토마스,피비,한나,휘트니,제이크,루크,레이첼,올리버,엠마,라이언,안녕하세요,문제,파일을,동기화,어디에,이따,아니요,사진,회의,내일,감사합니다,존씨,존,준비".split(",");
    const heard = names.flatMap((name) => { const hits = words.filter((word) => respellsName(name, word, "")); return hits.length ? [`${name}: ${hits.join(" ")}`] : []; });
    expect(heard).toEqual([
      "Edmund: 에드먼드",
      "Morgan: 모건님",
      "Mina Park: 미나가",
      "David: 데이비드는",
      "Michael: 마이클",
      "Sarah: 사라에게 조이 제이크",
      "John: 존님 존씨",
      "George: 조지",
      "Christopher: 크리스토퍼",
      "Kate: 케이트",
      "Steve: 스티브",
      "Grace: 그레이스",
      "Quentin: 퀜틴",
      "Zoe: 조이 제이크",
      "Thomas: 토마스",
      "Phoebe: 피비",
      "Hannah: 한나",
      "Whitney: 휘트니",
      "Jake: 제이크",
      "Luke: 루크",
      "Rachel: 레이첼",
      "Emma: 엠마",
      "Ryan: 라이언",
    ]);
  });

  it("stays quick for a made-up name against a long word", () => {
    const vowels = (letters: number, last = "k") => `A${"a".repeat(letters - 2)}${last}`;
    const took = (names: readonly string[], text: string) => {
      const started = performance.now();
      const found = names.some((name) => respellsName(name, text, ""));
      return { found, quick: performance.now() - started < 1_000 };
    };
    expect(took([vowels(30)], `${"아".repeat(10)}악에게`)).toEqual({ found: true, quick: true });
    expect(took([vowels(40)], "아".repeat(40))).toEqual({ found: false, quick: true });
    const names = Array.from({ length: 20 }, (_, index) => vowels(40 - index, "z"));
    const answer = Array.from({ length: 98 }, (_, index) => "아".repeat(index + 2)).join(" ");
    expect(answer.length).toBeGreaterThan(4_900);
    expect(took(names, answer)).toEqual({ found: false, quick: true });
  });

  it("allows a spelling the source used itself", () => expect(respellsName("이서연", "Ask Seoyeon", "이서연(Seoyeon)에게 물어보세요")).toBe(false));
});
