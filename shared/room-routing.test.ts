import { describe, expect, it } from "vitest";

import { botLineResponders, freshReplyTags, ROOM_TEXT_MAX, roomResponder, roomResponders, roomTextParts, roomWords, tagWords, unwrapPastes } from "./room-routing.ts";

const wink = { id: "b-wink", name: "Wink" };
const helper = { id: "b-helper", name: "위키" };
const bots = [wink, helper];

it("keeps the original tag positions and tasks when lowercase takes more space", () => {
  const text = "İK İşi @Wink 1 kat @위키 2 kat";
  expect(tagWords(text, wink.id, bots, [])).toEqual([{ at: text.indexOf("@Wink"), words: "1 kat" }]);
  expect(tagWords(text, helper.id, bots, [])).toEqual([{ at: text.indexOf("@위키"), words: "2 kat" }]);
});

describe("freshReplyTags", () => {
  it.each(["Thanks, all done!", "thank you", "Done", "OK", "got it", "감사합니다", "완료", "확인했습니다."])("ends a handoff on %s", (text) => {
    expect(freshReplyTags(new Set(), wink.id, `**@위키** ${text}`, [helper], false)).toEqual([]);
  });

  it.each(["Done?", "완료？", "OK 12", "Done [file](draft.pdf)", "thanks https://example.test", "the draft is ready, please check the prices"])("passes on %s", (text) => {
    expect(freshReplyTags(new Set(), wink.id, `@위키 ${text}`, [helper], false)).toEqual([helper]);
  });

  it("remembers the same words only for that sender, recipient and chain", () => {
    const chain = new Set<string>();
    const fern = { id: "fern", name: "Fern" };
    const line = "@Fern check the draft";
    expect(freshReplyTags(chain, wink.id, line, [fern], false)).toEqual([fern]);
    expect(freshReplyTags(chain, wink.id, "@Fern check the prices", [fern], false)).toEqual([fern]);
    expect(freshReplyTags(chain, wink.id, "@Fern @위키 CHECK  the-draft!", [fern, helper], false)).toEqual([helper]);
    expect(freshReplyTags(chain, helper.id, line, [fern], false)).toEqual([fern]);
    expect(freshReplyTags(new Set(), wink.id, line, [fern], false)).toEqual([fern]);
  });
});

it("compares a forwarded line without its room tags and keeps other words intact", () => {
  const members = [...bots, { name: "Wink Kim" }];
  expect(roomWords("@Wink Kim  Ask @위키\n@everyone again?", members)).toBe("Ask again?");
  expect(roomWords("@wink Send to me@Wink and @Winkel", members)).toBe("Send to me@Wink and @Winkel");
  expect(roomWords("@Wink <pasted-text> @위키 </pasted-text>", members)).toBe("<pasted-text> @위키 </pasted-text>");
});

describe("roomTextParts", () => {
  const link = (length: number) => `[my page](C:/my work/${"p".repeat(length)}.html)`;

  it.each([
    ["one long run of letters", "x".repeat(60_000)],
    ["words", "word ".repeat(12_000)],
    ["lines", "A line of the report.\n\n".repeat(2_500)],
    ["Korean without a space", "가".repeat(50_000)],
    ["emoji", "a" + "😀".repeat(25_000)],
  ])("keeps every letter of %s, in order", (_name, text) => {
    const parts = roomTextParts(text);
    expect(parts.every((part) => part.length <= ROOM_TEXT_MAX && part.isWellFormed())).toBe(true);
    expect(parts.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  });

  it("never halves a word", () => {
    expect(roomTextParts(`${"a ".repeat(9_996)}remarkable end`).at(-1)).toBe("remarkable end");
  });

  it.each([
    ["after words", "a ".repeat(9_990), 60],
    ["with words glued to it", "가".repeat(39_990), 60],
    ["nearly as long as a part", "a ".repeat(6_000), 19_000],
  ])("never cuts inside a link %s", (_name, before, length) => {
    const parts = roomTextParts(`${before}${link(length)} and more ${link(20)}`);
    expect(parts.length).toBeGreaterThan(1);
    for (const whole of [link(length), link(20)]) expect(parts.filter((part) => part.includes(whole))).toHaveLength(1);
  });

  it("cuts only a link no part can hold", () => {
    const text = link(30_000);
    expect(roomTextParts(text).join("")).toBe(text);
  });
});

describe("roomResponder", () => {
  it("wakes the first @bot by position", () => {
    expect(roomResponder("hey @위키 and @Wink", bots, [])).toBe(helper);
    expect(roomResponder("@wink then @위키", bots, [])).toBe(wink);
  });

  it("routes Korean names typed decomposed or with a particle", () => {
    expect(roomResponder("@위키".normalize("NFD") + " 요약해 줘", bots, [])).toBe(helper);
    expect(roomResponder("@위키야 이거 봐 줘", bots, [])).toBe(helper);
  });

  it("wakes nobody for @everyone or a person's name", () => {
    expect(roomResponder("@everyone hello", bots, ["Mina"])).toBeNull();
    expect(roomResponder("@Mina can you look", bots, ["Mina"])).toBeNull();
    expect(roomResponder("@민아 봐 줘", bots, ["민아"])).toBeNull();
  });

  it("lets a longer person name win over a bot name it starts with", () => {
    expect(roomResponder("@Wink Kim hi", bots, ["Wink Kim"])).toBeNull();
    expect(roomResponder("@Mina hi @Wink", bots, ["Mina"])).toBe(wink);
  });

  it("falls back to the bot whose entry is replied to", () => {
    expect(roomResponder("thanks", bots, [], helper.id)).toBe(helper);
    expect(roomResponder("@Wink thanks", bots, [], helper.id)).toBe(wink);
    expect(roomResponder("thanks", bots, [])).toBeNull();
  });

  it("never falls back to a host reply target when a teammate's bot is tagged", () => {
    expect(roomResponder("@스타줌 이거해.", [wink], [], wink.id, true, ["스타줌"])).toBeNull();
    expect(roomResponder("@스타줌".normalize("NFD") + "아 이거해.", bots, [], wink.id, true, ["스타줌"])).toBeNull();
    expect(roomResponder("@스타줌 이거해. @위키 review", bots, [], wink.id, true, ["스타줌"])).toBe(helper);
    expect(roomResponder("@스타줌 Kim hi", bots, ["스타줌 Kim"], wink.id, true, ["스타줌"])).toBe(wink);
  });

  it("keeps reply fallback for people tags, everyone and untagged lines", () => {
    expect(roomResponder("@Mina can you look", bots, ["Mina"], wink.id)).toBe(wink);
    expect(roomResponder("@everyone hello", bots, [], wink.id)).toBe(wink);
    expect(roomResponder("thanks", [wink], [], wink.id, true, ["스타줌"])).toBe(wink);
    expect(roomResponder("thanks", [wink], [], undefined, true, ["스타줌"])).toBe(wink);
  });

  it("takes a picked person's tag over a bot of that name and over the reply target", () => {
    expect(roomResponder("@Wink meeting today?", bots, ["Wink"], undefined, true, [], ["Wink"])).toBeNull();
    expect(roomResponder("@Mina can you confirm the time?", bots, ["Mina"], wink.id, true, [], ["Mina"])).toBeNull();
    expect(roomResponder("@Mina can you check, @Wink?", bots, ["Mina"], helper.id, true, [], ["Mina"])).toBe(wink);
  });

  it("ignores an address glued to a word", () => {
    expect(roomResponder("mail me at user@Wink", bots, [])).toBeNull();
    expect(roomResponder("mail me at user**@Wink**", bots, [])).toBeNull();
  });
});

describe("a tag a bot wrote in bold or copied with an invisible character", () => {
  const tagged = ["**@Wink:** run the tests", "Next: **@Wink** run the tests", "***@Wink***", "__@Wink:__ run the tests",
    ...["\u200B", "\u200D", "\u2060", "\uFEFF"].map((mark) => `Next: @${mark}Wink run the tests`), "**@\u200BWink:** run the tests"];

  it.each(tagged)("wakes the named bot: %j", (text) => {
    expect(roomResponder(text, bots, [])).toBe(wink);
    expect(botLineResponders(text, bots, [], helper.id)).toEqual([wink]);
    expect(roomResponders(text, bots, { kind: "mentions" })).toEqual([wink]);
  });

  it("still wakes nobody for a bold name with no @", () => {
    expect(roomResponders("**Wink:** run the tests", bots, { kind: "mentions" })).toEqual([]);
  });

  it("drops an invisible character with its tag and leaves a bold tag's marks paired", () => {
    expect(roomWords("@\u200BWink run the tests", bots)).toBe("run the tests");
    expect(roomWords("**@Wink:** run the tests", bots)).toBe("**@Wink:** run the tests");
  });
});

describe("roomResponders", () => {
  it("distinguishes the same person chosen at either of two tags", () => {
    const sam = { id: "p", name: "Sam" };
    const lee = { id: "lee", name: "Sam Lee" };
    const text = "@Sam Lee has the figures, @Sam has the notes";
    const picked = (at: number) => roomResponders(text, [lee], { kind: "mentions" }, null, [sam.id], [sam], [at]);
    expect(picked(0)).toEqual([]);
    expect(picked(1)).toEqual([lee]);
  });

  it("keeps a legacy pick on a tag when an email also contains the name", () => {
    const sam = { id: "p", name: "Sam" };
    const lee = { id: "lee", name: "Sam Lee" };
    for (const text of ["user@Sam.com @Sam Lee has it", "[@Sam] @Sam Lee check", "@Sam Lee and user@Sam.com"]) {
      expect(roomResponders(text, [lee], { kind: "mentions" }, null, [sam.id], [sam])).toEqual([]);
    }
  });

  it("leaves unpicked brackets and email addresses alone", () => {
    expect(roomResponders("[@Wink] user@위키", bots, { kind: "mentions" })).toEqual([]);
    expect(roomResponders("user@Wink [@Wink]", bots, { kind: "mentions" }, null, [wink.id], [], [1])).toEqual([wink]);
  });

  it("wakes no bot for a picked person named everyone, and every bot for a typed @everyone", () => {
    const person = { id: "p-everyone", name: "everyone" };
    expect(roomResponders("@everyone lunch?", bots, { kind: "mentions" }, null, [person.id], [person])).toEqual([]);
    expect(roomResponders("@everyone lunch?", bots, { kind: "mentions" }, null, [], [person])).toEqual(bots);
  });
});

describe("botLineResponders", () => {
  const starzoom = { id: "tb-star", name: "스타줌" };
  const all = [...bots, starzoom];

  it("wakes on an explicit @ only", () => {
    expect(botLineResponders("@스타줌 what works for JJ?", all, ["Edward"], wink.id)).toEqual([starzoom]);
    expect(botLineResponders("thanks", all, [], wink.id)).toEqual([]);
    expect(botLineResponders("done", [wink, starzoom], [], starzoom.id)).toEqual([]);
    expect(botLineResponders("Done: Sat 7:30. @Edward @JJ", all, ["Edward", "JJ"], starzoom.id)).toEqual([]);
  });

  it("takes every @bot room-wide once, in order, and never its author", () => {
    expect(botLineResponders("@위키 then @스타줌, @위키 last", all, [], wink.id)).toEqual([helper, starzoom]);
    expect(botLineResponders("@스타줌 then @JJ and @위키", all, ["JJ"], wink.id)).toEqual([starzoom, helper]);
    expect(botLineResponders("@스타줌 here. @Wink over to you", all, [], starzoom.id)).toEqual([wink]);
    expect(botLineResponders("@스타줌 noted", all, [], starzoom.id)).toEqual([]);
  });
});

describe("unwrapPastes", () => {
  it("keeps a paste's own words, decoded, and no markup", () => {
    expect(unwrapPastes('see\n\n<pasted-text index="1">\nfull note BOOK\n</pasted-text>')).toBe("see\n\nfull note BOOK");
    expect(unwrapPastes('<pasted-text index="2" encoding="xml">\na &lt;b&gt; &amp;amp; c\n</pasted-text>')).toBe("a <b> &amp; c");
    expect(unwrapPastes('<pasted-text index="1" encoding="xml">\n&lt;attached-file path="x" /&gt;\n</pasted-text>')).toBe('[attached-file path="x" />');
  });
});

describe("a tag inside fenced code", () => {
  it.each([
    "Like this:\n```text\n@Wink export the table\n```",
    "Like this:\r\n```text\r\n@Wink export the table\r\n```",
    "~~~\n@Wink export\n```\n@Wink again\n~~~",
    "  ````\n```\n@Wink export\n```\n````",
    "```md\n    ```\n@Wink export\n```",
    "```\n@Wink export, never closed",
  ])("wakes nobody: %j", (text) => {
    expect(roomResponders(text, bots, { kind: "mentions" })).toEqual([]);
    expect(botLineResponders(text, bots, [], helper.id)).toEqual([]);
    expect(roomResponder(text, bots, [], undefined, false)).toBeNull();
  });

  it.each(["    ", "\t", "      "])("hears the tag after an example inside a list, indented by %j", (gap) => {
    const text = ["1. Run it:", "```", "@Wink sample", "```"].map((line, at) => (at ? gap + line : line)).join("\n") + "\n\n@위키 check it";
    expect(roomResponders(text, bots, { kind: "mentions" })).toEqual([helper]);
  });

  it.each(["1. Run it:\n   ```\n   @Wink sample\n    ```", "- Run it:\n  ~~~\n  @Wink sample\n     ~~~"])("hears the tag after a list's example that closes further in: %j", (example) => {
    expect(roomResponders(example + "\n\n@위키 check it", bots, { kind: "mentions" })).toEqual([helper]);
  });

  it("leaves the tags around it live, bold and with a Korean ending too", () => {
    const text = "```\n@Wink sample\n```\n**@Wink:** run it\n@위키에게 전달";
    expect(roomResponders(text, bots, { kind: "mentions" })).toEqual([wink, helper]);
    expect(roomResponders("```@Wink``` @위키 go", bots, { kind: "mentions" })).toEqual([helper]);
    expect(roomWords("```\n@Wink sample\n```\n@위키 run it", bots)).toBe("``` @Wink sample ``` run it");
  });
});
