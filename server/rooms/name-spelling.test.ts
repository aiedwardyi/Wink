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

  it("allows a spelling the source used itself", () => expect(respellsName("이서연", "Ask Seoyeon", "이서연(Seoyeon)에게 물어보세요")).toBe(false));
});
