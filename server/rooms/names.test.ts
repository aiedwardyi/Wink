import { describe, expect, it } from "vitest";
import { checkedRoomName, guestNameTaken, joinerName, nameClash } from "./names.ts";

const TAKEN = { ok: false, error: "someone in this room already has that name" };

describe("a name that reads like somebody else's", () => {
  it.each([
    ["You", "Υου"],
    ["Niko", "ΝΙΚΟ"],
    ["Vox", "νΟΧ"],
    ["Will", "Ԝіӏӏ"],
  ])("keeps a guest from using another alphabet for %s", (person, guest) => {
    expect(guestNameTaken(guest, [person])).toBe(true);
    expect(guestNameTaken(person, [guest])).toBe(true);
  });

  it.each([
    ["a zero-width space", "Ari\u200b"],
    ["a zero-width space after a space", "Ari \u200b"],
    ["a variation selector", "A\ufe0fri"],
    ["fullwidth letters", "\uff21\uff52\uff49"],
  ])("counts as taken: %s", (_what, name) => {
    expect(checkedRoomName(name, ["Ari"])).toEqual(TAKEN);
    expect(checkedRoomName("Ari", [name])).toEqual(TAKEN);
    expect(nameClash([name], ["Ari"])).toBe(name);
    expect(joinerName(name, ["Ari"])).toBe(`${name} 2`);
  });

  it.each([
    ["You", "Υου"], ["Niko", "ΝΙΚΟ"], ["Vox", "νΟΧ"], ["Will", "Ԝіӏӏ"], ["Edward", "Edwаrd"], ["Ian", "lan"], ["Al", "AI"], ["Toma", "Тома"], ["NEIL", "Neіl"], ["Kim Lee", "Kim  Lее"],
  ])("numbers a joiner by the room code who only looks like %s", (person, twin) => {
    expect(joinerName(twin, ["Mina", person])).toBe(`${twin} 2`);
    expect(joinerName(person, [twin])).toBe(`${person} 2`);
    expect(joinerName(twin, [person, `${person} 2`])).toBe(`${twin} 3`);
  });

  it.each([
    ["Neil", "Nell"], ["NEIL", "NELL"], ["Lan", "Ian"], ["Al", "Ai"], ["Lia", "Ila"], ["Ilia", "Lila"], ["Zoë", "Zoe"], ["민지", "지민"], ["김민수", "김민서"], ["日本語", "日本"], ["さくら", "さくや"], ["José", "Jose"], ["Анна", "Alina"],
  ])("leaves %s and %s as they are", (one, other) => {
    expect(joinerName(one, [other])).toBe(one);
    expect(joinerName(other, [one])).toBe(other);
  });

  it("is numbered as Ari 2 where the plain name is typed again", () => {
    expect(joinerName("Ari", ["Ari\u200b"])).toBe("Ari 2");
    expect(joinerName("Ari", ["Ari", "\uff21\uff52\uff49 2"])).toBe("Ari 3");
  });

  it("counts an accent the same with an invisible character inside it", () => {
    expect(checkedRoomName("Jose\u200b\u0301", ["Jos\u00e9"])).toEqual(TAKEN);
  });

  it("keeps the reserved name reserved", () => {
    expect(checkedRoomName("every\u200bone", [])).toEqual({ ok: false, error: "that name is reserved" });
  });
});

it.each([
  ["a family emoji", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
  ["a name with a family emoji", "Kim \u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
  ["only an emoji with its selector", "\u2764\ufe0f"],
  ["accents", "Zo\u00eb \u00c9lodie"],
  ["Korean", "\uc9c0\ubbfc"],
  ["Japanese", "\u3055\u304f\u3089 \u30b5\u30af\u30e9"],
  ["fullwidth letters nobody else has", "\uff21\uff52\uff49"],
])("stays possible and as typed: %s", (_what, name) => {
  expect(checkedRoomName(name, ["Mina"])).toEqual({ ok: true, name });
  expect(joinerName(name, ["Mina"])).toBe(name);
  expect(nameClash([name, "Mina"])).toBeNull();
});

it("reads Korean typed as separate letters as the same name", () => {
  const korean = "\uc9c0\ubbfc";
  expect(checkedRoomName(korean.normalize("NFD"), [])).toEqual({ ok: true, name: korean });
  expect(checkedRoomName(korean.normalize("NFD"), [korean])).toEqual(TAKEN);
});

it.each(["\u200b", "\u200b\u2060 \ufeff", "\u3164", "\ufe0f"])("a name with nothing visible in it is refused, and a joiner becomes Guest", (name) => {
  expect(checkedRoomName(name, [])).toMatchObject({ ok: false });
  expect(joinerName(name, [])).toBe("Guest");
  expect(joinerName(name, ["Guest"])).toBe("Guest 2");
});
