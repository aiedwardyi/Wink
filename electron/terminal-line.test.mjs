import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { choices, standing, typeLine } from "./terminal-line.mjs";

let modes = [];
let session;

const pane = (engine, screen) => {
  session = { pty: {}, engine, shellExecuting: Boolean(engine), cols: 80, entered: {}, exitCode: null, retired: false, respawn: null, wake: null,
    now: { text: screen, cursor: { col: 0, row: 0 } }, screen: { text: () => session.now.text, snapshot: () => ({ modes, cursor: session.now.cursor }) } };
  return session;
};
const show = (text, cursor = session.now.cursor) => { session.now = { text, cursor }; standing(session); session.wake?.(); };

// The program draws the given screens one after the other, ten a second, the last one again and again.
async function typeInto(engine, line, before, ...shown) {
  const steps = [];
  let draws = 0;
  let over = false;
  const draw = () => {
    if (over || steps.includes("\r")) return;
    steps.push("look");
    show(shown[Math.min(draws++, shown.length - 1)]);
    setTimeout(draw, 100);
  };
  pane(engine, before);
  const typed = typeLine(session, line, (data) => {
    steps.push(data);
    if (steps.length === 1) setTimeout(draw, 99);
    else show("taken");
  }).catch((error) => { steps.push(/question opened/.test(error.message) ? "asked" : error.message); }).finally(() => { over = true; });
  await vi.advanceTimersByTimeAsync(6_000);
  await typed;
  return steps.slice(0, steps.findIndex((step) => step === "\r" || step === "asked") + 1 || undefined);
}
const type = (...given) => typeInto("unknown", ...given);

describe("a line typed into a pane", () => {
  beforeEach(() => { modes = []; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("gets its Enter once the pane shows it", async () => {
    expect(await type({ text: "say ok" }, "> ", "> ", "> say", "> say ok")).toEqual(["say ok", "look", "look", "look", "\r"]);
  });

  it("does not take an older line with the same end for the typed one", async () => {
    const old = "> run the tests\n  done\n> ";
    expect(await type({ text: "run the tests" }, old, old, `${old}run the tests`)).toEqual(["run the tests", "look", "look", "\r"]);
  });

  it.each([
    ["Claude Code", "> [Pasted text #1 +9 lines]"],
    ["Codex", "› [Pasted Content 1469 chars]"],
    ["Grok", "│ > [Pasted: 4 lines]      │"],
    ["Gemini CLI", " > [Pasted Text: 10 lines]"],
  ])("knows a text %s has folded", async (_name, folded) => {
    expect(await type({ text: "first\nlast", paste: true }, ">", folded)).toEqual(["\x1b[200~first\nlast\x1b[201~", "look", "\r"]);
  });

  it("finds a line wrapped inside a border", async () => {
    expect(await type({ text: "tell me what you would change" }, "│ > │", "│ > tell me what you     │\n│   would change         │")).toEqual(["tell me what you would change", "look", "\r"]);
  });

  it("finds one letter that takes the place of the box's own hint", async () => {
    expect(await type({ text: "a" }, "› Ask Codex to do anything", "› Ask Codex to do anything", "› a")).toEqual(["a", "look", "look", "\r"]);
  });

  const MENUS = [
    ["Claude Code", " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend"],
    ["Codex", "› go\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel"],
    ["Gemini CLI", " > go\n│ Allow execution of [Shell]?      │\n│ ● 1. Allow once                  │\n│   2. No, suggest changes (esc)   │"],
    ["Grok", "  │  >  delete a file\n  │  1 (○) Always allow\n  │  3 (•) Yes, proceed\n\n  1/5:select  │  Esc:scrollback"],
    ["Muse", "❯ go\n\n  Colors for your terminal's background\n  ⟩ Match my terminal\n    Dark\n\n  ↑↓ choose · Enter save · Esc skip"],
  ];

  it.each(MENUS)("gets its Enter in a menu of %s that still stands a moment later", async (_name, menu) => {
    expect(await type({ text: "ok" }, menu, menu)).toEqual(["ok", "look", "\r"]);
  });

  it.each(MENUS)("gets no Enter when it is a number, whatever becomes of the menu of %s", async (_name, menu) => {
    const next = "Pick a colour\n❯ 1. Red\n  2. Blue";
    for (const after of [next, "> ", "> 1"]) expect(await type({ text: "1" }, menu, after)).toEqual(["1", "look"]);
    expect(await type({ text: "1" }, menu, menu)).toEqual(["1", ...Array(15).fill("look")]);
  });

  it.each([
    ["Codex", MENUS[1][1]],
    ["Grok", "Do you trust the contents of this directory?\n\n   Yes, proceed      y\n   No, quit          n"],
  ])("gets no Enter behind a letter that %s names in a choice, alone or in a word", async (_name, menu) => {
    for (const text of ["y", "yes", "my way"]) {
      expect(await typeInto("codex", { text }, menu, "> ")).toEqual([text, "look"]);
      expect(await typeInto("codex", { text }, menu, menu)).toEqual([text, ...Array(15).fill("look")]);
    }
    expect(await typeInto("codex", { text: "ok" }, menu, menu)).toEqual(["ok", "look", "\r"]);
  });

  const TRUST = "Trust this folder?\n› 1. Yes, proceed\n  2. No, quit";

  it("is sent, with no Enter behind it, when its answer ends the program", async () => {
    for (const end of [() => { session.program = {}; }, () => { session.exitCode = 0; }]) {
      for (const left of [TRUST, "PS> ", "❯ 2"]) {
        const writes = [];
        pane("codex", TRUST);
        const typed = typeLine(session, { text: "2", person: true }, (data) => { writes.push(data); setTimeout(() => { end(); show(left); }, 40); });
        await vi.advanceTimersByTimeAsync(200);
        expect(await typed).toEqual({});
        expect(writes).toEqual(["2"]);
      }
    }
  });

  it("is sent when its Enter ends the program and leaves the question on the screen", async () => {
    pane("codex", TRUST);
    const typed = typeLine(session, { text: "yes", person: true }, (data) => { if (data === "\r") setTimeout(() => { session.program = {}; show(TRUST); }, 40); });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await typed).toEqual({});
  });

  // What the real ones draw, cut: `work` goes on above the question, `command` is what it asks for.
  const RULE = "─".repeat(20);
  const QUESTIONS = [
    ["Claude Code", (work, command) => `● Bash(${work})\n${RULE}\n Bash command\n\n   ${command}\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No`],
    ["Codex", (_work, command) => `  ▸ Running it\n\n  Would you like to run the following command?\n\n  $ ${command}\n\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)`],
    ["Gemini CLI", (work, command) => `╭${RULE}╮\n│ ✓  Shell ${work} │\n╰${RULE}╯\n╭${RULE}╮\n│ ? Shell  ${command} │\n│ Allow execution of [Shell]? │\n│   │\n│ ● 1. Allow once │\n│   2. No, suggest changes (esc) │\n╰${RULE}╯`],
    ["Grok", (work, command) => `    ♦ file… ${work}   2.5s ↓11 [↓][stop]\n\n  │\n  │  >  file\n  │  │ ${command}\n  │\n  │  1 (○) Always allow\n  │  3 (•) Yes, proceed`],
  ];

  // A space is part of a name, and the pane's screen holds one more behind every wide letter.
  const NAMES = [["draft 1.txt", "draft1.txt "], ["draft  1.txt", "draft 1.txt "], ["보 고 서  1.txt", "보 고 서 1.txt "]];

  it.each(QUESTIONS)("gets no Enter in the next question of %s, even when that offers the same choices", async (_name, asks) => {
    expect(await type({ text: "1" }, asks("1s", "rm a"), asks("1s", "rm b"))).toEqual(["1", "look"]);
    expect(await type({ text: "y" }, asks("1s", "rm a"), asks("2s", "rm y"))).toEqual(["y", "look"]);
    expect(await type({ text: "1" }, asks("1s", "rm part-1"), asks("1s", "rm part-11"))).toEqual(["1", "look"]);
    expect(await type({ text: "y" }, asks("1s", "rm a &&\n     rm b"), asks("1s", "rm b"))).toEqual(["y", "look"]);
    for (const [name, next] of NAMES) {
      expect(await type({ text: "1" }, asks("1s", `rm ${name}`), asks("1s", `rm ${next}`))).toEqual(["1", "look"]);
      expect(await type({ text: "y" }, asks("1s", `rm ${next}`), asks("1s", `rm ${name}`))).toEqual(["y", "look"]);
      expect(await type({ text: "ok" }, asks("1s", `rm ${name}`), asks("2s", `rm ${name}     `))).toEqual(["ok", "look", "\r"]);
    }
    expect(await type({ text: "ok" }, asks("1s", "rm a"), asks("2s", "rm a"))).toEqual(["ok", "look", "\r"]);
  });

  // The row's edge falls on the space of a name: Claude Code begins the next row with it, Grok with a dot.
  it.each(QUESTIONS)("gets no Enter in the next question of %s when only the start of a row tells them apart", async (_name, asks) => {
    const row = asks("", "").includes("│") ? "\n  │  " : "\n   ";
    for (const [start, next] of [[" 1.txt'", "1.txt'"], [": ·1.txt'", ": 1.txt'"], ["\\1.txt'", "1.txt'"], ["*'", ".'"]]) {
      const [first, second] = [start, next].map((end) => asks("1s", `rm 'draft${row}${end}`));
      expect(await type({ text: "1" }, first, second)).toEqual(["1", "look"]);
      expect(await type({ text: "y" }, second, first)).toEqual(["y", "look"]);
      expect(await type({ text: "ok" }, first, first)).toEqual(["ok", "look", "\r"]);
    }
  });

  it.each(QUESTIONS)("is meant for one question of %s: other rows, another width or a look without it make another one", (_name, asks) => {
    const [first, moved, other] = [["1s", "draft 1.txt"], ["2s", "draft 1.txt"], ["1s", "draft1.txt"]].map(([work, name]) => asks(work, `rm '${name}'`));
    pane("claude", first);
    const seen = [[first, 80], [moved, 80], [other, 80], [other, 60], ["> ", 60], [other, 60]].map(([text, cols]) => {
      session.cols = cols;
      show(text);
      return standing(session);
    });
    expect(seen[1]).toBe(seen[0]);
    expect(seen[4]).toBeNull();
    expect(new Set(seen).size).toBe(5);
  });

  it.each([
    ["Codex", ["› 1. Ask for approval  Read and edit files, with\n                       approval for the rest\n  2. Full Access", "  1. Ask for approval  Read and edit files, with\n                       approval for the rest\n› 2. Full Access"]],
    ["Grok", ["  │  1 (○) Always allow\n  │  2 (•) Yes, proceed", "  │  1 (•) Always allow\n  │  2 (○) Yes, proceed"]],
  ])("gets no Enter when its number only moves the highlight of %s", async (_name, [menu, moved]) => {
    expect(await type({ text: "2" }, menu, moved)).toEqual(["2", ...Array(15).fill("look")]);
    expect(await type({ text: "1" }, moved, menu)).toEqual(["1", ...Array(15).fill("look")]);
    expect(await type({ text: "ok" }, menu, moved)).toEqual(["ok", "look", "\r"]);
  });

  it("gets its Enter when only the mark of a row changes in the question", async () => {
    const asks = (mark) => QUESTIONS[1][1]("", "rm a").replace("▸", () => mark);
    for (const mark of "◦•✓⠋ ") expect(await type({ text: "ok" }, asks("▸"), asks(mark))).toEqual(["ok", "look", "\r"]);
  });

  it("gets its Enter when a row of the menu takes the words", async () => {
    const menu = (words) => `Pick a colour\n  1. Red\n❯ 2. ${words}`;
    expect(await type({ text: "a dark green", person: true }, menu("Type something."), menu("a dark green"))).toEqual(["a dark green", "look", "\r"]);
    expect(await type({ text: "a dark green", person: true }, menu("Type something."), menu("a dark\n     green"))).toEqual(["a dark green", "look", "\r"]);
    expect(await type({ text: "a dark green", person: true }, `${menu("Type something.")}\n  3. None`, `${menu("a dark\n     green")}\n  3. None`)).toEqual(["a dark green", "look", "\r"]);
    expect(await type({ text: "say ok" }, "❯ 1. half a draft", "❯ 1. half a draftsay ok")).toEqual(["say ok", "look", "\r"]);
    expect(await type({ text: "say ok" }, "❯ 1. half a draft", "❯ 1. half a draftsay\n  ok")).toEqual(["say ok", "look", "\r"]);
    expect(await type({ text: "say ok" }, "❯ 1. half\n  2. a draft", "❯ 1. half\n  2. a draftsay ok")).toEqual(["say ok", "look", "\r"]);
  });

  it("is not sent while its words stand in the field of another question", async () => {
    const asks = (file, words) => `rm ${file}\n  1. Go back\n❯ 2. ${words}`;
    expect(await type({ text: "keep the old one", person: true }, asks("a", "Type something."), asks("b", "keep the old one"))).toEqual(["keep the old one", "look", "asked"]);
  });

  it.each(MENUS)("gets no Enter when a question of %s opens behind it", async (_name, menu) => {
    const line = { text: "check my notes" };
    expect(await type(line, "> ", menu)).toEqual(["check my notes", ...Array(15).fill("look"), "asked"]);
    expect(await typeInto("grok", line, "> ", "> check my notes", menu)).toEqual(["check my notes", ...Array(15).fill("look"), "asked"]);
    expect(await type({ text: "Yes" }, "> ", `${menu}\nYes`)).toEqual(["Yes", "look", "asked"]);
    expect(await type(line, "> ", menu, menu, "> check my notes")).toEqual(["check my notes", "look", "look", "look", "\r"]);
  });

  it.each([
    ["1. Fix the tests", "❯ 1. Fix the tests"],
    ["1. Fix the tests\n2. Push nothing", "› 1. Fix the tests\n  2. Push nothing"],
    ["1. Yes, and then read the plan once more", "❯ 1. Yes, and then read\n  the plan once more"],
    ["2. Fix the tests and tell me", "› 2. Fix the te"],
    ["1. Fix the tests", "❯ 1.\n────────"],
  ])("gets its Enter when it looks like a menu itself: %j", async (text, box) => {
    expect((await type({ text }, "❯ ", box)).at(-1)).toBe("\r");
  });

  it("gets no Enter in a menu that begins like the line, or that it only quotes", async () => {
    const menu = " ❯ 1. Yes\n   2. No";
    expect((await type({ text: "1. Yes, and then read the plan" }, "❯ ", menu)).at(-1)).toBe("asked");
    expect((await type({ text: "Explain these without running anything:\n1. Yes\n2. No" }, "❯ ", menu)).at(-1)).toBe("asked");
  });

  it.each(QUESTIONS)("gets no Enter in a question of %s whose own choices it holds", async (_name, asks) => {
    const screen = asks("1s", "rm a");
    const list = screen.split("\n").filter((row) => /\d+[. ]/.test(row) && /Yes|No|Allow|allow/.test(row) && !row.includes("execution")).map((row) => row.replace(/^[\s│❯›●]+|[\s│]+$/g, "")).join("\n");
    for (const text of [list, `${list}\nWhich one should I take?`]) expect((await type({ text }, "❯ ", screen)).at(-1)).toBe("asked");
  });

  it("gets its Enter when it looks like a menu itself below what stood there before", async () => {
    const box = (seconds, draft) => `› go\n\n• Working (${seconds}s)\n\n› ${draft}`;
    expect((await type({ text: "1. Fix the tests" }, box(3, ""), box(4, "1. Fix the tests"))).at(-1)).toBe("\r");
  });

  it.each([
    ["a bot's line", { text: "say ok" }, "claude", "❯ ", true],
    ["a person's line", { text: "say ok", person: true }, "gemini", " > ", true],
    ["a person's answer in a menu that stands there", { text: "3", person: true }, "claude", " ❯ 1. Yes\n   3. No", false],
    ["a bot's number in a menu that stands there", { text: "3" }, "claude", " ❯ 1. Yes\n   3. No", false],
    ["a bot's words in a menu that stands there", { text: "ok" }, "claude", " ❯ 1. Yes\n   3. No", true],
    ["a person's line for Gemini's shell", { text: "!git status", person: true }, "gemini", " > ", false],
    ["a person's way out of an editor", { text: ":wq", person: true }, "", "~", false],
  ])("gets frames in a program that asks for them, but keys stay keys: %s", async (_name, line, engine, before, framed) => {
    modes = [2004];
    expect((await typeInto(engine, line, before, before))[0]).toBe(framed ? `\x1b[200~${line.text}\x1b[201~` : line.text);
  });

  it("does not take a numbered request above the box for a menu", async () => {
    const box = "❯ 1. run the tests\n  2. fix them\n● done\n❯ ";
    expect(await type({ text: "yes" }, box, box, `${box}yes`)).toEqual(["yes", "look", "look", "\r"]);
  });

  it.each(["gemini", "agy", "grok"])("gets its Enter in %s once two looks in a row show it", async (engine) => {
    expect(await typeInto(engine, { text: "say ok" }, "> ", "> ", "> say ok", "> ", "> say ok", "> say ok")).toEqual(["say ok", "look", "look", "look", "look", "look", "\r"]);
  });

  it.each(["claude", "codex", "muse", "unknown"])("gets its Enter in %s at the first look that shows it", async (engine) => {
    expect(await typeInto(engine, { text: "say ok" }, "> ", "> ", "> say ok")).toEqual(["say ok", "look", "look", "\r"]);
  });

  it("waits in Gemini and Grok as long as more of a long text appears, else presses Enter after the last look", async () => {
    const text = "please read the next part of the plan and tell me in one line what you would change";
    const pieces = [20, 40, 64].flatMap((end) => Array(10).fill(`> ${text.slice(0, end)}`));
    for (const engine of ["gemini", "grok"]) {
      expect(await typeInto(engine, { text }, "> ", ...pieces, `> ${text}`)).toEqual([text, ...Array(32).fill("look"), "\r"]);
      expect(await typeInto(engine, { text }, "> ", ...pieces)).toEqual([text, ...Array(35).fill("look"), "\r"]);
    }
    expect(await typeInto("claude", { text }, "> ", ...pieces, `> ${text}`)).toEqual([text, ...Array(15).fill("look"), "\r"]);
  });

  it.each(["gemini", "grok"])("gets its Enter in a menu of %s, and after a bounded wait when it never shows", async (engine) => {
    const menu = "│ ● 1. Allow once  │\n│   2. No  │";
    expect(await typeInto(engine, { text: "yes" }, menu, menu)).toEqual(["yes", "look", "\r"]);
    expect(await typeInto(engine, { text: "hidden" }, "Password:", "Password:")).toEqual(["hidden", ...Array(15).fill("look"), "\r"]);
  });

  it("still gets its Enter when the pane never shows it", async () => {
    expect(await type({ text: "hidden" }, "Password:", "Password:")).toEqual(["hidden", ...Array(15).fill("look"), "\r"]);
  });

  it("gets no Enter when the text could not be written", async () => {
    for (const write of [() => { throw new Error("Terminal has exited"); }, () => Promise.reject(new Error("Terminal has exited"))]) {
      const writes = [];
      pane("claude", "> ");
      await expect(typeLine(session, { text: "say ok" }, (data) => { writes.push(data); return write(); })).rejects.toThrow("Terminal has exited");
      expect(writes).toEqual(["say ok"]);
    }
  });

  // Types a line, shows it, and draws `after` once the Enter went in.
  const entered = async (engine, text, after, cursor, before = "> ", box = `${before}${text}`) => {
    pane(engine, before);
    const typed = typeLine(session, { text }, (data) => { setTimeout(() => { if (data.endsWith("\r")) after(cursor); else show(box); }, 5); });
    const answer = typed.catch((error) => error.message);
    await vi.advanceTimersByTimeAsync(4_000);
    return answer;
  };

  it.each([
    ["the box is empty again", "claude", "> say ok\n\n> ", false],
    ["the box shows its hint again", "codex", "› say ok\n\n› Ask Codex to do anything", false],
    ["Grok offers words of its own", "grok", "│ > say ok │\n\n│ > ok │", false],
    ["the text still stands there", "claude", "> say ok", true],
    ["the Enter became a new line", "gemini", "> say ok\n  ", true],
    ["only the top of a long text still stands there", "codex", "› say ok\n  and more", true],
    ["a question hides the box", "claude", "Proceed?\n❯ 1. Yes\n  2. No", true],
    ["the line opened a question", "claude", "> say ok\n\nProceed?\n❯ 1. Yes\n  2. No", false],
    ["a shell ran it", "", "> ", false],
  ])("counts as sent only when the screen shows it: %s", async (_name, engine, after, undrawn) => {
    expect(await entered(engine, "say ok", () => show(after, { col: 9, row: 9 }))).toEqual(undrawn ? { undrawn: true } : {});
  });

  it("counts a command that opens a menu as sent", async () => {
    expect(await entered("codex", "/model", () => show("Select Model\n› 1. Sol\n  2. Astra"))).toEqual({});
  });

  const FIRST = " ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel\n\n";

  it("keeps Enter out of the next first question with the same choices", async () => {
    const steps = await typeInto("claude", { text: "no" }, "Trust A?\n" + FIRST, "Trust B?\n" + FIRST);
    expect(steps).toEqual(["no", "look", "asked"]);
  });

  it("knows a first question without numbers, wherever its highlight stands", () => {
    const asked = ["   No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"];
    expect(choices(FIRST, "claude")).toEqual(asked);
    expect(choices(FIRST.replace("❯ No", "  No").replace("  Yes", "❯ Yes"), "claude")).toEqual(asked);
  });

  it.each([
    ["a shell printed it", FIRST, null],
    ["it is only typed", "› press enter to continue", "codex"],
    ["something stands below it", `${FIRST}❯ `, "claude"],
  ])("does not count one when %s", (_name, screen, program) => {
    expect(choices(screen, program)).toBeNull();
  });

  it("ends at once, with what is true, when the pane goes away", async () => {
    const began = performance.now();
    const ends = {
      "Terminal session is stale; take a fresh snapshot": [() => { session.retired = true; }, () => { session.respawn = []; }, () => { session.pty = {}; }, () => { session.program = {}; }],
      "Terminal has exited": [() => { session.exitCode = 1; }],
    };
    vi.useRealTimers();
    for (const [words, ways] of Object.entries(ends)) {
      for (const way of ways) {
        pane("claude", "> ");
        await expect(typeLine(session, { text: "say ok" }, () => { setImmediate(() => { way(); session.wake(); }); })).rejects.toThrow(words);
      }
    }
    const enter = async (way) => {
      pane("claude", "> ");
      return typeLine(session, { text: "say ok" }, (data) => { setImmediate(() => { if (data === "\r") { way(); session.wake(); } else show("> say ok"); }); });
    };
    expect(await enter(() => { session.respawn = []; })).toEqual({ undrawn: true });
    expect(await enter(() => { session.respawn = []; session.program = {}; })).toEqual({ undrawn: true });
    expect(await enter(() => { session.retired = true; })).toEqual({});
    expect(await enter(() => { session.exitCode = 0; })).toEqual({});
    expect(await enter(() => { session.program = {}; show("PS> "); })).toEqual({});
    expect(performance.now() - began).toBeLessThan(1_000);
  });
});
