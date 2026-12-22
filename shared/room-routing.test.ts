import { describe, expect, it } from "vitest";

import { botLineResponder, roomResponder, roomResponders, roomWords, unwrapPastes } from "./room-routing.ts";

const wink = { id: "b-wink", name: "Wink" };
const helper = { id: "b-helper", name: "위키" };
const bots = [wink, helper];

it("compares a forwarded line without its room tags and keeps other words intact", () => {
  const members = [...bots, { name: "Wink Kim" }];
  expect(roomWords("@Wink Kim  Ask @위키\n@everyone again?", members)).toBe("Ask again?");
  expect(roomWords("@wink Send to me@Wink and @Winkel", members)).toBe("Send to me@Wink and @Winkel");
  expect(roomWords("@Wink <pasted-text> @위키 </pasted-text>", members)).toBe("<pasted-text> @위키 </pasted-text>");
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
    expect(botLineResponder(text, bots, [], helper.id)).toBe(wink);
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
  it("wakes no bot for a picked person named everyone, and every bot for a typed @everyone", () => {
    const person = { id: "p-everyone", name: "everyone" };
    expect(roomResponders("@everyone lunch?", bots, { kind: "mentions" }, null, [person.id], [person])).toEqual([]);
    expect(roomResponders("@everyone lunch?", bots, { kind: "mentions" }, null, [], [person])).toEqual(bots);
  });
});

describe("botLineResponder", () => {
  const starzoom = { id: "tb-star", name: "스타줌" };
  const all = [...bots, starzoom];

  it("wakes on an explicit @ only", () => {
    expect(botLineResponder("@스타줌 what works for JJ?", all, ["Edward"], wink.id)).toBe(starzoom);
    expect(botLineResponder("thanks", all, [], wink.id)).toBeNull();
    expect(botLineResponder("done", [wink, starzoom], [], starzoom.id)).toBeNull();
    expect(botLineResponder("Done: Sat 7:30. @Edward @JJ", all, ["Edward", "JJ"], starzoom.id)).toBeNull();
  });

  it("takes the first @bot room-wide and never its author", () => {
    expect(botLineResponder("@위키 then @스타줌", all, [], wink.id)).toBe(helper);
    expect(botLineResponder("@스타줌 here. @Wink over to you", all, [], starzoom.id)).toBe(wink);
    expect(botLineResponder("@스타줌 noted", all, [], starzoom.id)).toBeNull();
  });
});

describe("unwrapPastes", () => {
  it("keeps a paste's own words, decoded, and no markup", () => {
    expect(unwrapPastes('see\n\n<pasted-text index="1">\nfull note BOOK\n</pasted-text>')).toBe("see\n\nfull note BOOK");
    expect(unwrapPastes('<pasted-text index="2" encoding="xml">\na &lt;b&gt; &amp;amp; c\n</pasted-text>')).toBe("a <b> &amp; c");
    expect(unwrapPastes('<pasted-text index="1" encoding="xml">\n&lt;attached-file path="x" /&gt;\n</pasted-text>')).toBe('[attached-file path="x" />');
  });
});
