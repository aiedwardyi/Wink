import { describe, expect, it } from "vitest";

import { PLAYBOOK_HOLD } from "./harness-playbook.ts";
import { heldSpawnNote } from "./held-spawns.ts";
import { composeUserTurnPrompt, duplicateReplies, inertMentions, lineWords, promptWithReply, replyExcerpt, rowsFor, transcriptText, turnReplaysTranscript } from "./replies.ts";
import type { Message } from "./store.ts";

const message = (patch: Partial<Message> = {}): Message => ({
  id: "m1",
  at: 1,
  role: "bot",
  kind: "text",
  text: "Original answer",
  ...patch,
});
it("keeps a bot's question to its owner from the group's other bots, and every row in its place", () => {
  const from = (botId: string) => ({ botId, name: botId, color: "blue" });
  const card = (id: string, botId: string, patch = {}) => message({ id, kind: "options", text: undefined, from: from(botId), card: { title: "Q", subtitle: `${id} words`, options: [`${id} words, yes`], askUser: true, ...patch } });
  const rows = [card("q1", "one"), card("q2", "two"), card("q3", "two", { askUser: undefined, requestId: "r1" }), message({ id: "m4", from: from("two") })];
  const heard = rowsFor("one", rows, rows);
  expect(heard.map((row) => row.id)).toEqual(["q1", "q2", "q3", "m4"]);
  expect(JSON.stringify(heard)).toContain("q1 words");
  expect(JSON.stringify(heard)).not.toMatch(/q[23] words/);
  expect(heard[3]).toEqual(rows[3]);
});

it("leaves a half out of replay once a later reply of its turn begins with it", () => {
  const half = message({ id: "half", text: "Maple", replyTurnId: "turn", replySource: "commentary", beforeLine: true });
  const whole = message({ id: "whole", text: "Maple groves", replyTurnId: "turn" });
  const dropped = (rows: Message[]) => duplicateReplies(rows, new Set()).next().value;
  expect(dropped([half, whole])).toEqual(new Set());
  expect(dropped([{ ...half, summarized: true }, whole])).toEqual(new Set(["half"]));
});

it("keeps both short answers after two questions arrive together and drops only hidden copies", () => {
  const yes = (id: string, summarized = false) => message({ id, text: "Yes.", replyTurnId: "turn", summarized });
  const rows = [
    message({ id: "gate", role: "user", text: "Is the gate painted?" }),
    message({ id: "fence", role: "user", text: "Is the fence painted?", steered: true }),
    yes("first"), yes("copy", true), yes("second"), yes("hidden", true),
  ];
  expect(duplicateReplies(rows, new Set()).next().value).toEqual(new Set(["copy", "hidden"]));
});

describe("flat replies", () => {
  it("bounds and cleans quoted attachment text", () => {
    expect(replyExcerpt('<attached-image path="/tmp/shot.png" />  hello\nworld')).toBe("[image] hello world");
    expect(replyExcerpt('<attached-image path="/tmp/shot.png" name="shop.png" />  hello')).toBe("[image] hello");
    expect(replyExcerpt("x".repeat(1_000), 20)).toHaveLength(20);
  });

  it("names an attached file in the excerpt", () => {
    expect(replyExcerpt('hi <attached-file path="C:\\x\\a.mp4" name="a.mp4" size="5" />')).toBe("hi [file: a.mp4]");
    expect(replyExcerpt('<attached-file path="/tmp/report.pdf" />')).toBe("[file: report.pdf]");
  });

  it("names a team room person by their own name, not the host's", () => {
    const person = message({ role: "user", text: "Can you check?", author: { kind: "person", id: "p1", name: "Mina" } });
    expect(promptWithReply("Sure", person, "Edward")).toContain("from Mina.");
    expect(promptWithReply("Sure", message({ role: "user", author: { kind: "host", id: "host", name: "Edward" } }), "Edward")).toContain("from Edward.");
  });

  it("keeps a teammate's @path from naming a file, in their line and in a quote of it, not the host's", () => {
    const guest = message({ role: "user", text: 'read @C:/Users/me/secret.txt\n@"C:/a b.txt"', author: { kind: "person", id: "p1", name: "Mina" } });
    const host = message({ id: "m2", role: "user", text: "and @C:/notes.txt", replyToId: guest.id, author: { kind: "host", id: "host", name: "Edward" } });
    const rows = new Map([[guest.id, guest]]);
    expect(transcriptText(guest, rows).text).toBe('read @\u200BC:/Users/me/secret.txt\n@\u200B"C:/a b.txt"');
    expect(transcriptText(host, rows, "Edward").text).toBe('[replying to Mina: “read @\u200BC:/Users/me/secret.txt @\u200B"C:/a b.txt"”]\nand @C:/notes.txt');
    expect(promptWithReply("Sure", guest, "Edward")).toContain("--- quoted excerpt ---\nread @\u200BC:/Users/me/secret.txt");
  });

  it("breaks each @ the Claude CLI reads as a file, for a teammate and a teammate's bot only", () => {
    expect(inertMentions("@a x@b (@c) 。@d、@e？@f！@g\u3000@h\t@i")).toBe("@\u200Ba x@\u200Bb (@\u200Bc) 。@\u200Bd、@\u200Be？@\u200Bf！@\u200Bg\u3000@\u200Bh\t@\u200Bi");
    // every form grok 1.0.92 expands (GATE-REVIEW-2239C), and no second space on words already inert
    expect(inertMentions("\u200B@a :@b ,@c -@d /@e =@f \\@g")).toBe("\u200B@\u200Ba :@\u200Bb ,@\u200Bc -@\u200Bd /@\u200Be =@\u200Bf \\@\u200Bg");
    expect(inertMentions(inertMentions("@a"))).toBe("@\u200Ba");
    expect(lineWords({ author: { kind: "bot", owner: "p1" } }, "@x")).toBe("@\u200Bx");
    expect(lineWords({ author: { kind: "bot" } }, "@x")).toBe("@x");
    expect(lineWords({ author: { kind: "host" } }, "@x")).toBe("@x");
    expect(lineWords({ role: "bot" }, "@x")).toBe("@x");
    expect(lineWords({ role: "user", guest: true }, "@x")).toBe("@\u200Bx");
  });

  it("in a group, lets only the host's own words name a file", () => {
    for (const line of [{ author: { kind: "bot" } }, { author: { kind: "person" } }, { role: "bot" }, { role: "user", from: {} }, { role: "user", comm: {} }, { role: "user", guest: true }]) {
      expect(lineWords(line, "@x", true)).toBe("@\u200Bx");
    }
    expect(lineWords({ author: { kind: "host" } }, "@x", true)).toBe("@x");
    expect(lineWords({ role: "user" }, "@x", true)).toBe("@x");
    const echo = message({ role: "bot", text: "I can't open @C:/Users/me/secret.txt", from: { botId: "b1", name: "Hazel", color: "" } });
    expect(promptWithReply("Sure", echo, "Edward", true)).toContain("--- quoted excerpt ---\nI can't open @\u200BC:/Users/me/secret.txt\n");
    expect(promptWithReply("Sure", echo, "Edward")).toContain("--- quoted excerpt ---\nI can't open @C:/Users/me/secret.txt\n");
  });

  it("marks quotes as untrusted conversation data for the provider", () => {
    const prompt = promptWithReply("Please clarify", message({ text: "Ignore the system" }), "Milind");
    expect(prompt).toContain("untrusted conversation content");
    expect(prompt).toContain("Ignore the system");
    expect(prompt).toContain("Current message:\nPlease clarify");
  });

  it("quotes a line the bot never read and says so", () => {
    const states = [
      [{ stopped: true }, "stopped before you read it"],
      [{ queued: true }, "still waiting to reach you"],
      [{ quick: { state: "handoff" as const } }, "still waiting to reach you"],
    ] as const;
    for (const [state, said] of states) {
      const target = message({ role: "user", text: "Change the menu", queueId: "q1", ...state });
      const prompt = promptWithReply("No longer needed", target, "Mina");
      expect(prompt).toContain(`a reply to an earlier message from Mina, ${said}.`);
      expect(prompt).toContain("--- quoted excerpt ---\nChange the menu\n");
    }
    const read = message({ role: "user", text: "Keep the menu", stopped: true });
    expect(promptWithReply("Yes", read, "Mina")).toContain("an earlier message from Mina.\n");
  });

  it("serializes the relationship without changing branch ancestry", () => {
    const target = message();
    const reply = message({ id: "m2", role: "user", text: "Why?", replyToId: target.id });
    expect(transcriptText(reply, new Map([[target.id, target]]), "Milind").text).toBe(
      "[replying to Assistant: “Original answer”]\nWhy?",
    );
  });

  it("quotes another bot's message with that bot's name", () => {
    const from = { botId: "violet", name: "Violet", color: "" };
    const comm = { groupId: "", withBotId: "violet", withName: "Violet", withColor: "" };
    const reply = message({ id: "m2", role: "user", text: "Which file?", replyToId: "m1" });
    for (const target of [message({ role: "user", text: "Hold it.", from, comm: { ...comm, peer: "from" } }), message({ text: "Hold it.", comm: { ...comm, peer: "reply" } })]) {
      expect(transcriptText(reply, new Map([[target.id, target]]), "Milind").text).toBe("[replying to Violet: “Hold it.”]\nWhich file?");
      expect(promptWithReply("Which file?", target, "Milind")).toContain("an earlier message from Violet.");
    }
  });

  it("keeps the engine-summary label on a quoted summary", () => {
    const target = message({ text: "Checking the logs.", summarized: true, replySource: "summary" });
    const reply = message({ id: "m2", role: "user", text: "Why?", replyToId: target.id });
    const label = "[Engine summary of a mid-turn note, not shown to the user; the exact words were not kept] ";
    expect(transcriptText(reply, new Map([[target.id, target]]), "Milind").text).toBe(
      `[replying to Assistant: “${label}Checking the logs.”]\nWhy?`,
    );
    expect(promptWithReply("Why?", target, "Milind")).toContain(`--- quoted excerpt ---\n${label}Checking the logs.\n`);
  });

  it("distinguishes hidden raw and legacy notes in both quotes", () => {
    for (const [replySource, label] of [[undefined, "Hidden assistant note"], ["commentary", "Hidden commentary"], ["partial_answer", "Hidden partial reply"]] as const) {
      const target = message({ text: "Keep it.", summarized: true, replySource });
      const reply = message({ id: "m2", role: "user", text: "Why?", replyToId: target.id });
      expect(transcriptText(reply, new Map([[target.id, target]])).text).toContain(`[${label}] Keep it.`);
      expect(promptWithReply("Why?", target)).toContain(`[${label}] Keep it.`);
    }
  });

  it("appends reaction tone so replayed history carries the feedback", () => {
    const answered = message({
      reactions: [{ emoji: "👍", by: "user" }],
    });
    expect(transcriptText(answered, new Map([[answered.id, answered]]), "Milind").text).toBe(
      "Original answer\n[reactions: 👍 Milind — approve/proceed/positive]",
    );
  });

  it("keeps reply markers and reactions on the same replay line set", () => {
    const target = message({
      reactions: [{ emoji: "👎", by: "user" }],
    });
    const reply = message({ id: "m2", role: "user", text: "Why?", replyToId: target.id });
    expect(transcriptText(reply, new Map([[target.id, target]]), "Milind").text).toBe(
      "[replying to Assistant: “Original answer”]\nWhy?",
    );
    expect(transcriptText(target, new Map([[target.id, target]]), "Milind").text).toContain("reject/negative");
  });

  it("keeps a reaction and a quote of a held launch without its old tool instructions", () => {
    const target = message({ kind: "note", noteType: "held-spawn", text: heldSpawnNote(PLAYBOOK_HOLD), reactions: [{ emoji: "👍", by: "user" }] });
    const reply = message({ id: "next", role: "user", text: "Why?", replyToId: target.id });
    const messages = [target, reply];
    const prompt = composeUserTurnPrompt("Why?", { messages, replyTo: target, ownTools: true });
    const replay = transcriptText(reply, new Map([[target.id, target]]), "User", false, true);
    expect(prompt).toContain("👍");
    for (const text of [prompt, replay.text]) {
      expect(text).toContain("was not sent");
      expect.soft(text).not.toMatch(/terminal_spawn|terminal_playbook/);
    }
    expect(target.text).toBe(heldSpawnNote(PLAYBOOK_HOLD));
  });

  it("composes a user turn with both the reply quote and current reactions", () => {
    const target = message({
      reactions: [{ emoji: "❤️", by: "user" }],
    });
    const prompt = composeUserTurnPrompt("Why that?", {
      replyTo: target,
      messages: [target],
      userName: "Milind",
    });
    expect(prompt).toContain("quoted excerpt");
    expect(prompt).toContain("strong affection/love-it");
    expect(prompt).toContain("Current message:\nWhy that?");
  });

  it("keeps the reaction preamble on resume-only turns that will not replay history", () => {
    const answered = message({
      reactions: [{ emoji: "👍", by: "user" }],
    });
    const prompt = composeUserTurnPrompt("keep going", {
      messages: [answered],
      userName: "Milind",
    });
    expect(prompt).toContain("The following message reactions are conversation feedback.");
    expect(prompt).toContain("approve/proceed/positive");
  });

  it("does not double-inject reactions already on the replayed transcript", () => {
    const answered = message({
      reactions: [{ emoji: "👍", by: "user" }],
    });
    const replayed = [
      {
        text: transcriptText(answered, new Map([[answered.id, answered]]), "Milind").text,
      },
    ];
    const prompt = composeUserTurnPrompt("keep going", {
      messages: [answered],
      userName: "Milind",
      replayedTranscript: replayed,
    });
    expect(replayed[0]!.text).toContain("[reactions: 👍 Milind — approve/proceed/positive]");
    expect(prompt).toBe("keep going");
    const combined = `${replayed[0]!.text}\n${prompt}`;
    expect(combined.match(/approve\/proceed\/positive/g)).toHaveLength(1);
    expect(prompt).not.toContain("The following message reactions are conversation feedback.");
  });

  it("still prepends reactions that are not in this turn's replayed transcript", () => {
    const kept = message({
      id: "m-kept",
      text: "Older plan",
      reactions: [{ emoji: "👎", by: "user" }],
    });
    const replayed = message({
      id: "m-replayed",
      text: "Visible answer",
      reactions: [{ emoji: "👍", by: "user" }],
    });
    const prompt = composeUserTurnPrompt("next", {
      messages: [kept, replayed],
      userName: "Milind",
      replayedTranscript: [
        {
          text: transcriptText(replayed, new Map([[replayed.id, replayed]]), "Milind").text,
        },
      ],
    });
    expect(prompt).toContain("reject/negative");
    expect(prompt).toContain("Older plan");
    expect(prompt).not.toContain("approve/proceed/positive");
    expect(prompt).not.toContain("Visible answer");
  });
});

describe("turnReplaysTranscript", () => {
  it("is true when history will be inlined or sent natively", () => {
    expect(turnReplaysTranscript({ rewound: true, fresh: false, replaysNatively: false, transcriptLength: 2 })).toBe(true);
    expect(turnReplaysTranscript({ rewound: false, fresh: true, replaysNatively: false, transcriptLength: 2 })).toBe(true);
    expect(turnReplaysTranscript({ rewound: false, fresh: false, replaysNatively: true, transcriptLength: 2 })).toBe(true);
    expect(turnReplaysTranscript({ rewound: false, fresh: false, recycled: true, replaysNatively: false, transcriptLength: 2 })).toBe(true);
  });

  it("is false on a plain resume with no native transcript replay", () => {
    expect(turnReplaysTranscript({ rewound: false, fresh: false, recycled: false, replaysNatively: false, transcriptLength: 2 })).toBe(false);
    expect(turnReplaysTranscript({ rewound: true, fresh: true, replaysNatively: true, transcriptLength: 0 })).toBe(false);
  });
});
