import { createHash } from "node:crypto";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool } from "../server/drivers/terminal-proxy.ts";
import { terminalSendResponse } from "../server/terminal-snapshot.ts";
import { createTerminalBridge, terminalReadGrant } from "./terminal-bridge.mjs";
import { createTerminalHost } from "./terminal-host.mjs";

const RULE = "─".repeat(40);
const box = (text) => `${RULE}\n> ${text}\n${RULE}`;
const QUESTION = " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel";
const asks = (command) => `${RULE}\n Bash command\n\n   ${command}\n\n${QUESTION}`;
const CODEX_MENU = "Select Model and Effort\n› 1. GPT-6.1-Sol (current)\n  2. GPT-6-Astra\n\n  enter select · esc back";
// What the real programs ask at their first start, without numbers.
const STARTS = [
  ["the folder question of Claude 2.1.341", "claude", " Accessing workspace:\n\n C:\\work\n\n Quick safety check: Is this a project you created or one you trust?\n\n Claude Code'll be able to read, edit, and execute files here.\n\n > No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel"],
  ["the folder question of Claude 2.1.358", "claude", " Trust this folder?\n\n C:\\work\n\n Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions\n\n ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel"],
  ["the theme question of Claude 2.1.358", "claude", " Let's get started.\n\n Choose the text style that looks best with your terminal\n To change this later, run /theme\n\n ❯ ✔ Auto (match terminal)\n     Dark mode\n     Light mode\n\n  1  function greet() {\n  2 +  console.log(\"Hello, Claude!\");\n  3  }\n\n ↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting"],
  ["the sign-in of Codex 0.180", "codex", "  Choose how you want to use Codex.\n\n> 1. Sign in with ChatGPT\n     Usage included with Plus, Pro, Business, and Enterprise plans\n\n  2. Sign in with Device Code\n     Sign in from another device with a one-time code\n\n  Press enter to continue"],
  ["the folder question of Grok 1.0.116", "grok", "      Do you trust the contents of this directory?\n              C:\\work\n\n             Yes, proceed                 y\n             No, quit                     n\n\n\n                                   Grok Build  1.0.116"],
];

const open = [];
afterEach(() => Promise.all(open.splice(0).map((close) => close())));

// `on` can draw something else than the box for a key.
async function pane(engine, on = () => undefined) {
  const seen = { sent: [], answered: [], wrote: [], notes: [], screen: "" };
  let output;
  let exit;
  let program = () => {};
  let arrived = () => {};
  let answering = Promise.resolve();
  const draw = (screen) => {
    seen.screen = screen;
    output(`\x1b[2J\x1b[H${screen.replaceAll("\n", "\r\n")}`);
  };
  const host = createTerminalHost({
    authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }), resolveCwd: async () => os.tmpdir(), setPriority() {}, freeMemory: () => 1024 ** 4, env: {}, platform: "win32",
    loadPty: () => ({ spawn: () => ({ pid: 1, onData(listener) { output = listener; }, onExit(listener) { exit = listener; }, write: (data) => { void answering.then(() => setImmediate(program, data)); }, resize() {}, kill() {} }) }),
  });
  const { sendBot } = host;
  host.sendBot = (...given) => {
    arrived();
    return sendBot.apply(host, given);
  };
  const bridge = createTerminalBridge({ host });
  open.push(async () => { await host.dispose(); await bridge.close(); });
  const access = await bridge.start();
  const { sessionId, generation } = await host.openForBot("bot", { label: "W", command: `${engine} go` });
  const ends = () => output(`\x1b]133;D;${sessionId};0\x07`);
  const starts = () => output(`\x1b]133;C;${sessionId};${createHash("sha256").update(`${engine} go`).digest("base64")}\x07\x1b[?2004h`);
  ends();
  starts();
  draw(box(""));
  let typed = "";
  program = (data) => {
    seen.wrote.push(data);
    if ([QUESTION, ...STARTS.map(([, , screen]) => screen)].some((question) => seen.screen.endsWith(question))) return void seen.answered.push(data);
    typed += data.replace(/\x1b\[(?:20[01]~|1;2F)|\r/g, "");
    const line = typed;
    if (!data.endsWith("\r")) return draw(on("text", line) ?? box(line));
    seen.sent.push(line);
    typed = "";
    draw(on("enter", line) ?? box(""));
  };
  const send = { sessionId, generation };
  const ask = async (url, init) => {
    if (!String(url).endsWith("/launch-note")) return fetch(url, init);
    seen.notes.push(JSON.parse(init.body));
    return Response.json({});
  };
  const tool = (args, signal) => callTool("terminal_send", ask, { host: access.url, token: terminalReadGrant(access.token, "bot"), botId: "bot", signal, harness: "http://harness.invalid", commsToken: "test" }, { ...send, ...args });
  const roads = {
    "the send box": async (text, signal) => {
      const { status, body } = await terminalSendResponse(access, "bot", { ...send, text: `${text}\n` }, fetch, signal);
      return { sent: status === 200, words: String(body.error ?? "") };
    },
    terminal_send: async (text, signal) => {
      const answer = await tool({ text: `${text}\n` }, signal);
      const words = answer.content[0].text;
      return { sent: !answer.isError && !/not sent|Enter was pressed/.test(words), words };
    },
  };
  // Requests of one moment arrive in any order: each starts when the one before it is in, and the program answers when all are.
  const inTurn = async (...sends) => {
    let answer;
    answering = new Promise((resolve) => { answer = resolve; });
    const answers = [];
    for (const start of sends) {
      const there = new Promise((resolve) => { arrived = resolve; });
      answers.push(start());
      await Promise.race([there, answers.at(-1)]);
    }
    answer();
    return Promise.all(answers);
  };
  return { host, send, seen, draw, roads, tool, inTurn, ends, starts, exit: () => exit({ exitCode: 1 }), press: (data) => host.inputBot("bot", { ...send, data }) };
}

const ROADS = ["the send box", "terminal_send"];

it.each([ROADS, ROADS.toReversed()])("a line from %s and one from %s at the same moment stay two lines", async (first, second) => {
  const { roads, seen } = await pane("claude");
  await Promise.all([roads[first]("the first line"), roads[second]("the second line")]);
  expect(seen.sent.toSorted()).toEqual(["the first line", "the second line"]);
});

it("two lines stay two when a bot names the pane by its full id and by the start of it", async () => {
  const { tool, send, seen, inTurn } = await pane("claude");
  await inTurn(() => tool({ text: "the first line\n" }), () => tool({ text: "the second line\n", sessionId: send.sessionId.slice(0, 8) }));
  expect(seen.sent).toEqual(["the first line", "the second line"]);
});

it.each(["its own", "somebody else's"])("a bot's line counts from %s Enter, not from its wait for it", async (whose) => {
  const hand = whose !== "its own";
  const given = await pane("claude", (key, line) => {
    vi.setSystemTime(Date.now() + (key === "text" ? 1_000 : 100));
    if (key === "text" && hand) setImmediate(given.press, "\r");
    return key === "enter" ? `> ${line}\n\n${box("")}` : hand ? box("") : undefined;
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await given.inTurn(() => given.roads["the send box"]("the first line"), () => given.roads.terminal_send("the second line"));
  } finally {
    vi.useRealTimers();
  }
  expect(given.seen.sent).toEqual(["the first line", "the second line"]);
  expect(given.seen.notes).toEqual([expect.objectContaining({ submittedAgo: 100 })]);
});

it("a key and a text without its Enter wait for the line before them", async () => {
  const { roads, tool, seen, inTurn } = await pane("claude");
  await inTurn(() => roads["the send box"]("the first line"), () => tool({ key: "down" }), () => tool({ text: "half" }));
  expect(seen.wrote).toEqual(["\x1b[200~the first line\x1b[201~", "\r", "\x1b[B", "half"]);
});

describe.each(ROADS)("a line from %s whose sender leaves", (road) => {
  it("is not typed when it still waits", async () => {
    const { roads, seen, inTurn } = await pane("claude", (key, line) => key === "text" ? box("") : `> ${line}\n\n${box("")}`);
    const [, second] = await inTurn(() => roads["the send box"]("the first line"), () => roads[road]("the second line", AbortSignal.timeout(300)));
    await roads["the send box"]("the third line");
    expect(second.sent).toBe(false);
    expect(seen.sent).toEqual(["the first line", "the third line"]);
  });

  it("gets its Enter when it is typed already", async () => {
    const stop = new AbortController();
    const { roads, seen } = await pane("claude", () => { stop.abort(); });
    await roads[road]("the first line", stop.signal);
    await vi.waitFor(() => expect(seen.sent).toEqual(["the first line"]));
  });
});

describe.each(ROADS)("a line from %s that waits when its program ends is not typed", (road) => {
  it.each([
    ["into the shell", "PS C:\\work> ", ({ ends }) => ends()],
    ["into the next program", box(""), ({ ends, starts }) => { ends(); starts(); }],
  ])("%s", async (_name, screen, next) => {
    const given = await pane("claude", (key) => {
      if (key === "enter") next(given);
      return key === "enter" ? screen : undefined;
    });
    const [first, second] = await given.inTurn(() => given.roads[road]("the first line"), () => given.roads[road]("the second line"));
    expect([first.sent, second]).toEqual([true, { sent: false, words: expect.stringMatching(/stale/) }]);
    expect(given.seen.wrote.join("")).not.toContain("the second line");
  });
});

const manual = (state) => `${state}\n──⏸─manual─mode─on──────────\n❯\n${RULE}`;
const WORKS = "✽ Undulating… (3s · ↓ 75 tokens)";

it.each([
  ["esc while Claude works", "claude", `${WORKS}\n${box("")}`, { key: "esc" }, "esc would interrupt the running Claude turn"],
  ["esc while Claude works in manual mode", "claude", manual(WORKS), { key: "esc" }, "esc would interrupt the running Claude turn"],
  ["esc while Claude works in plan mode", "claude", manual(WORKS).replace("manual", "plan"), { key: "esc" }, "esc would interrupt the running Claude turn"],
  ["a line in a menu of Codex", "codex", CODEX_MENU, { text: "continue\n" }, "Use key (up, down, enter, esc)"],
  ["a text in a menu of Codex", "codex", CODEX_MENU, { text: "2" }, "Use key (up, down, enter, esc)"],
  ["a bare Enter in a menu of Codex", "codex", CODEX_MENU, { text: "\n" }, "Use key (up, down, enter, esc)"],
])("a bot may not send %s", async (_name, engine, screen, input, words) => {
  const { tool, draw, seen } = await pane(engine);
  draw(screen);
  expect(await tool(input)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(words) }] });
  expect(seen.wrote).toEqual([]);
});

it.each([
  ["esc when Claude is done", "claude", manual("✻ Sautéed for 5s"), { key: "esc" }, "\x1b"],
  ["a key in a menu of Codex", "codex", CODEX_MENU, { key: "down" }, "\x1b[B"],
  ["a text after a printed menu footer", "codex", "enter select · esc back\n› ", { text: "continue" }, "continue"],
])("a bot may send %s", async (_name, engine, screen, input, wrote) => {
  const { tool, draw, seen } = await pane(engine);
  draw(screen);
  expect((await tool(input)).isError).toBeUndefined();
  expect(seen.wrote).toEqual([wrote]);
});

it.each(["1", "3", "y", "yes"])("a person's answer %j goes bare into a menu that stands there", async (answer) => {
  const menu = "│ ● 1. Allow once               │\n│   3. No, suggest changes (esc) │";
  const { roads, draw, seen } = await pane("gemini", (key) => key === "text" ? menu : undefined);
  draw(menu);
  expect((await roads["the send box"](answer)).sent).toBe(true);
  expect(seen.wrote).toEqual([answer, "\x1b[1;2F\r"]);
});

describe.each(ROADS)("%s hears at once", (road) => {
  it.each([
    ["the pane closes", ({ host, send }) => host.closeForBot("bot", send.sessionId), /stale/],
    ["the program ends", ({ exit }) => exit(), /exited/],
    ["Wink stops", ({ host }) => host.dispose(), /stale/],
  ])("that %s", async (_name, end, words) => {
    const given = await pane("claude", (key) => {
      if (key === "text") setImmediate(end, given);
      return key === "text" ? box("") : undefined;
    });
    const began = performance.now();
    expect(await given.roads[road]("check my notes")).toEqual({ sent: false, words: expect.stringMatching(words) });
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(given.seen.wrote).toHaveLength(1);
  });
});

describe.each(ROADS)("a question nobody saw gets no answer from %s", (road) => {
  it("when it opens right after a look", async () => {
    const { host, roads, seen, draw } = await pane("claude");
    const look = host.readBot;
    host.readBot = (...asked) => {
      const answer = look.apply(host, asked);
      if (answer.screenText.includes("check my notes")) draw(QUESTION);
      return answer;
    };
    await roads[road]("check my notes");
    expect(seen.answered).toEqual([]);
  });

  it("when a look at the pane fails", async () => {
    const { host, roads, seen } = await pane("claude", (key) => {
      if (key === "text") host.readBot = () => ({});
      return key === "text" ? QUESTION : undefined;
    });
    await roads[road]("check my notes");
    expect(seen.answered).toEqual([]);
  });

  it("when the line before it opened it", async () => {
    const { roads, seen, inTurn } = await pane("claude", (key, line) => key === "enter" ? `> ${line}\n\n${QUESTION}` : undefined);
    const [first, second] = await inTurn(() => roads[road]("run the tests"), () => roads[road]("yes"));
    expect(seen).toMatchObject({ sent: ["run the tests"], answered: [] });
    expect([first.sent, second.sent]).toEqual([true, false]);
  });

  it.each([
    ["for another command", asks("rm b.txt")],
    ["for the same command", asks("rm a.txt"), box("")],
  ])("when a letter answered the one before it and it offers the same choices %s", async (_name, next, between = next) => {
    const { roads, draw, seen } = await pane("claude", () => {
      setImmediate(draw, next);
      return between;
    });
    draw(`${asks("rm a.txt")}\n`);
    expect((await roads[road]("1")).sent).toBe(true);
    expect(seen).toMatchObject({ wrote: [expect.stringContaining("1")], answered: [] });
  });

  it.each([
    ["gemini", "1", (name) => `╭${"─".repeat(40)}╮\n│ ? Shell  rm '${name}'       │\n│ Allow execution of [Shell]?            │\n│                                        │\n│ ● 1. Allow once                        │\n│   2. No, suggest changes (esc)         │\n╰${"─".repeat(40)}╯`],
    ["codex", "y", (name) => `  Environment: local\n\n  $ rm '${name}'\n\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel`],
  ])("when a letter of %s answered the one for a file whose name has a space more", async (engine, letter, asksFor) => {
    for (const [name, next] of [["draft 1.txt", "draft1.txt"], ["보고서 1.txt", "보고서1.txt"]]) {
      const { roads, draw, seen } = await pane(engine, () => asksFor(next));
      draw(asksFor(name));
      expect((await roads[road](letter)).sent).toBe(true);
      expect(seen.wrote).toEqual([expect.stringContaining(letter)]);
    }
  });

  it("when somebody answered the one it was for, and the next offers the same choices", async () => {
    const { roads, draw, seen, inTurn } = await pane("claude", (key) => key === "enter" ? asks("rm b.txt") : undefined);
    draw(`${asks("rm a.txt")}\n`);
    const [, second] = await inTurn(() => roads[road]("yes"), () => roads[road]("yes"));
    expect(second).toEqual({ sent: false, words: expect.stringMatching(/question opened/) });
    expect(seen).toMatchObject({ sent: ["yes"], answered: [] });
  });

  it.each(STARTS)("when it is %s", async (_name, engine, screen) => {
    const { roads, seen } = await pane(engine, (key) => key === "text" ? screen : undefined);
    const { sent, words } = await roads[road]("check my notes");
    expect(seen.answered).toEqual([]);
    expect({ sent, words }).toMatchObject({ sent: false, words: expect.stringMatching(/question opened/) });
  });
});

describe.each(ROADS)("%s reads what is true", (road) => {
  it("when somebody else's Enter sent the line", async () => {
    const { roads, seen, press } = await pane("grok", (key) => {
      if (key === "text") setImmediate(press, "\r");
      return key === "enter" ? QUESTION : undefined;
    });
    const { words } = await roads[road]("check my notes");
    expect(seen).toMatchObject({ sent: ["check my notes"], answered: [] });
    expect(words).not.toMatch(/not sent|question opened/);
  });

  it.each([
    ["ended the program", ({ ends }) => ends()],
    ["ended the pane", ({ exit }) => exit()],
    ["closed the pane", ({ host, send }) => host.closeForBot("bot", send.sessionId)],
  ].flatMap((way) => [["its own", ...way], ["somebody else's", ...way]]))("when %s Enter sent the line, and that %s", async (whose, _name, end) => {
    const hand = whose !== "its own";
    const given = await pane("claude", (key) => {
      if (key === "text" && hand) setImmediate(given.press, "\r");
      if (key === "enter") void end(given);
      return key === "enter" || hand ? box("") : undefined;
    });
    expect((await given.roads[road]("/exit")).sent).toBe(true);
    expect(given.seen.sent).toEqual(["/exit"]);
  });

  it.each([
    ["takes the Enter for a new line", (line) => `${RULE}\n> ${line}\n\n${RULE}`],
    ["does nothing with the Enter", box],
  ])("when the program %s", async (_name, after) => {
    const { roads } = await pane("gemini", (key, line) => key === "enter" ? after(line) : undefined);
    const { sent, words } = await roads[road]("check my notes");
    expect({ sent, words }).toMatchObject({ sent: false, words: expect.stringMatching(/Enter was pressed/) });
  });
});
