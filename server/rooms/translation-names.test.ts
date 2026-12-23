import { describe, expect, it } from "vitest";

import { protectTranslationNames } from "./translation-names.ts";

describe("translation names", () => {
  it("restores exact Unicode and punctuation without treating name substrings as people", () => {
    const text = "Anniversary: @Ann, 이서연님, A+B [팀], Ann.";
    const protectedNames = protectTranslationNames(text, ["Ann", "이서연", "A+B [팀]", "Unmentioned"]);
    expect(protectedNames.text).toContain("Anniversary");
    expect(protectedNames.text).not.toContain("Unmentioned");
    expect(protectedNames.restore(protectedNames.text.replace(/>[^<>]*<\/name_/g, ">changed</name_"))).toBe(text);
  });

  it.each(["missing", "damaged"])("rejects %s markers", (kind) => {
    const protectedNames = protectTranslationNames("이서연", ["이서연"]);
    const result = kind === "missing" ? "Lee Seoyeon" : protectedNames.text.replace("</name_", "</broken_");
    expect(() => protectedNames.restore(result)).toThrow("translation changed name markers");
  });

  it("accepts an exact name without its tags, a repeat left out and one tag used twice", () => {
    const names = protectTranslationNames("이서연, 이서연", ["이서연"]);
    const first = names.text.split(", ")[0]!;
    for (const [answer, shown] of [["이서연 is here", "이서연 is here"], [`${first} is here`, "이서연 is here"], [`${first} and ${first}`, "이서연 and 이서연"]]) {
      expect(names.restore(answer!)).toBe(shown);
    }
  });

  it.each([
    ["an opening half", (tag: string) => `<${tag}>이서연 is here`], ["a closing half", (tag: string) => `이서연</${tag}> is here`],
    ["an escaped tag", (tag: string) => `&lt;${tag}&gt;이서연&lt;/${tag}&gt; is here`], ["a tag around a sentence", (tag: string) => `<${tag}>이서연 is here.\nAll done</${tag}>`],
    ["an invented number", (tag: string) => `이서연 <${tag}9>x</${tag}9>`], ["a shortened marker", () => "이서연 <name_0> is here"],
  ])("never lets %s through", (_label, answer) => {
    const names = protectTranslationNames("이서연", ["이서연"]);
    expect(() => names.restore(answer(/name_[a-f0-9]+_0/.exec(names.text)![0]))).toThrow("translation changed name markers");
  });

  it("leaves unrelated text and marker-like source text alone", () => {
    const text = "<name_old_0>literal</name_old_0> ready";
    const protectedNames = protectTranslationNames(text, ["Unmentioned"]);
    expect(protectedNames.hasNames).toBe(false);
    expect(protectedNames.text).toBe(text);
    expect(protectedNames.restore("Ready")).toBe("Ready");
  });

  it("hides every mention in one pass, also in a long line full of a short name", () => {
    expect(protectTranslationNames("Ann, A+B, Ann", ["Ann", "A+B"]).hiddenText.replace(/name_[a-f0-9]+_/g, "")).toBe("<0/>, <1/>, <2/>");
    const started = performance.now();
    const { hiddenText } = protectTranslationNames("A ".repeat(10_000), ["A"]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(hiddenText).toMatch(/_9999\/> $/);
  });

  it("keys the cache by protected names rather than random markers or unmentioned members", () => {
    const text = "이서연, Mina";
    const first = protectTranslationNames(text, ["이서연"]);
    expect(first.cacheKey).toBe(protectTranslationNames(text, ["Unmentioned", "이서연"]).cacheKey);
    expect(first.cacheKey).not.toBe(protectTranslationNames(text, ["이서연", "Mina"]).cacheKey);
  });
});
