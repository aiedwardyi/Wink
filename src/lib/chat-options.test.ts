import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatOptionChoices, detectChatOptions, laterUserAnswer } from "./chat-options";

describe("chatOptionChoices", () => {
  it("reads a trailing lettered list after a question", () => {
    expect(
      chatOptionChoices("Which package manager?\n\nA) pnpm\nB) npm"),
    ).toEqual(["pnpm", "npm"]);
  });

  it("reads numbered and bullet lists after a question", () => {
    expect(chatOptionChoices("Pick a lane?\n\n1. Work\n2. Personal")).toEqual(["Work", "Personal"]);
    expect(chatOptionChoices("Which one?\n- pnpm\n- npm\n- bun")).toEqual(["pnpm", "npm", "bun"]);
  });

  it("ignores a bulleted list that is not a question", () => {
    expect(
      chatOptionChoices("Here's the plan:\n- fix the tests\n- ship the build\n- write the docs"),
    ).toBeNull();
  });

  it("ignores a question with no options", () => {
    expect(chatOptionChoices("What should I do next?")).toBeNull();
  });

  it("ignores lists inside code fences", () => {
    expect(
      chatOptionChoices("See this?\n```\n- not a choice\n- also not\n```"),
    ).toBeNull();
  });

  it.each(["    ```", "\t```", "    ~~~"])("keeps %j inside the example", (line) => {
    const mark = line.trim();
    const example = [mark + "md", line, "Publish now?", "- Yes", "- No", mark].join("\n");
    expect(chatOptionChoices(example)).toBeNull();
    expect(chatOptionChoices(example + "\n\nPick a color?\n- Red\n- Blue")).toEqual(["Red", "Blue"]);
  });

  it.each([
    "1. Start it:\n    ```\n    npm start\n    ```",
    "- Start it:\n  - On a Mac:\n    ```sh\n    npm start\n    ```",
    "1. Start it:\n\t```\n\tnpm start\n\t```",
    "10. Start it:\n    ~~~\n    npm start\n    ~~~",
    "1. Start it:\n   ```\n   npm start\n    ```",
  ])("reads the question after an example inside a list: %j", (example) => {
    expect(chatOptionChoices(example + "\n\nPick a color?\n- Red\n- Blue")).toEqual(["Red", "Blue"]);
  });

  it.each([
    "Look:\n\t```\n\tPick a size?\n\t- Small\n\t- Large\n\t```",
    "\t```\nPick a size?\n- Small\n- Large\n\t```",
    "> ```\n> Pick a size?\n> - Small\n> - Large",
    "> > ```\n> > Pick a size?\n> > - Small\n> > - Large\n>",
  ])("keeps a tabbed or quoted example out and reads the question after it: %j", (example) => {
    expect(chatOptionChoices(example)).toBeNull();
    expect(chatOptionChoices(example + "\n\nPick a color?\n- Red\n- Blue")).toEqual(["Red", "Blue"]);
  });

  it("keeps a quoted mark inside the example and reads the question after it", () => {
    const example = "```md\n> ```\n> Publish now?\n> - Yes\n> - No\n```";
    expect(chatOptionChoices(example)).toBeNull();
    expect(chatOptionChoices(example + "\n\nWhich format?\n- HTML\n- Text")).toEqual(["HTML", "Text"]);
  });

  it("ignores a list that is not at the end", () => {
    expect(
      chatOptionChoices("Which one?\n- pnpm\n- npm\n\nI can also just pick."),
    ).toBeNull();
  });

  it("ignores more than five trailing options", () => {
    expect(
      chatOptionChoices("Which letter?\n- a\n- b\n- c\n- d\n- e\n- f"),
    ).toBeNull();
  });

  it("ignores a single trailing bullet", () => {
    expect(chatOptionChoices("One idea?\n- only this")).toBeNull();
  });
});

describe("detectChatOptions", () => {
  it.each(["-", "*", "+", "1.", "2)", "- 1."])("keeps a sample under %s separate from real choices", (marker) => {
    const sample = marker + " ~~~text\n   Publish now?\n   - Yes\n   - No\n   ~~~";
    const question = "Colour?\n- Red\n- Blue";
    expect(detectChatOptions(sample)).toBeNull();
    for (const text of [sample + "\n" + question, question + "\n" + sample]) {
      expect(detectChatOptions(text)).toEqual({ options: ["Red", "Blue"], question: "Colour?", messagePrefix: sample });
    }
  });

  it("keeps adjacent prose and ignores choices inside a sample", () => {
    const sample = "~~~\nWhich one?\n- Red\n- Blue\n~~~";
    expect(detectChatOptions(`${sample}\nWhich one?\n- Red\n- Blue\nYou can change it later.`)).toEqual({
      options: ["Red", "Blue"],
      question: "Which one?",
      messagePrefix: `${sample}\nYou can change it later.`,
    });
  });

  it("exposes the trailing question and strips it from the bubble prefix", () => {
    const detected = detectChatOptions(
      "The cleanup already runs safely.\n\nHow should the app close?\n\nA) Finish the current task, then close\nB) Close immediately\nC) Ask me each time",
    );
    expect(detected).toEqual({
      options: ["Finish the current task, then close", "Close immediately", "Ask me each time"],
      question: "How should the app close?",
      messagePrefix: "The cleanup already runs safely.",
    });
  });

  it("ignores formatted prose that resembles a choice card", () => {
    expect(
      detectChatOptions(
        '- **Your turn**: Try running `"PyThOn".lower()` in your head or in python - what does it become?',
      ),
    ).toBeNull();
  });

  it("reads a short bullet list after an explicit question", () => {
    expect(detectChatOptions("Which one?\n- Red\n- Blue")).toEqual({
      options: ["Red", "Blue"],
      question: "Which one?",
      messagePrefix: "",
    });
  });

  it("rejects formatted list items", () => {
    expect(detectChatOptions("Pick:\n- **Bold** item\n- other")).toBeNull();
  });

  it("does not split an ordinary or question", () => {
    expect(detectChatOptions("Do you want tea or coffee?")).toBeNull();
  });
});

describe("laterUserAnswer", () => {
  it("returns the next user text after a bot question", () => {
    expect(
      laterUserAnswer(
        [
          { id: "b1", role: "bot", kind: "text", text: "Pick?\n- a\n- b" },
          { id: "u1", role: "user", kind: "text", text: "a" },
        ],
        "b1",
      ),
    ).toBe("a");
  });

  it("reads a choice that went to another list or another name as no pick here", () => {
    const list = (id: string) => ({ id, role: "bot", kind: "text", text: "Pick?\n- a\n- b" });
    type Extra = { text?: string; answersCard?: string; replyToId?: string; mentionIds?: string[] };
    const said = (extra: Extra) => [list("b1"), list("b2"), { id: "u1", role: "user", kind: "text", text: "a", ...extra }];
    const read = (extra: Extra) => ["b1", "b2"].map((id) => laterUserAnswer(said(extra), id));
    expect(read({})).toEqual(["", "a"]);
    expect(read({ answersCard: "b1" })).toEqual(["a", ""]);
    expect(read({ replyToId: "b1" })).toEqual(["a", ""]);
    expect(read({ answersCard: "", replyToId: "b1" })).toEqual(["a", ""]);
    expect(read({ answersCard: "" })).toEqual(["", ""]);
    expect(read({ mentionIds: ["other"] })).toEqual(["", ""]);
    expect(read({ text: "neither" })).toEqual(["neither", "neither"]);
  });

  it("returns null when nobody has answered yet", () => {
    expect(laterUserAnswer([{ id: "b1", role: "bot", kind: "text", text: "Pick?" }], "b1")).toBeNull();
  });
});

describe("chat option chips wiring", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const chatView = ["ChatView.tsx", "ChatBubble.tsx"]
    .map((file) => readFileSync(join(dir, "../components", file), "utf8"))
    .join("\n");
  const groupView = readFileSync(join(dir, "../components/GroupView.tsx"), "utf8");

  it("renders chips from detectChatOptions on 1:1 and room bubbles", () => {
    expect(chatView).toContain("detectChatOptions");
    expect(chatView).toContain("ChatOptionChips");
    expect(groupView).toContain("detectChatOptions");
    expect(groupView).toContain("ChatOptionChips");
  });

  it("keeps the composer available for custom answers", () => {
    const chips = readFileSync(join(dir, "../components/ChatOptionChips.tsx"), "utf8");
    expect(chips).toContain("QuestionChoiceCard");
    expect(chips).not.toContain("sendCustom");
    expect(chatView).toContain("composerRef={composerInputRef}");
    expect(groupView).toContain("composerRef={composerInputRef}");
  });
});
