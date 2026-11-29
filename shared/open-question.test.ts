import { describe, expect, it } from "vitest";

import { ANSWERED_IN_CHAT, answerText, askStates, isSentByPerson, scanQuestion } from "./open-question.ts";

const ask = { role: "bot", kind: "options", card: { askUser: true as const } };

describe("team room rows and open questions", () => {
  it("a teammate's line never closes the host's question", () => {
    const person = { role: "user", kind: "text", author: { kind: "person" } };
    expect(isSentByPerson(person)).toBe(false);
    expect(scanQuestion([ask, person])).toBe(ask);
  });

  it("the host's own room line still closes it", () => {
    const host = { role: "user", kind: "text", author: { kind: "host" } };
    expect(isSentByPerson(host)).toBe(true);
    expect(scanQuestion([ask, host])).toBeNull();
  });

  it("a call transcript line never closes it, a spoken answer sent to the bot does", () => {
    const line = { role: "user", kind: "text", call: { id: "c-0123456789ab" } };
    const answer = { role: "user", kind: "text", call: { id: "c-0123456789ab", ask: true as const } };
    expect(scanQuestion([ask, line])).toBe(ask);
    expect(scanQuestion([ask, line, answer])).toBeNull();
  });
});

describe("an answer to an older question", () => {
  it("names its question only when a newer question follows", () => {
    const older = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "Ship\n it?", staysOpen: true as const } };
    const newer = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "Which branch?", staysOpen: true as const } };
    expect(answerText([older, newer], older, "Yes")).toBe("Re: “Ship it?”\nYes");
    expect(answerText([older, newer], newer, "main")).toBe("main");
  });
});

describe("a settled card", () => {
  it("never hands a line typed past it to an older question", () => {
    const folder = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "Which folder?", staysOpen: true as const } };
    const branch = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "Which branch?", staysOpen: true as const, options: ["main", "dev"] } };
    const said = (text: string) => ({ role: "user", kind: "text", text });
    expect(scanQuestion([folder, branch, said("release")])).toBe(branch);
    expect(scanQuestion([folder, { ...branch, card: { ...branch.card, answered: ANSWERED_IN_CHAT } }, said("release")])).toBe(folder);
    const tapped = { ...branch, card: { ...branch.card, answered: "main" } };
    expect(scanQuestion([folder, tapped, said("release"), said("main")])).toBe(folder);
    expect(scanQuestion([folder, tapped, said("main"), said("src/app")])).toBeNull();
  });
});


describe("a card its asker retired", () => {
  const card = (subtitle: string, extra: object = {}) => ({ role: "bot", kind: "options", card: { askUser: true as const, subtitle, staysOpen: true as const, options: ["Now", "Later"], ...extra } });
  const said = (text: string) => ({ role: "user", kind: "text", text });

  it("reads asked again once a re-worded question replaces it", () => {
    const old = card("Release now? 8 fixes");
    const next = card("Release now? 14 fixes", { replaces: "Release now? 8 fixes" });
    expect(askStates([old, next]).get(old)).toEqual({ state: "replaced" });
    expect(scanQuestion([old, next])).toBe(next);
  });

  it("reads withdrawn with no words from the person", () => {
    const old = card("Rebase first?", { withdrawn: true });
    expect(askStates([old]).get(old)).toEqual({ state: "withdrawn" });
    expect(scanQuestion([old])).toBeNull();
  });

  it("leaves an unrelated older card and another asker's card waiting", () => {
    const region = card("Which region?");
    const theirs = { ...card("Release now? 8 fixes"), from: { botId: "max" } };
    const next = card("Release now? 14 fixes", { replaces: "Release now? 8 fixes" });
    const states = askStates([region, theirs, next]);
    expect(states.get(region)).toEqual({ state: "waiting" });
    expect(states.get(theirs)).toEqual({ state: "waiting" });
  });

  it("still takes a tap on it", () => {
    const old = card("Release now? 8 fixes");
    const next = card("Release now? 14 fixes", { replaces: "Release now? 8 fixes" });
    const tap = said(answerText([old, next], old, "Later"));
    expect(askStates([old, next, tap]).get(old)).toMatchObject({ state: "answered", reply: "Later" });
    expect(askStates([old, next, tap]).get(next)).toEqual({ state: "waiting" });
    const withdrawn = { ...card("Rebase first?", { withdrawn: "w1" }), id: "w1" };
    expect(askStates([withdrawn, { ...said(answerText([withdrawn], withdrawn, "Now")), answersCard: "w1" }]).get(withdrawn)).toMatchObject({ state: "answered", reply: "Now" });
  });

  it("never closes a card with choices the person typed past", () => {
    const old = card("Release now?");
    expect(askStates([old, said("also fix the picker")]).get(old)).toEqual({ state: "waiting" });
    const next = card("Which region?");
    expect(askStates([old, next, said("also fix the picker")]).get(old)).toEqual({ state: "waiting" });
  });

  it("never hands a line it held to an older question once withdrawn", () => {
    const name = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "What should we call it?", staysOpen: true as const } };
    const held = { id: "u1", ...said("hm") };
    const pick = { ...card("Release now?", { withdrawn: "u1" }), id: "c2" };
    const states = askStates([name, pick, held]);
    expect(states.get(name)).toEqual({ state: "waiting" });
    expect(states.get(pick)).toEqual({ state: "withdrawn" });
    expect(askStates([name, pick, held, said("Orbit")]).get(name)).toMatchObject({ state: "answered", reply: "Orbit" });
  });

  it("never takes a typed choice word, only a tap", () => {
    const withdrawn = { ...card("Rebase first?", { withdrawn: "w1" }), id: "w1" };
    expect(askStates([withdrawn, said("Now")]).get(withdrawn)).toEqual({ state: "withdrawn" });
    const old = card("Release now? 8 fixes");
    const next = { ...card("Release now? 14 fixes", { replaces: "Release now? 8 fixes", withdrawn: "n1" }), id: "n1" };
    const states = askStates([old, next, said("Later")]);
    expect(states.get(old)).toEqual({ state: "replaced" });
    expect(states.get(next)).toEqual({ state: "withdrawn" });
    expect(askStates([withdrawn, { ...said("Now"), answersCard: "w1" }]).get(withdrawn)).toMatchObject({ state: "answered", reply: "Now" });
  });

  it("holds a line sent before a withdrawal the read stops short of", () => {
    const name = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "Which folder?", staysOpen: true as const } };
    const pick = { ...card("Send it?", { withdrawn: "r1" }), id: "c2" };
    const aside = said("I am still reading.");
    expect(askStates([name, pick, aside, { id: "r1", role: "bot", kind: "text" }], 3).get(name)).toEqual({ state: "waiting" });
  });

  it("a late tap on a withdrawn card leaves the answer typed after it", () => {
    const name = { role: "bot", kind: "options", card: { askUser: true as const, subtitle: "What should we call it?", staysOpen: true as const } };
    const pick = { ...card("Release now?", { withdrawn: "c2", answered: "Now" }), id: "c2" };
    const states = askStates([name, pick, said("Orbit"), { ...said("Now"), answersCard: "c2" }]);
    expect(states.get(name)).toMatchObject({ state: "answered", reply: "Orbit" });
    expect(states.get(pick)).toMatchObject({ state: "answered", reply: "Now" });
  });
});
