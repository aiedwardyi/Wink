import { describe, expect, it } from "vitest";

import { composeMessage, fileAttachment } from "@/lib/composer-attachments";
import { phoneOrdered, questionsHere, rowsSince, startQuestion, type StartFlow } from "@/lib/start-flow";
import type { Message } from "@/state/store";
import { appMakerId, makeLine } from "../../shared/app-maker";
import { finished, ownLines, signWords, startSign, type StartScene } from "./start-signs";
import { startWords } from "./start-words";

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
const own = { requestId: "r2", askUser: undefined, staysOpen: undefined };
const asks = question("asks", ["A menu page", "A quiz", "A timer"], own);
const photo = said("photo", { text: '<attached-image path="/tmp/cat.jpg" />\nWhat is this?' });

describe("the slim line follows \"Make me something.\"", () => {
  it.each([
    ["the names are read at once", [start], true, "n_names"],
    ["three ideas stand right under it", [start, ideas], false, "y_idea"],
    ["it is built after one pick", [start, ideas, picked], true, "n_build"],
    ["the question about the names, from 1.0.367", [start, names], false, "y_ans"],
    ["the names are read", [start, names, looked], true, "n_names"],
    ["ideas without files", [start, names, { ...looked, text: "Ideas without files" }], true, "n_think"],
    ["three ideas stand", [start, names, looked, ideas], false, "y_idea"],
    ["it is built", [start, names, looked, ideas, picked], true, "n_build"],
    ["it wants to be allowed something", [start, names, looked, question("allow", ["Allow", "Deny"], { requestId: "r1", tool: "Bash" })], true, "y_allow"],
    ["its AI asks with a card of its own", [start, asks], true, "y_idea"],
    ["that card is put to be written into", [start, question("open", [], own)], true, "y_ans"],
    ["it is built after a pick on that card", [start, { ...asks, card: { ...asks.card!, answered: "answer" } }], true, "n_build"],
    ["it wrote instead of asking", [start, row("Which one?")], false, "y_ans"],
    ["it mentioned a question", [start, row("I used the heading Why? It is ready.")], false, "y_say"],
    ["it gave the answer", [start, row("FAQ: Why? Answer below.")], false, "y_say"],
    ["it ended with a question", [start, row("어떤 색으로 할까요？\n")], false, "y_ans"],
    ["it added a smile", [start, row("Do you want it bigger? 😊")], false, "y_ans"],
    ["it offered two answers", [start, row("Do you want it bigger? (yes or no)")], false, "y_ans"],
    ["it stressed the question", [start, row("**더 크게 할까요?**")], false, "y_ans"],
    ["it quoted the question", [start, row("“Shall I start?”")], false, "y_ans"],
    ["it listed the choices", [start, row("어떤 색이 좋으세요?\n- 빨강\n- 파랑")], false, "y_ans"],
    ["it is done", [start, names, looked, ideas, picked, row("built", { text: "[Quiz](quiz.html)" })], false, "y_next"],
    ["it worked and stopped", [start, ideas, picked, row("wrote", { kind: "activity", tool: { name: "Write", ok: true, writes: ["quiz.html"] } }), row("I stopped.")], false, "y_say"],
    ["it refused after a look", [start, ideas, picked, row("read", { kind: "activity", tool: { name: "Read", ok: true } }), row("I can't make that.")], false, "y_say"],
    ["it stopped as told", [start, ideas, picked, question("typed", []), said("stop", { answersCard: "typed" }), row("Stopped.")], false, "y_say"],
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
  expect(sign({ flow: flow({ line: "friend", room: "g1" }), linked: true })).toBe("y_copy");
  expect(sign({ flow: flow({ line: "friend", room: "g1" }) })).toBe("n_here");
  expect(sign({ flow: flow({ sign: "stopped" }) })).toBe("y_again");
  expect(sign({ flow: flow({ line: "friend", room: "g1" }), friendIn: true })).toBe("n_friend");
  expect(sign({ flow: flow({ sign: "browser" }) })).toBe("y_browser");
});

it("does not show pick an AI after the bot has already replied", () => {
  expect(sign({ flow: flow({ line: undefined, sign: "ai" }), rows: [row("old"), said("hi"), row("hello")], busy: false })).toBe("y_next");
  expect(sign({ flow: flow({ line: undefined, sign: "ai" }), rows: [row("old"), said("hi")], busy: true })).toBe("n_think");
});

it.each([
  ["reads the names", [start], true, "n_names"],
  ["offers ideas", [start, ideas], false, "y_idea"],
  ["builds the pick", [start, ideas, picked], true, "n_build"],
  ["is done", [start, ideas, picked, row("built", { text: "[Quiz](quiz.html)" })], false, "y_next"],
] as const)("tells the PC what the phone that came in ordered: %s", (_name, rows, busy, expected) => {
  const scene = { rows: [row("old"), { ...start, sendId: appMakerId("scan-") }, ...rows.slice(1)], busy };
  expect(sign({ flow: flow({ line: "phone", sign: "phoneIn" }), ...scene })).toBe(expected);
  expect(sign({ flow: flow({ line: "phone", done: ["phone"] }), ...scene })).toBe(expected);
});

it("keeps the code and its sign through a late Make, even when the server replaced its row", () => {
  const code = flow({ line: "phone", sign: "scan", after: "temporary" });
  const rows = [start, { ...ideas, parentId: start.id }];
  expect(phoneOrdered(code, rows)).toBe(false);
  expect(startQuestion(code, [rows[1]!], rows)).toBeUndefined();
  expect(sign({ flow: code, rows, busy: true })).toBe("y_scan");
  expect(sign({ flow: { ...code, sign: "phoneIn" }, rows })).toBe("n_phone");
});

it("follows the row that asked, even when two Makes are in the chat", () => {
  const code = flow({ line: "phone", sign: "scan", after: start.sendId });
  const scan = { ...start, id: "scan", sendId: appMakerId("scan-") };
  const late = { ...ideas, parentId: start.id };
  const mine = { ...ideas, id: "mine", parentId: scan.id };
  const rows = [start, scan, late, mine];
  expect(startQuestion(code, [late], rows)).toBeUndefined();
  expect(startQuestion(code, [mine], rows)).toBe(mine);
  expect(startQuestion(code, [ideas], [start, scan, said("own"), ideas])).toBeUndefined();
  expect(phoneOrdered(code, [start, late])).toBe(false);
  expect(phoneOrdered(code, rows)).toBe(true);
});

it("does not count old words or pictures when the server replaces the last send", () => {
  const point = flow({ line: "point", after: "same-send" });
  const rows = [photo, said("one"), said("two"), said("saved", { sendId: "same-send" })];
  expect(ownLines(rows, point)).toBe(0);
  expect(sign({ flow: point, rows })).toBe("y_point");
});

it("leaves the dial and the pointer in charge when Make asks late", () => {
  const rows = [start, { ...ideas, parentId: start.id }];
  expect(sign({ flow: flow({ line: "model", after: start.id }), rows })).toBe("y_dial");
  expect(sign({ flow: flow({ line: "point", after: start.id }), rows })).toBe("y_point");
});

it("dismisses only the abandoned Make even when its own send arrived after the switch", () => {
  const code = flow({ line: "phone", sign: "scan", left: [start.sendId!] });
  const other = question("other", ["Yes", "No"]);
  const rows = [row("old"), start, ideas, said("own"), other];
  expect(questionsHere(code, false, [ideas, other], rows)).toEqual({ here: [other], own: [], left: [ideas] });
});

it("keeps each Make on its card when the other one asks later, and shows both questions", () => {
  const scan = { ...start, id: "scan", sendId: appMakerId("scan-") };
  const phone = { ...ideas, id: "phone", parentId: scan.id };
  const pc = { ...ideas, id: "pc", parentId: start.id };
  const rows = [scan, phone, start, pc];
  for (const [order, card] of [[scan, phone], [start, pc]] as const) {
    const current = flow({ sendId: order.sendId });
    expect(questionsHere(current, false, [phone, pc], rows)).toEqual({ here: [phone, pc], own: [card], left: [] });
    expect(sign({ flow: current, rows: [...rows, said("picked", { answersCard: pc.id }), row("built", { turnLineId: start.id, text: "[Quiz](quiz.html)" })] })).toBe(order === scan ? "y_idea" : "y_next");
  }
});

it("hides another screen's question only under the code and right after the scan, and counts no turn for it there", () => {
  const typed = { ...question("typed", []), parentId: start.id };
  const rows = [row("old"), start, typed, said("hi", { sendId: "hi", parentId: "old" })];
  for (const line of [undefined, "friend", "duo", "model", "point"] as const) expect(questionsHere(flow({ line }), false, [typed], rows).here).toEqual([typed]);
  const code = flow({ line: "phone", sign: "scan", written: ["hi"] });
  expect(questionsHere(code, false, [typed], rows)).toEqual({ here: [], own: [], left: [] });
  expect(questionsHere(undefined, true, [typed], rows)).toEqual({ here: [], own: [], left: [] });
  expect(sign({ flow: code, rows })).not.toBe("y_ans");
  const order = { ...start, id: "scan", sendId: appMakerId("scan-") };
  expect(questionsHere(code, false, [typed], [...rows, order]).here).toEqual([typed]);
});

it("asks for words, not for an idea, where the bot's question has no choices", () => {
  const typed = question("typed", []);
  expect(sign({ flow: flow(), rows: [row("old"), start, ideas, picked, typed] })).toBe("y_ans");
  expect(sign({ flow: flow(), rows: [row("old"), start, ideas, picked, typed, said("told", { answersCard: "typed" })], busy: true })).toBe("n_build");
});

it("has the phone in only once it came in, whatever the bot said meanwhile", () => {
  const rows = [row("old"), said("What is a ferry?", { sendId: "ferry" }), row("A boat.")];
  expect(sign({ flow: flow({ line: "phone", sign: "scan" }), rows })).toBe("y_scan");
  expect(sign({ flow: flow({ line: "phone", sign: "expired" }), rows })).toBe("y_new");
  expect(finished(sign({ flow: flow({ line: "phone" }), rows }))).toBe(false);
  expect(sign({ flow: flow({ line: "phone", sign: "phoneIn" }), rows })).toBe("n_phone");
  expect(sign({ flow: flow({ line: "phone", sign: "phoneIn", written: ["ferry"] }), rows })).toBe("y_next");
  expect(sign({ flow: flow({ line: "phone", done: ["phone"] }), rows })).toBe("y_next");
  expect(sign({ flow: flow({ line: "phone" }), handheld: true, rows })).toBe("y_next");
});

it("is done with a friend only once one came in, and with another AI only once it answers, whatever the bot said meanwhile", () => {
  const rows = [row("old"), said("What is a ferry?"), row("A boat.")];
  const friend = flow({ line: "friend", room: "g1" });
  expect(sign({ flow: friend, rows, linked: true })).toBe("y_copy");
  expect(finished(sign({ flow: friend, rows }))).toBe(false);
  expect(sign({ flow: friend, rows, linked: true, friendIn: true })).toBe("n_friend");
  expect(sign({ flow: { ...friend, done: ["friend"] }, rows, linked: true })).toBe("y_next");
  expect(sign({ flow: flow({ line: "model" }), rows })).toBe("y_dial");
  expect(sign({ flow: flow({ line: "model" }), rows, turned: true })).toBe("y_next");
  expect(sign({ flow: flow({ line: "model", done: ["model"] }), rows })).toBe("y_next");
});

it("asks for the picture until one was sent", () => {
  const point = flow({ line: "point" });
  const words = [row("old"), said("What is this?"), row("What is what?")];
  expect(sign({ flow: point, handheld: true, rows: words })).toBe("y_photo");
  expect(sign({ flow: point, rows: words })).toBe("y_point");
  expect(sign({ flow: point, handheld: true, rows: words.slice(0, 2), busy: true })).toBe("n_think");
  expect(sign({ flow: { ...point, sign: "send" }, handheld: true, rows: words })).toBe("y_send");
  expect(sign({ flow: point, handheld: true, rows: [row("old"), photo], busy: true })).toBe("n_look");
  expect(sign({ flow: point, handheld: true, rows: [...words, photo, row("A cat.")] })).toBe("y_more");
  expect(sign({ flow: point, handheld: true, rows: [row("old"), { ...photo, text: '<attached-file path="C:/IMG_1.HEIC" size="9" />' }, row("A cat.")] })).toBe("y_more");
});

it.each([["cat.png", "image/png"], ["cat.jpg", "image/jpeg"], ["cat.jpeg", ""], ["cat.webp", ""], ["cat", "image/png"]])("counts %s as the picture where it goes out as a file", (name, type) => {
  const sent = said("photo", { text: composeMessage("What is this?", [fileAttachment(name, `C:/files/${name}`, 9, type)]) });
  expect(sign({ flow: flow({ line: "point" }), handheld: true, rows: [row("old"), sent, row("A cat.")] })).toBe("y_more");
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
  const rows = [said("before"), row("old"), start, names, looked, said("one", { sendId: "a" }), row("answer"), said("two", { sendId: "b", placeholder: true }), said("three", { sendId: "c" }), said("elsewhere", { sendId: "d" })];
  expect(rowsSince(rows, "old")[0]).toBe(start);
  expect(ownLines(rows, flow({ written: ["a", "b", "c"] }))).toBe(2);
});

it("still counts own lines when the row a start line began after is no longer loaded", () => {
  const rows = ["a", "b", "c"].map((sendId) => said(sendId, { sendId }));
  expect(ownLines(rows, flow({ after: "row-above-the-loaded-page", written: ["a", "b", "c"] }))).toBe(3);
});

it("gives a Korean name the ending it is read with", () => {
  const name = "지민".normalize("NFD");
  expect(signWords("n_think", "ko", name)).toBe(`${name}이 생각하고 있어요`);
  expect(signWords("n_play", "ko", "하나", name)).toBe(`${name}이 게임하고 있어요`);
  expect(startWords("ko", name).lines.duo.see).toMatch(new RegExp(`^${name}은 `));
  expect(signWords("n_think", "ko", "지민")).toBe("지민이 생각하고 있어요");
  expect(signWords("n_think", "ko", "노바")).toBe("노바가 생각하고 있어요");
  expect(signWords("n_think", "ko", "Atlas")).toBe("Atlas가 생각하고 있어요");
  expect(signWords("n_play", "en", "Nova", "$&")).toBe("$& plays, Nova watches");
});
