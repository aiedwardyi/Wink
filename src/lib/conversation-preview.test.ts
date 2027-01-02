import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { conversationPreview, roomConversationPreview, transcriptIdleAfterOnboarding } from "./conversation-preview";
import { localLinks } from "./chat-media";
import { applyLocale, t, translate, type Translate } from "@/lib/i18n";
import { initialState, previewMessages, reducer, visibleMessages, type Bot, type Group, type Message, type OptionCardData } from "@/state/store";

const quizCard = {
  title: "What do you mostly want help with?",
  subtitle: "Pick whatever's closest; we can always expand from there.",
  options: ["Work & projects", "Writing & research", "Life admin", "A bit of everything"],
};

const quiz: Message = {
  id: "q",
  role: "bot",
  kind: "options",
  card: quizCard,
  at: 2,
};

const bot = (messages: Message[], extra: Partial<Bot> = {}): Pick<Bot, "activity" | "busy" | "messages" | "activeLeafId"> => ({
  messages,
  activeLeafId: messages.at(-1)?.id ?? null,
  ...extra,
});

describe("conversationPreview after first-turn ignore", () => {
  it("never previews a seeded quiz nobody answered", () => {
    expect(conversationPreview(bot([quiz]))).toBe("");
    expect(transcriptIdleAfterOnboarding([quiz])).toBe(true);
  });

  it("still previews the answer to a quiz an older build seeded", () => {
    const ko: Translate = (key, vars) => translate("ko", key, vars);
    expect(conversationPreview(bot([quiz]), ko)).toBe("");
    const answered: Message = { ...quiz, card: { ...quizCard, answered: "업무와 프로젝트", dismissed: true } };
    expect(conversationPreview(bot([answered]), ko)).toBe("업무와 프로젝트");
    expect(transcriptIdleAfterOnboarding([answered])).toBe(false);
    expect(transcriptIdleAfterOnboarding([{ ...quiz, card: { ...quizCard, dismissed: true } }])).toBe(true);
  });

  it("puts a mark between a vote's choice and its reason", () => {
    const vote: Message = { id: "v", role: "bot", kind: "text", at: 3, text: "**Train**\n\nIt is calmer.", vote: { pick: "train", decision: "Train", reason: "It is calmer." } };
    expect(conversationPreview(bot([vote]))).toBe("Train · It is calmer.");
    expect(conversationPreview(bot([{ ...vote, vote: undefined }]))).toBe("Train\n\nIt is calmer.");
  });

  it("shows a turn's answer, never a working note written after it", () => {
    const said = (id: string, replySource: Message["replySource"], parentId: string | null, replyTurnId = "t"): Message => ({ id, parentId, role: "bot", kind: "text", at: 3, text: id, replySource, replyTurnId });
    const messages = [said("first note", "commentary", null), said("answer", "final_answer", "first note"), said("late note", "commentary", "answer")];
    expect(conversationPreview(bot(messages))).toBe("answer");
    expect(roomConversationPreview({ messages })).toBe("answer");
    expect(conversationPreview(bot([...messages, said("next turn", "commentary", "late note", "u")]))).toBe("next turn");
  });

  it("shows the working note that answers a line sent while the turn still ran", () => {
    const said = (id: string, parentId: string | null, replySource: Message["replySource"]): Message => ({ id, parentId, role: "bot", kind: "text", at: 3, text: id, replySource, replyTurnId: "t" });
    const messages: Message[] = [said("Done", null, "final_answer"), { id: "u", parentId: "Done", role: "user", kind: "text", text: "Which file?", steered: true, at: 4 }, said("report.pdf", "u", "commentary")];
    expect.soft(conversationPreview(bot(messages))).toBe("report.pdf");
    expect(roomConversationPreview({ messages })).toBe("report.pdf");
  });

  it("does not keep the unanswered question after the quiz is ignored", () => {
    const dismissed: Message = { ...quiz, card: { ...quizCard, dismissed: true } };
    expect(conversationPreview(bot([dismissed]))).toBe("");
    expect(transcriptIdleAfterOnboarding([dismissed])).toBe(true);
  });

  it("walks back to the previous line when the ignored quiz is the tail", () => {
    const greeting: Message = { id: "g", role: "bot", kind: "text", text: "Hey — I'm Nova.", at: 1 };
    const dismissed: Message = { ...quiz, parentId: "g", card: { ...quizCard, dismissed: true } };
    expect(conversationPreview(bot([greeting, dismissed]))).toBe("Hey — I'm Nova.");
  });

  it.each([["en", "Your bot has a question"], ["ko", "Nova님의 질문"]] as const)("heads a bot's question in the person's language (%s)", (locale, heading) => {
    const asked: Message = { id: "ask", role: "bot", kind: "options", at: 3, card: { title: "Your bot has a question", subtitle: "Which?", options: ["A", "B"], askUser: true } };
    applyLocale(locale);
    try {
      expect(conversationPreview({ ...bot([asked]), name: "Nova" })).toBe(heading);
      expect(roomConversationPreview({ messages: [{ ...asked, from: { botId: "nova", name: "Nova", color: "blue" } }] }, [], false)).toBe(`Nova: ${heading}`);
    } finally {
      applyLocale("en");
    }
  });
  it("still previews a live approval after ignore is not involved", () => {
    const ask: Message = {
      id: "ask",
      role: "bot",
      kind: "options",
      at: 3,
      card: {
        title: "Approval needed",
        subtitle: "rm",
        options: ["Allow", "Deny"],
        requestId: "r1",
        tool: "Bash",
      },
    };
    expect(conversationPreview(bot([ask]))).toBe("Approval needed");
  });

  const decided = (behavior: "allow" | "deny", card: Partial<OptionCardData> = {}): Bot => {
    const prompt: Message = { id: "u", role: "user", kind: "text", text: "clean the build", at: 1 };
    const ask: Message = {
      id: "ask",
      role: "bot",
      kind: "options",
      at: 2,
      parentId: "u",
      card: { title: "Approval needed", subtitle: "rm -rf ./build", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", ...card },
    };
    const asking = { id: "b1", threadId: "t1", name: "B", messages: [prompt, ask], activeLeafId: "ask", busy: false };
    // SAFETY: answerCard and messagePatched read only id, threadId, messages and activeLeafId.
    let state = { ...initialState, bots: [asking as Bot] };
    state = reducer(state, { type: "answerCard", botId: "b1", messageId: "ask", answer: behavior === "allow" ? "Allow" : "Deny" });
    // server/index.ts request.resolved: answered = behavior, dismissed only for a non-user source
    state = reducer(state, {
      type: "messagePatched",
      threadId: "t1",
      message: { ...ask, card: { ...ask.card!, answered: behavior, dismissed: false } },
    });
    return state.bots[0]!;
  };
  const ko: Translate = (key, vars) => translate("ko", key, vars);

  it("previews Denied once the approval is denied", () => {
    const denied = decided("deny");
    expect(denied.busy).toBe(false);
    expect(conversationPreview(denied)).toBe("Denied");
    expect(conversationPreview(denied, ko)).toBe("거부됨");
  });

  it("previews Allowed once the approval is allowed and nothing follows", () => {
    const allowed = decided("allow");
    expect(allowed.busy).toBe(false);
    expect(conversationPreview(allowed)).toBe("Allowed");
    expect(conversationPreview(allowed, ko)).toBe("허용됨");
  });

  it("previews the routine outcome the chat records", () => {
    const routineRequest = {
      version: 1 as const,
      requestId: "r1",
      botId: "b1",
      threadId: "t1",
      createdAt: 1,
      operation: { action: "delete" as const, routineId: "routine-1", expectedUpdatedAt: 1 },
    };
    expect(conversationPreview(decided("allow", { tool: "manage_routine", routineRequest }))).toBe("Alarm deleted");
    expect(conversationPreview(decided("deny", { tool: "manage_routine", routineRequest }))).toBe("Cancelled");
  });

  it("keeps waiting-on-you above any leftover quiz text", () => {
    expect(conversationPreview(bot([quiz], { activity: "waiting-on-you" }))).toBe("Waiting for you…");
  });

  it("does not treat a chosen option as an ignored leftover", () => {
    const answered: Message = { ...quiz, card: { ...quizCard, answered: "Work & projects", dismissed: true } };
    expect(transcriptIdleAfterOnboarding([answered])).toBe(false);
    expect(conversationPreview(bot([answered]))).toBe("Work & projects");
  });

  it("previews a chosen option even when dismissed is unset", () => {
    const answered: Message = { ...quiz, card: { ...quizCard, answered: "Work & projects" } };
    expect(transcriptIdleAfterOnboarding([answered])).toBe(false);
    expect(conversationPreview(bot([answered]))).toBe("Work & projects");
  });

  it("shows the chosen answer once they pick an option", () => {
    const answered: Message = { ...quiz, card: { ...quizCard, answered: "Work & projects", dismissed: true } };
    const choice: Message = { id: "u", role: "user", kind: "text", text: "Work & projects", at: 3, parentId: "q" };
    expect(conversationPreview(bot([answered, choice]))).toBe("Work & projects");
  });
});

describe("sidebar preview hides tool names when Show tool calls is off", () => {
  const greeting: Message = { id: "g", role: "bot", kind: "text", text: "Hey — I'm Nova.", at: 1 };
  const useTool: Message = {
    id: "t",
    role: "bot",
    kind: "activity",
    tool: { name: "use_tool", ok: true },
    at: 2,
    parentId: "g",
    from: { botId: "skye", name: "Skye", color: "blue" },
  };

  it("walks back to the last spoken line on a 1:1 row (default off)", () => {
    expect(conversationPreview(bot([greeting, useTool]))).toBe("Hey — I'm Nova.");
    expect(conversationPreview(bot([useTool]))).toBe("");
    expect(conversationPreview(bot([greeting, useTool]))).not.toContain("use_tool");
  });

  it("still names the tool on a 1:1 row when Show tool calls is on", () => {
    expect(conversationPreview(bot([greeting, useTool]), t, true)).toBe("use_tool");
  });

  it("does not render Skye: use_tool on a room row (default off)", () => {
    const room = {
      messages: [greeting, useTool],
    } as Pick<Group, "busyBotId" | "messages">;
    expect(roomConversationPreview(room)).toBe("Hey — I'm Nova.");
    expect(roomConversationPreview({ messages: [useTool] })).toBe("No messages yet");
    expect(roomConversationPreview(room)).not.toMatch(/Skye:\s*use_tool/);
  });

  it("keeps Skye: use_tool on a room row when Show tool calls is on", () => {
    const room = { messages: [useTool] } as Pick<Group, "busyBotId" | "messages">;
    expect(roomConversationPreview(room, [], true)).toBe("Skye: use_tool");
  });

  it("shows a working room while its next member is queued", () => {
    expect(roomConversationPreview({ working: true, messages: [] })).toBe("A bot is working…");
  });

  it("shows bold words without their marks", () => {
    const line = (text: string): Message => ({ id: "b", at: 1, role: "bot", kind: "text", text, from: { botId: "a", name: "Atlas", color: "blue" } });
    expect(roomConversationPreview({ busyBotId: null, messages: [line("**Train**\nIt is faster.")] })).toBe("Atlas: Train\nIt is faster.");
    expect(conversationPreview(bot([line("__Done__: **two** of **three**")]))).toBe("Done: two of three");
    for (const text of ["a * b ** c", "my__own__name", "2 ** 3", "*one*", "____"]) expect(conversationPreview(bot([line(text)]))).toBe(text);
  });

  it.each([
    ["See [the plan](C:/Users/ada/My work/plan (2).pdf) and ![chart](<C:/Users/ada/a b.png>).", "See the plan and chart."],
    ["[a](x.md), [b](https://example.com/a_(b))", "a, b"],
    ["list[0](x", "list[0](x"],
  ])("shows a link as its words, not the folder it names", (text, shown) => {
    const line: Message = { id: "b", at: 1, role: "bot", kind: "text", text, from: { botId: "a", name: "Atlas", color: "blue" } };
    expect(roomConversationPreview({ busyBotId: null, messages: [line] })).toBe(`Atlas: ${shown}`);
    expect(conversationPreview(bot([line]))).toBe(shown);
  });

  it.each([
    ["many lines", "\x1b[32mok\x1b[0m built\n"],
    ["one line", "\x1b[32mok\x1b[0m built "],
    ["links that never end", "[a](<b [c](d(e) "],
  ])("draws a 300 KB log of colour codes at once: %s", (_name, part) => {
    const text = part.repeat(Math.ceil(300_000 / part.length));
    const line: Message = { id: "b", at: 1, role: "bot", kind: "text", text, from: { botId: "a", name: "Atlas", color: "blue" } };
    const began = performance.now();
    expect(conversationPreview(bot([line]))).toBe(text.trim());
    expect(performance.now() - began).toBeLessThan(1000);
  });

  it.each(["[a](", "[a](<", "[a](b", "[a](<b "])("reads 300 KB of links that never end at once: %s", (part) => {
    const text = `${part.repeat(Math.ceil(300_000 / part.length))}\n\n[plan](C:/work/plan (2).pdf) [b](<C:/a b.png> "b") [c](C:/c.txt 'c')`;
    const began = performance.now();
    expect(localLinks(text)).toEqual(["C:/work/plan (2).pdf", "C:/a b.png", "C:/c.txt"]);
    expect(performance.now() - began).toBeLessThan(1000);
  });

  it("names the teammate on a team room row, and keeps You for the host", () => {
    const line = (id: string, kind: "host" | "person", name: string): Message => ({ id, role: "user", kind: "text", text: `hi from ${name}`, at: 1, author: { kind, id, name }, roomEntryId: id });
    expect(roomConversationPreview({ messages: [line("e1", "person", "Mina")] })).toBe("Mina: hi from Mina");
    expect(roomConversationPreview({ messages: [line("e2", "host", "Edward")] })).toBe("You: hi from Edward");
  });

  it("names a guest without the mark the log keeps", () => {
    const line: Message = { id: "e1", role: "user", kind: "text", text: "The second one", at: 1, author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, roomEntryId: "e1" };
    expect(roomConversationPreview({ messages: [line] })).toBe("Kim: The second one");
  });

  it("passes Show tool calls into Sidebar 1:1 and room preview chrome", () => {
    const sidebar = ["Sidebar.tsx", "SidebarConversations.tsx"]
      .map((file) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../components", file), "utf8"))
      .join("\n");
    expect(sidebar).toMatch(/conversationPreview\([^)]*showToolCalls/);
    expect(sidebar).toMatch(/roomConversationPreview\([^)]*showToolCalls/);
    expect(sidebar).not.toMatch(/last\.kind === "activity" && last\.tool \? last\.tool\.name/);
  });
});

describe("sidebar preview skips summarized notes", () => {
  const from = { botId: "wink", name: "Wink", color: "blue" } as const;
  const reply: Message = { id: "r", role: "bot", kind: "text", text: "Report is ready.", at: 1, from };
  const note: Message = { id: "s", role: "bot", kind: "text", text: "Reformatting the table.", at: 2, parentId: "r", summarized: true, from };

  it("previews the last real line on a 1:1 row", () => {
    expect(conversationPreview(bot([reply, note]))).toBe("Report is ready.");
  });

  it("previews the last real line on a room row", () => {
    expect(roomConversationPreview({ messages: [reply, note] })).toBe("Wink: Report is ready.");
    expect(roomConversationPreview({ messages: [note] })).toBe("No messages yet");
  });
});

describe("paged preview", () => {
  it("falls back to the newest loaded row while the selected leaf is on an older page", () => {
    const newest: Message = { id: "m9", role: "bot", kind: "text", text: "newest loaded", at: 9 };
    const paged = { ...bot([newest]), activeLeafId: "m1", hasMore: true };
    expect(conversationPreview(paged)).toBe("newest loaded");
    expect(previewMessages(paged)).toEqual([newest]);
    expect(visibleMessages(paged)).toEqual([]);
  });
});

describe("sidebar preview strips pasted-text wrapper", () => {
  it("strips pasted-text wrapper in 1:1 bot conversation preview", () => {
    const raw = '<pasted-text index="1">\nhello world from paste\n</pasted-text>';
    const message: Message = { id: "m1", role: "user", kind: "text", text: raw, at: 1 };
    expect(conversationPreview(bot([message]))).toBe("hello world from paste");
  });

  it("strips pasted-text wrapper in room conversation preview", () => {
    const raw = '<pasted-text index="1">\nroom paste preview\n</pasted-text>';
    const message: Message = { id: "m1", role: "user", kind: "text", text: raw, at: 1 };
    const room = { messages: [message] };
    expect(roomConversationPreview(room)).toBe("You: room paste preview");
  });
});

describe("sidebar preview of worker rows", () => {
  it("previews a note in plain words, never the mailbox header", () => {
    const note: Message = { id: "n1", role: "bot", kind: "note", at: 1, text: "[pane bc9c674b] [QCARD-FIX | Opus 5.5 | high] from Wink (61902933-1c2d-4e5f-8a9b-0c1d2e3f4a5b): FAIL QCARD-FIX branch=fix/q sha=3623665c dirty=no\nThe build broke." };
    expect(conversationPreview(bot([note]))).toBe(`${t("chat.noteFailed")}: The build broke.`);
    expect(conversationPreview(bot([note]), (key, vars) => translate("ko", key, vars))).toBe("끝나지 않음: The build broke.");
  });

  it("previews a launch by its header line only", () => {
    const launch: Message = { id: "l1", role: "bot", kind: "launch", at: 1, text: "Launched QCARD-FIX | Opus 5.5 | high\nLabel: QCARD-FIX | Opus 5.5 | high\nWorking folder: C:/repo\nSession: bc9c674b-2844-43b0-982e-88305df70570" };
    expect(conversationPreview(bot([launch]))).toBe("Launched QCARD-FIX | Opus 5.5 | high");
  });

  it("previews a resume by its header line", () => {
    const resume: Message = { id: "r1", role: "bot", kind: "launch", at: 2, text: "Resumed QCARD-FIX | Opus 5.5 | high\nLabel: QCARD-FIX | Opus 5.5 | high\nWorking folder: C:/repo\nSession: bc9c674b-2844-43b0-982e-88305df70570" };
    expect(conversationPreview(bot([resume]))).toBe("Resumed QCARD-FIX | Opus 5.5 | high");
  });
});
