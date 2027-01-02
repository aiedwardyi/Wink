import { describe, expect, it } from "vitest";
import { VISITOR_READERS } from "../../shared/visitor-words";
import { VISITOR_NAME_MAX } from "../../shared/visitors";
import { catalogs, otherName, waitWords } from "./words";

const places = (words: string) => [...words.matchAll(/\{(\w+)\}/g)].map((found) => found[1]).sort();
const { en, ko } = catalogs;
const both = (Object.keys(en) as (keyof typeof en)[]).map((key) => [key, en[key], ko[key]] as const);

describe("the guest page's words", () => {
  it("explains which marks to leave out of a name", () => {
    expect(en.nameBad).toMatch(/parentheses.*slash/i);
    expect(ko.nameBad).toMatch(/괄호.*슬래시/);
    expect(en.nameBad).toMatch(/emoji/i);
    expect(ko.nameBad).toContain("이모지");
    for (const mark of ["@", ":", "*", "#", "_"]) {
      expect(en.nameBad).toContain(mark);
      expect(ko.nameBad).toContain(mark);
    }
  });

  it.each(both)("%s fills the same places in both languages", (_key, english, korean) => {
    expect(korean).toBeTruthy();
    expect(places(korean)).toEqual(places(english));
  });

  it("never promises only what comes from now on: a guest reads back to the moment the link was made", () => {
    for (const [key, english, korean] of both) {
      expect(english, key).not.toMatch(/from now on|from here on/i);
      expect(korean, key).not.toMatch(/지금부터|이제부터|앞으로/);
    }
    for (const key of ["quiet", "start"] as const) {
      expect(en[key]).toContain("since this link was created");
      expect(ko[key]).toContain("링크를 만든 뒤에 올라온 메시지부터 볼 수 있어요");
    }
  });

  it("says at the box that other guests read along, never that only the team does", () => {
    for (const language of ["en", "ko"] as const) expect(catalogs[language].under).toContain(VISITOR_READERS[language].guest);
    expect(en.box).not.toMatch(/team/i);
    expect(ko.box).not.toContain("팀");
  });

  it("does not promise a way back through a closed link", () => {
    expect(en.left).toContain("If the link is still open");
    expect(ko.left).toContain("링크가 아직 열려 있으면");
  });

  it("names a full door, a lost net and a silent PC apart, and asks for no tap", () => {
    const said = [waitWords("busy", "Eddie"), waitWords("offline", "Eddie"), waitWords("away", "Eddie")];
    expect(new Set(said).size).toBe(3);
    expect(said.filter((words) => words.includes("Eddie's PC"))).toEqual([said[2]]);
    for (const words of said) expect(words).toMatch(/by itself/);
    for (const words of said) expect(words).not.toMatch(/\btap\b/i);
  });

  it.each([
    ["Kim", "Kim 2"],
    ["Kim 2", "Kim 3"],
    ["가".repeat(40), "가".repeat(38) + " 2"],
    ["가".repeat(39), "가".repeat(38) + " 2"],
    ["가".repeat(35) + "👩‍👧", "가".repeat(35) + " 2"],
    ["가".repeat(38) + " 9", "가".repeat(37) + " 10"],
  ])("offers a name the field takes for a taken %s", (taken, offered) => {
    expect(otherName(taken)).toBe(offered);
    expect(offered.length).toBeLessThanOrEqual(VISITOR_NAME_MAX);
    expect(offered).not.toMatch(/\p{Surrogate}/u);
  });

  it("uses no long dash", () => {
    for (const [key, english, korean] of both) expect(english + korean, key).not.toMatch(/[\u2013\u2014]/);
  });
});
