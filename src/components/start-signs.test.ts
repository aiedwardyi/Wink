import { describe, expect, it } from "vitest";

import { rowsSince, type StartFlow } from "@/lib/start-flow";
import type { Message } from "@/state/store";
import { appMakerId, makeLine } from "../../shared/app-maker";
import { finished, ownLines, signWords, startSign, type StartScene } from "./start-signs";

const row = (id: string, patch: Partial<Message> = {}): Message => ({ id, at: 1, role: "bot", kind: "text", text: id, ...patch });
const said = (id: string, patch: Partial<Message> = {}) => row(id, { role: "user", ...patch });
const question = (id: string, options: string[], card: Partial<NonNullable<Message["card"]>> = {}) => row(id, { kind: "options", card: { title: "Q", subtitle: "Q?", options, askUser: true, staysOpen: true, ...card } });
const flow = (patch: Partial<StartFlow> = {}): StartFlow => ({ line: "build", done: [], after: "old", ...patch });
const sign = (scene: Partial<StartScene> & { flow: StartFlow }) => startSign({ rows: [], busy: false, handheld: false, ...scene });

const start = said("start", { text: makeLine.en, sendId: appMakerId() });
const names = question("names", ["Look at the names", "Ideas without files"]);
const looked = said("looked", { text: "Look at the names", answersCard: "names" });
const ideas = question("ideas", ["A menu page", "A quiz", "A timer"]);
const picked = said("picked", { text: "A quiz", answersCard: "ideas" });

describe("the slim line follows \"Make me something.\"", () => {
  it.each([
    ["the question about the names", [start, names], false, "y_ans"],
    ["the names are read", [start, names, looked], true, "n_names"],
    ["ideas without files", [start, names, { ...looked, text: "Ideas without files" }], true, "n_think"],
    ["three ideas stand", [start, names, looked, ideas], false, "y_idea"],
    ["it is built", [start, names, looked, ideas, picked], true, "n_build"],
    ["it wants to be allowed something", [start, names, looked, question("allow", ["Allow", "Deny"], { requestId: "r1" })], true, "y_allow"],
    ["it wrote instead of asking", [start, row("Which one?")], false, "y_ans"],
    ["it is done", [start, names, looked, ideas, picked, row("built")], false, "y_next"],
    ["it broke off", [start, names, looked, row("broke", { kind: "activity", tool: { name: "error" } })], false, "y_again"],
  ] as const)("%s", (_name, rows, busy, expected) => {
    expect(sign({ flow: flow(), rows: [row("old"), ...rows], busy })).toBe(expected);
  });
});

it("tells what happens on another screen, and never over what the bot asks", () => {
  expect(sign({ flow: flow({ line: "phone", sign: "scan" }) })).toBe("y_scan");
  expect(sign({ flow: flow({ line: "phone", sign: "expired" }) })).toBe("y_new");
  expect(sign({ flow: flow({ line: "phone", sign: "phoneIn" }) })).toBe("n_phone");
  expect(sign({ flow: flow({ line: "phone", sign: "phoneIn" }), handheld: true, rows: [row("old"), question("files", ["plan.pdf", "cat.jpg"])] })).toBe("y_one");
  expect(sign({ flow: flow({ line: "friend", room: "g1" }) })).toBe("y_copy");
  expect(sign({ flow: flow({ line: "friend", room: "g1" }), friendIn: true })).toBe("n_friend");
  expect(sign({ flow: flow({ sign: "browser" }) })).toBe("y_browser");
});

it("says who is at the game, and when the dial was turned", () => {
  expect(sign({ flow: flow({ line: "duo", room: "g1" }), busy: true, scoutBusy: true })).toBe("n_play");
  expect(sign({ flow: flow({ line: "duo", room: "g1" }), busy: true })).toBe("n_fix");
  expect(sign({ flow: flow({ line: "model" }) })).toBe("y_dial");
  expect(sign({ flow: flow({ line: "model" }), turned: true })).toBe("y_next");
});

it("ticks a line only once it has brought something", () => {
  expect((["y_next", "y_more", "y_play", "n_phone", "n_friend"] as const).every(finished)).toBe(true);
  expect((["n_here", "n_think", "n_build", "y_ans", "y_idea", "y_scan", "y_again", "y_copy"] as const).some(finished)).toBe(false);
});

it("counts only lines the person wrote themselves, and only since the last start", () => {
  const rows = [said("before"), row("old"), start, names, looked, said("one"), row("answer"), said("two", { placeholder: true }), said("three")];
  expect(rowsSince(rows, "old")[0]).toBe(start);
  expect(ownLines(rows, flow())).toBe(2);
});

it("gives a Korean name the ending it is read with", () => {
  expect(signWords("n_think", "ko", "지민")).toBe("지민이 생각하고 있어요");
  expect(signWords("n_think", "ko", "노바")).toBe("노바가 생각하고 있어요");
  expect(signWords("n_think", "ko", "Atlas")).toBe("Atlas가 생각하고 있어요");
  expect(signWords("n_play", "en", "Nova", "$&")).toBe("$& plays, Nova watches");
});
