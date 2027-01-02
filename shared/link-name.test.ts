import { describe, expect, it } from "vitest";

import { GUEST_SHORT_LINK_RE, isLinkName, linkName, mayNameLink, readShortLink, shortLink, SITE_PAGES } from "./link-name.ts";
import { TRUSTED_KOREAN, TRUSTED_WORDS } from "./trusted-words.ts";

describe("the name in a guest link", () => {
  it.each([
    ["Harbor Cafe", "harbor-cafe"],
    ["  Menu for  Harbor Café!! ", "menu-for-harbor-cafe"],
    ["Kim's & Lee’s", "kims-lees"],
    ["Ｍｅｎｕ 2027", "menu-2027"],
    ["a__b--c", "a-b-c"],
  ])("%s is %s", (text, name) => expect(linkName(text)).toBe(name));

  it.each([
    ["하버 카페", "habeo-kape"],
    ["한글", "hangeul"],
    ["서울 떡볶이", "seoul-tteokboki"],
    ["신라", "sinra"],
    ["값 읽다 않", "gap-ikda-an"],
    ["꽃집", "kkotjip"],
    ["의원 회의", "uiwon-hoeui"],
    ["쌍둥이네", "ssangdungine"],
    ["2027년 메뉴 A", "2027nyeon-menyu-a"],
  ])("writes %s as %s, syllable by syllable", (text, name) => {
    expect(linkName(text)).toBe(name);
    expect(linkName(text.normalize("NFD"))).toBe(name);
  });

  it("is group when nothing is left", () => {
    for (const text of ["", "  ", "🎉🎉", "---", "日本", "ㅋㅋ"]) expect(linkName(text)).toBe("group");
  });

  it("is never too short, never too long, and ends at a whole word where it can", () => {
    expect(linkName("AI")).toBe("ai-group");
    expect(linkName("the new spring menu for our harbor cafe")).toBe("the-new-spring-menu-for-our");
    expect(linkName("x".repeat(50))).toBe("x".repeat(32));
    for (const text of ["a", "ab", "한", "a b", "x".repeat(31) + " yy", "download"]) expect(isLinkName(linkName(text)), text).toBe(true);
  });

  it("leaves every page of the site to the site", () => {
    for (const page of SITE_PAGES) {
      expect(isLinkName(page), page).toBe(false);
      expect([`${page}-group`, "group"], page).toContain(linkName(page));
    }
    expect(linkName("Download")).toBe("download-group");
  });

  it.each([
    "KB Bank", "kb-card", "국민은행", "국민은행 카페", "신한 카드", "카카오뱅크 고객센터", "토스", "쿠팡 배송", "우체국 택배", "경찰청", "국세청 환급", "Naver Pay", "PayPal", "Paypa1 help", "g00gle", "Tax Office", "my login",
    "L0gin now", "본인 인증", "Coupang", "Wink support",
  ])("borrows no trust: %s is group", (text) => expect(linkName(text)).toBe("group"));

  it("takes a word that borrows trust only as a whole part", () => {
    for (const name of ["bankside-cafe", "cardinal-club", "taxonomy", "discord-tossers", "uri-gajok", "habeo-kape"]) expect(linkName(name)).toBe(name);
  });

  it("finds every word of the list in the name it makes", () => {
    for (const word of [...TRUSTED_WORDS, ...TRUSTED_KOREAN]) expect(linkName(`${word} harbor`), word).toBe("group");
    for (const word of TRUSTED_WORDS) expect(word).toMatch(/^[a-z0-9]+$/);
    for (const word of TRUSTED_KOREAN) expect(word).toMatch(/^[가-힣0-9]+$/);
  });

  it("stays the same when it is read again", () => {
    for (const text of ["Harbor Cafe", "서울 떡볶이", "AI", "download", "", "the new spring menu for our harbor cafe", "KB Bank"]) expect(linkName(linkName(text))).toBe(linkName(text));
  });

  it("takes only its own shape", () => {
    for (const bad of ["ab", "Harbor", "a--b", "-abc", "abc-", "a b c", "x".repeat(33), "카페", "abc/def", "abc.html"]) expect(isLinkName(bad), bad).toBe(false);
  });
});

describe("the address of a guest link", () => {
  it.each(["harbor-cafe", "group", "a-b-c", "menu-2027", "cafe-k7mq2x9p", "x".repeat(32)])("is read back as %s and its code", (name) => {
    const link = shortLink(name, "k7mq2x9p");
    expect(link).toMatch(GUEST_SHORT_LINK_RE);
    expect(link).not.toContain("#");
    expect(readShortLink(new URL(link).pathname)).toEqual({ name, code: "k7mq2x9p" });
  });

  it.each([".", ",", ")", "!", "%20", "/", "./", "로", "%EB%A1%9C", "에서 봐요"])("is read when a chat takes %j into the link", (end) => {
    expect(readShortLink(`/harbor-cafe-k7mq2x9p${end}`)).toEqual({ name: "harbor-cafe", code: "k7mq2x9p" });
  });

  it.each(["Classic", "GitHub"])("gives no new link the site's own address %s, and still reads one that is out", (text) => {
    const name = text.toLowerCase();
    expect(linkName(text)).toBe(`${name}-group`);
    expect(mayNameLink(name)).toBe(false);
    expect(readShortLink(`/${name}-k7mq2x9p`)).toEqual({ name, code: "k7mq2x9p" });
  });

  it("is read as typed by hand, and only when it is whole", () => {
    expect(readShortLink("/Harbor-Cafe-K7MQ2X9P/")).toEqual({ name: "harbor-cafe", code: "k7mq2x9p" });
    for (const bad of ["/", "/harbor-cafe", "/harbor-cafe-k7mq2x", "/harbor-cafe-k7mq2x9pp", "/k7mq2x9p", "/-k7mq2x9p", "/ab-k7mq2x9p", "/privacy-k7mq2x9p", "/a/b-k7mq2x9p", "/harbor-cafe-k7mq2x90", "/harbor-cafe-k7mq2x9l", "/garden-thursday/k7mq2x9p", "/get-feedback/x", "/harbor-cafe-k7mq2x9p./x"]) expect(readShortLink(bad), bad).toBeNull();
  });
});
