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

// `on` can draw something else than the box for a key, null is nothing, `sized` draws after a resize. The ways to the pane and to the server take their ms.
async function pane(engine, on = () => undefined, { sized = () => {}, toPane = 0, toServer = 0 } = {}) {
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
    loadPty: () => ({ spawn: () => ({ pid: 1, onData(listener) { output = listener; }, onExit(listener) { exit = listener; }, write: (data) => { void answering.then(() => setImmediate(program, data)); }, resize: (cols) => { setImmediate(sized, cols); }, kill() {} }) }),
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
    const enter = data.endsWith("\r");
    if (enter) {
      seen.sent.push(line);
      typed = "";
    }
    const next = on(enter ? "enter" : "text", line);
    if (next !== null) draw(next ?? box(typed));
  };
  const send = { sessionId, generation };
  const ask = async (url, init) => {
    const note = String(url).endsWith("/launch-note");
    const way = note ? toServer : toPane;
    if (way && init?.method === "POST") vi.setSystemTime(Date.now() + way);
    if (!note) return fetch(url, init);
    // What the server compares a report with.
    const { submittedAt, submittedAgo } = JSON.parse(init.body);
    seen.notes.push(submittedAt ?? Date.now() - submittedAgo);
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
      return { sent: !answer.isError && !/not sent|Enter was pressed|without Enter/.test(words), words };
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

it.each([
  ["its own", {}],
  ["somebody else's", { hand: true }],
  ["its own, however long its way to the pane,", { toPane: 500 }],
  ["its own, and no empty one behind it,", { empty: true }],
  ["its own, however late the server hears of it,", { toServer: 500 }],
])("a bot's line counts from %s Enter, not from its wait for it", async (_whose, { hand, empty, ...ways }) => {
  let entered;
  const given = await pane("claude", (key, line) => {
    if (key === "enter" && line) entered = Date.now();
    vi.setSystemTime(Date.now() + (key === "text" ? 1_000 : 100));
    if (key === "text" ? hand : line && empty) setImmediate(given.press, "\r");
    if (key === "text") return hand ? box("") : undefined;
    return line && empty ? box(line) : `> ${line}\n\n${box("")}`;
  }, ways);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await given.inTurn(() => given.roads["the send box"]("the first line"), () => given.roads.terminal_send("the second line"));
  } finally {
    vi.useRealTimers();
  }
  expect(given.seen.sent.filter(Boolean)).toEqual(["the first line", "the second line"]);
  expect(given.seen.notes).toEqual([entered]);
});

it("the tools of a helper from 1.0.357 still read how long a line waited for its Enter", async () => {
  const { host, send } = await pane("claude", (key) => { if (key === "text") vi.setSystemTime(Date.now() + 1_000); });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect(await host.sendBot("bot", { ...send, text: "say ok", enter: true })).toMatchObject({ untilEnter: 1_000 });
  } finally {
    vi.useRealTimers();
  }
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

it.each(["1", "3", "y", "yes"])("a person's answer %j goes bare into a menu that stands there, a number without an Enter", async (answer) => {
  const menu = "│ ● 1. Allow once               │\n│   3. No, suggest changes (esc) │";
  const { roads, draw, seen } = await pane("gemini", (key) => key === "text" ? menu : undefined);
  draw(menu);
  const number = /\d/.test(answer);
  expect((await roads["the send box"](answer)).sent).toBe(!number);
  expect(seen.wrote).toEqual(number ? [answer] : [answer, "\x1b[1;2F\r"]);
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
    const { roads, draw, seen, inTurn } = await pane("claude", (key) => key === "enter" ? asks("rm b.txt") : `${asks("rm a.txt")}\n`);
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

describe.each(ROADS)("a question that a new width of the pane wraps anew, for %s,", (road) => {
  const asksAt = (cols, words) => `${RULE}\n   rm 'C:\\work\\reports\\published${cols < 70 ? "\n   " : ""}\\draft 1.txt'\n\n What should I do instead?\n   1. Go back\n ❯ 2. ${words}\n   3. Cancel`;
  // Codex and Grok clear their screen for a new width before they draw, Claude Code draws in place.
  const field = async (onEnter, { narrowed = () => {}, clears = false, slow = false } = {}) => {
    let cols = 80;
    let words = "Type something.";
    const given = await pane("claude", (key, line) => {
      if (key === "text" && line.length > 1) words = line;
      if (key === "text") narrowed(given);
      return key === "enter" ? onEnter(line, given) ?? asksAt(cols, words) : asksAt(cols, words);
    }, { sized: (next) => {
      cols = next;
      if (slow || !given.seen.screen.endsWith("Cancel")) return;
      if (clears) given.draw("");
      setTimeout(given.draw, 30, asksAt(cols, words));
    } });
    given.draw(asksAt(cols, words));
    return given;
  };
  const narrow = ({ host, send }) => host.resizeBot("bot", { ...send, cols: 60, rows: 30 });

  it("waits for that until the words in it have their Enter", async () => {
    const { host, send, roads, seen } = await field(() => box(""), { clears: true, narrowed: (given) => { setImmediate(narrow, given); } });
    expect((await roads[road]("keep the old one")).sent).toBe(true);
    expect(seen.sent).toEqual(["keep the old one"]);
    expect(host.readBot("bot", send).cols).toBe(60);
  });

  // Gemini draws for a new width only once it is quiet.
  it("gives words from before the program has drawn it there no Enter", async () => {
    const given = await field(() => box(""), { slow: true });
    await narrow(given);
    expect(await given.roads[road]("keep the old one")).toEqual({ sent: false, words: expect.stringMatching(/question opened/) });
    expect(given.seen.sent).toEqual([]);
  });

  it("takes no line that waited meanwhile", async () => {
    let second;
    const { roads, seen } = await field((_line, given) => {
      second = given.roads[road]("no, the new one");
      setTimeout(narrow, 100, given);
    });
    const first = await roads[road]("keep the old one");
    expect([first, await second]).toEqual([{ sent: false, words: expect.stringMatching(/Enter was pressed/) }, { sent: false, words: expect.stringMatching(/question opened/) }]);
    expect(seen.sent).toEqual(["keep the old one"]);
  });
});

// What four programs ask before they run a command, cut, and the key that picks a yes there by itself.
const ASKS = [
  ["claude", "1", (command) => `${asks(command)}\n`],
  ["codex", "y", (command) => `  Environment: local\n\n  $ ${command}\n\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel`],
  ["gemini", "1", (command) => `╭${RULE}╮\n│ ? Shell  ${command}\n│ Allow execution of [Shell]?\n│\n│ ● 1. Allow once\n│   2. No, suggest changes (esc)\n╰${RULE}╯`],
  ["grok", "3", (command) => `  │\n  │  >  file\n  │  │ ${command}\n  │\n  │  1 (○) Always allow\n  │  3 (•) Yes, proceed\n\n  1/5:select  │  Esc:scrollback`],
];

describe.each(ROADS)("a key from %s that picks by itself goes once, without an Enter,", (road) => {
  it.each(ASKS)("when %s draws late what follows", async (engine, key, asksFor) => {
    for (const next of [asksFor("rm b.txt"), box("")]) {
      const given = await pane(engine, () => { setTimeout(given.draw, 140, next); return null; });
      given.draw(asksFor("rm a.txt"));
      expect((await given.roads[road](key)).sent).toBe(true);
      expect(given.seen.wrote).toEqual([key]);
    }
  });

  it.each(ASKS)("when %s draws nothing, and its sender hears that", async (engine, key, asksFor) => {
    const { roads, draw, seen } = await pane(engine, () => null);
    draw(asksFor("rm a.txt"));
    expect(await roads[road](key)).toEqual({ sent: false, words: expect.stringMatching(/screen does not show yet/) });
    expect(seen.wrote).toEqual([key]);
  });

  it("when it stands in a longer answer", async () => {
    const [, , asksFor] = ASKS[1];
    const given = await pane("codex", () => { setTimeout(given.draw, 140, asksFor("rm b.txt")); return null; });
    given.draw(asksFor("rm a.txt"));
    await given.roads[road]("yes");
    expect(given.seen.wrote).toEqual([expect.stringContaining("yes")]);
  });

  it("when it is the space in words for Gemini", async () => {
    const [, , asksFor] = ASKS[2];
    let picked = 0;
    const given = await pane("gemini", () => {
      const data = given.seen.wrote.at(-1);
      if (data.endsWith("\r") || (data.includes(" ") && !data.startsWith("\x1b"))) {
        picked += 1;
        setTimeout(given.draw, 140, asksFor("rm b.txt"));
      }
      return null;
    });
    given.draw(asksFor("rm a.txt"));
    expect((await given.roads[road]("do it")).sent).toBe(true);
    expect(picked).toBe(1);
  });
});

describe.each(ROADS)("a key from %s that waited goes with the question it was for", (road) => {
  it.each(ASKS)("when the next one of %s is not drawn yet", async (engine, key, asksFor) => {
    const given = await pane(engine, () => { setTimeout(given.draw, 165, asksFor("rm b.txt")); return "Working"; });
    given.draw(asksFor("rm a.txt"));
    const [first, second] = await given.inTurn(() => given.roads["the send box"](key), () => given.roads[road](key));
    expect([first.sent, second]).toEqual([true, { sent: false, words: expect.stringMatching(/stale/) }]);
    expect(given.seen.wrote).toEqual([key]);
  });

  it.each([["yes", false], ["go on", true]])("and of Codex's keys %j holds one: words without any wait for the box, %s", async (words, waits) => {
    const [, key, asksFor] = ASKS[1];
    const given = await pane("codex", (pressed, line) => box(pressed === "enter" ? "" : line.slice(key.length)));
    given.draw(asksFor("rm a.txt"));
    const [, second] = await given.inTurn(() => given.roads["the send box"](key), () => given.roads[road](words));
    expect(second.sent).toBe(waits);
    expect(given.seen.wrote.map((data) => data.replace(/\x1b\[(?:20[01]~|1;2F)/g, ""))).toEqual(waits ? [key, words, "\r"] : [key]);
  });

  it.each(ASKS)("when nobody knows what %s did with the first", async (engine, key, asksFor) => {
    const { roads, draw, seen, inTurn } = await pane(engine, () => null);
    draw(asksFor("rm a.txt"));
    const [first, second] = await inTurn(() => roads["the send box"](key), () => roads[road](key));
    expect([first.sent, second]).toEqual([false, { sent: false, words: expect.stringMatching(/question opened/) }]);
    expect(seen.wrote).toEqual([key]);
    expect((await roads[road](key)).sent).toBe(false);
    expect(seen.wrote).toEqual([key, key]);
  });
});

it.each(ROADS)("a command of %s gets its Enter at the shell, under a question whose program has ended", async (road) => {
  const left = "❯ 1. Yes, I trust this folder\n  2. No, exit\n\nPS C:\\work> ";
  const { roads, draw, ends, seen } = await pane("claude", (key, line) => key === "enter" ? "PS C:\\work> " : `${left}${line}`);
  draw(left);
  ends();
  expect((await roads[road]("npm run test:2")).sent).toBe(true);
  expect(seen.sent).toEqual(["npm run test:2"]);
});

describe.each(ROADS)("a question drawn at another width is another one for %s", (road) => {
  const NAMES = [["draft 1.txt", "draft1.txt"], ["draft1.txt", "draft 1.txt"], ["🙂1.txt", "🙂 1.txt"], ["draft 1.txt", "draft 1.txt"]];
  // The size changes right before the letters, and the program draws 25 ms behind them.
  const resized = async (engine, asksFor, answer, name, next) => {
    const given = await pane(engine, () => { setTimeout(given.draw, 25, asksFor(`rm ${next}`)); return null; });
    given.draw(asksFor(`rm ${name}`));
    await given.host.resizeBot("bot", { ...given.send, cols: 49, rows: 30 });
    return { ...await given.roads[road](answer), wrote: given.seen.wrote };
  };

  it.each(ASKS)("and a key of %s is told that nobody knows", async (engine, key, asksFor) => {
    const answers = await Promise.all(NAMES.map((names) => resized(engine, asksFor, key, ...names)));
    expect(answers).toEqual(NAMES.map(() => ({ sent: false, words: expect.stringMatching(/screen does not show yet/), wrote: [key] })));
  });

  it.each(ASKS.filter(([engine]) => engine !== "codex"))("and no words get their Enter in %s", async (engine, _key, asksFor) => {
    const answers = await Promise.all(NAMES.map((names) => resized(engine, asksFor, "xa", ...names)));
    expect(answers).toEqual(NAMES.map(() => ({ sent: false, words: expect.stringMatching(/question opened/), wrote: [expect.stringContaining("xa")] })));
  });

  it("and rows of Grok that stand elsewhere are no error", async () => {
    const [, , screen] = STARTS.at(-1);
    const given = await pane("grok", () => { setTimeout(given.draw, 25, `${screen.replace(/^ {12}/gm, "")}\n`); return null; });
    given.draw(`${screen}\n`);
    await given.host.resizeBot("bot", { ...given.send, cols: 96, rows: 30 });
    expect(await given.roads[road]("x")).toEqual({ sent: false, words: expect.stringMatching(/question opened/) });
    expect(given.seen.wrote).toHaveLength(1);
  });
});

describe("a bot's line counts from what sent it", () => {
  const counted = async (engine, on, screen, text) => {
    const given = await pane(engine, (key, line) => {
      const at = Date.now();
      vi.setSystemTime(at + 1_000);
      return on(given, key, line, at);
    });
    if (screen) given.draw(screen);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await given.roads.terminal_send(text);
    } finally {
      vi.useRealTimers();
    }
    return given.seen;
  };

  it("not from a newline that somebody pasted", async () => {
    let entered;
    const { sent, notes } = await counted("gemini", ({ press }, key, line, at) => {
      if (key === "enter") entered = at;
      else if (!line.includes("new row")) setImmediate(press, "\x1b[200~\rnew row\x1b[201~");
    }, "", "read note 1");
    expect({ sent, notes }).toEqual({ sent: ["read note 1new row"], notes: [entered] });
  });

  it("not from an Enter that became a new line in the box", async () => {
    let entered;
    const { notes } = await counted("gemini", ({ press }, key, line, at) => {
      if (key === "text") return undefined;
      if (line) {
        setTimeout(press, 50, "\r");
        return box(`${line}\n`);
      }
      entered = at;
      return `> read note 1\n\n${box("")}`;
    }, "", "read note 1");
    expect(notes).toEqual([entered]);
  });

  it("not from an empty Enter behind a key", async () => {
    let picked;
    const { notes } = await counted("gemini", ({ press }, key, _line, at) => {
      if (key === "enter") return box("");
      picked = at;
      setImmediate(press, "\r");
      return null;
    }, ASKS[2][2]("rm a.txt"), "1");
    expect(notes).toEqual([picked]);
  });

  it("and an empty one is none", async () => {
    const { tool, seen } = await pane("claude");
    await tool({ text: "\n" });
    expect(seen).toMatchObject({ sent: [""], notes: [] });
  });
});

it("a bot's letter that lands in Claude's box, below the question, is not told as sent", async () => {
  const question = (mark) => ` Do you want to create a.txt?\n ${mark} 1. Yes\n   2. No\n\n`;
  const { roads, draw, seen } = await pane("claude", (_key, line) => `${question(" ")}  Send or clear your message to answer · ctrl+s to stash\n\n${RULE}\n❯ ${line}\n${RULE}`);
  draw(`${question("❯")} tab to amend · esc to cancel`);
  expect(await roads.terminal_send("y")).toEqual({ sent: false, words: expect.stringMatching(/Typed without Enter/) });
  expect(seen.sent).toEqual([]);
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

  it("when the program ends before the words in its question got their Enter", async () => {
    const field = (words) => `${RULE}\n What should I do instead?\n   1. Go back\n ❯ 2. ${words}`;
    const given = await pane("claude", (key, line) => {
      if (key === "text") setTimeout(given.exit, 20);
      return field(line);
    });
    given.draw(field("Type something."));
    expect(await given.roads[road]("keep the old one")).toEqual({ sent: false, words: expect.stringMatching(/exited/) });
    expect(given.seen.wrote).toHaveLength(1);
  });
});
