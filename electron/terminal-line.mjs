// Up to this long for typed text to show, and for the program to take its Enter.
const SHOWN_MS = 1_500;
// Gemini takes an Enter right behind a paste for a new line, by a clock no screen shows; Grok one that waits behind text it has not read yet. A menu needs as long to act on a letter.
const SECOND_LOOK_MS = 100;
// A long text is folded into [Pasted text #1 +9 lines], [Pasted: 4 lines] or [Pasted Content 1469 chars].
const FOLDED = "[Pasted";
// A program that takes a paste in one piece asks for frames around it.
export const BRACKETED_PASTE_MODE = 2004;

// A menu stands where the box would be: "❯ 1. Yes", "› 1. Yes, proceed (y)", "● 1. Allow once", "3 (•) Yes, proceed", "⟩ Dark".
const MENU_RE = /^[ \t│┃]*(?:[❯›●]\s*\d+\.|\d*\s*\(•\)|⟩)[^\S\n](?![^]*^[ \t│┃]*[❯›>●])/mu;
const OPTION_RE = /^[ \t│┃❯›●]*(?:\d+\.|\d*\s*\([•○]\)|⟩)[^\S\n].*/gmu;
// A program's first questions have no numbers. Their last row says what Enter does, and Grok's choices show their letters.
const START_RE = /^(?![ \t│┃]*[❯›>]).*(?:\benter (?:to )?(?:confirm|continue)\b|ctrl\+t to disable).*\s*$(?![^])|^ *(?:↑\/↓ Navigate · enter Confirm|Yes, proceed +y *\n *No, quit +n) *$/imu;
const BOX_RE = /^[ \t│┃]*[❯›>!]/u;

// Claude Code's spinner while a turn runs, e.g. "✽ Undulating… (3s · ↓ 75 tokens)"; a done turn reads "✻ Sautéed for 5s".
const CLAUDE_BUSY_RE = /^[·✢✳✶✻✽*][\s─]+\S[^\n]*…(?:\s+\(|\s*$)/mu;
// Its input box opens with a rule over a "❯" prompt, or ">" in 2.1.29x on Windows; ">>" is a shell continuation.
const CLAUDE_PROMPT_RE = /^──[^\n]*\n(?:❯|>(?!>))/mu;
export const MUSE_SCREEN_RE = /^\s*Muse Code\b|^── Voice input \(Alt\+V to start\) ─/mu;

export function claudeState(screenText = "") {
  if (MUSE_SCREEN_RE.test(screenText)) return undefined;
  if (CLAUDE_BUSY_RE.test(screenText)) return "busy";
  return CLAUDE_PROMPT_RE.test(screenText) ? "idle" : undefined;
}

// A box's side borders cut a wrapped line.
const compact = (text) => text.replace(/[\s│┃]+/g, "");
// Without the highlight, a spinner or the lines of a frame, which change while the same question stands. The spaces of "draft 1.txt" do not.
const bare = (row) => row.replace(/^[\s│┃]+|[\s│┃]+$/g, "").replace(/^(\d*)\s*\([•○]\)\s*|^[^\p{L}\p{N}]+/u, "$1");
const times = (screen, text) => screen.split(text).length;

/** The choices of the question that stands on the screen, null when none does. One without numbers counts only while a program runs. */
export function choices(screenText, program) {
  const at = screenText.search(MENU_RE);
  const start = at < 0 && program && START_RE.exec(screenText);
  if (at < 0 && !start) return null;
  const rows = start ? screenText.slice(0, start.index + start[0].trimEnd().length).split("\n").slice(-4) : screenText.slice(at).match(OPTION_RE) ?? [];
  return rows.map(bare);
}

/** The same with all that stands above and between them in the question's frame, or below a rule: two questions can offer the same choices. */
export function wholeQuestion(screenText, program) {
  const rows = choices(screenText, program);
  const at = screenText.search(MENU_RE);
  if (at < 0) return rows;
  const edge = /^[ \t]*[│┃]/u.test(screenText.slice(at)) ? /^(?![ \t]*[│┃])/u : /^[ \t]*─{8}/u;
  const above = screenText.slice(0, at).split("\n").slice(0, -1);
  const all = screenText.split("\n").slice(above.findLastIndex((row) => edge.test(row)) + 1).map(bare);
  return all.slice(0, all.lastIndexOf(rows.at(-1)) + 1).filter(Boolean);
}

/** The one way to type a line into a pane: letters, looks and Enter. In one write with the text Claude Code can take the Enter into a paste, and Gemini and Grok drop one that comes before they have drawn the text. */
export async function typeLine(session, { text, paste, person }, write, question) {
  const { pty, screen, program } = session;
  const pane = () => screen.snapshot({ maxScreenChars: 1, maxScrollbackChars: 0 });
  const engine = session.shellExecuting && session.engine;
  const menu = question();
  // A person's keys stay keys in a menu that stands there, behind the "!" of Gemini's shell, and in an editor.
  const keys = person && (menu || text.startsWith("!") || !engine);
  // Bare letters can answer a question that opens under them: a space is a yes in Gemini.
  const framed = paste || (!keys && pane().modes.includes(BRACKETED_PASTE_MODE));
  const patient = ["gemini", "agy", "grok"].includes(engine);
  const before = compact(screen.text());
  const line = compact(text);
  // An empty box's hint goes with the first letter, so a short text is also looked for right behind the caret.
  const marks = [FOLDED, line.slice(-16), `❯${line}`, `›${line}`, `>${line}`];
  let { entered } = session;
  const theirs = () => session.entered !== entered;
  let failure = null;
  let pressed = false;
  let late = false;
  let part = 0;
  let timer;
  const send = (data) => { Promise.resolve(write(data)).catch((cause) => { failure = cause; session.wake?.(); }); };
  const limit = () => {
    clearTimeout(timer);
    late = false;
    timer = setTimeout(() => { late = true; session.wake?.(); }, SHOWN_MS);
  };
  const ended = () => session.exitCode !== null || (!session.respawn && session.program !== program);
  const check = () => {
    if (failure) throw failure;
    // An Enter, ours or another's, has sent the line, whatever comes after it, and an answer can end its program.
    if (pressed || theirs() || (menu && ended())) return;
    if (session.exitCode !== null) throw new Error("Terminal has exited");
    if (session.retired || session.pty !== pty || session.respawn || (engine && ended())) throw new Error("Terminal session is stale; take a fresh snapshot");
  };
  // Each output of the program wakes it, and so does the end of the pane.
  const change = () => new Promise((resolve) => { session.wake = resolve; }).then(check);
  const pause = () => new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); });
  const shows = () => {
    const drawn = compact(screen.text());
    // A full PC draws a long text in pieces: the time counts from the last one.
    while (patient && part < line.length && drawn.includes(line.slice(0, part + 16))) {
      part += 16;
      limit();
    }
    return marks.some((mark) => times(drawn, mark) > times(before, mark));
  };
  const stands = () => {
    const draft = compact(screen.text().split("\n").findLast((row) => BOX_RE.test(row)) ?? "").slice(1);
    return draft !== "" && (draft.startsWith(FOLDED) || (draft.length < 16 ? line.startsWith(draft) : line.includes(draft)));
  };
  const look = () => JSON.stringify([screen.text(), pane().cursor]);
  try {
    limit();
    send(framed ? `\x1b[200~${text}\x1b[201~` : text);
    ({ entered } = session);
    const untilShown = async () => { while (!late && !theirs() && !shows()) await change(); };
    // A question that goes, if only until the next one asks the same, has its answer.
    let answered = false;
    if (menu) session.wake = () => { answered ||= !question(); };
    await (menu ? pause() : untilShown());
    for (let again = patient && !menu; again && !theirs() && shows(); again = !late) {
      await pause();
      if (shows()) break;
      await untilShown();
    }
    check();
    const shown = shows();
    const asked = question();
    const old = theirs() ? null : look();
    if (!theirs()) {
      // Words typed into a question stand in one of its choices, behind what was there or in its place.
      const words = (row) => compact(row.slice(menu.find((had) => row.startsWith(had))?.length ?? /^(?:\d+\.)?/.exec(row)[0].length));
      const same = (fresh) => fresh.length ? choices(screen.text(), engine)?.includes(fresh[0]) && fresh.every((row) => compact(row).includes(line) || line.includes(words(row))) : !answered && asked.length === menu.length;
      // The letters alone picked in the menu they were for, and an Enter would answer the next one.
      if (menu && (ended() || !(asked ? same(asked.filter((row) => !menu.includes(row))) : stands()))) return {};
      // The typed line can look like a menu itself behind the caret: "1. Fix the tests". A question brings a row that is neither in it nor stood there before, but for a clock.
      const known = (row) => line.includes(compact(row)) || before.replace(/\d+/g, "").includes(compact(row).replace(/\d+/g, ""));
      if (!menu && asked && !(choices(`❯ ${text}`) && asked.every(known))) throw new Error("A question opened in the terminal first");
      send("\r");
    }
    pressed = true;
    const taken = () => {
      if (menu && asked) return String(question()) !== String(asked);
      if (look() === old) return false;
      // An Enter that became a new line leaves the text in the box, and a question hides it.
      return !engine || ((shown || shows()) && (question() ? text.startsWith("/") || shows() : !stands()));
    };
    limit();
    while (!ended() && !session.retired && !taken()) {
      if (late || session.respawn) return { undrawn: true };
      await change();
    }
    return {};
  } finally {
    clearTimeout(timer);
    session.wake = null;
  }
}
