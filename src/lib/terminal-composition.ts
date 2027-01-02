import type { Terminal } from "@xterm/xterm";

// The keys a terminal takes. Any other one (Shift, Cmd, Hanja, volume) leaves a composition running.
const TERMINAL_KEY = /^(?:.|Enter|Tab|Escape|Backspace|Delete|Insert|Home|End|Page.+|Arrow.+|F\d+)$/u;

// xterm reads its textarea a timer tick late, so text goes out from its own event and never stays in there to be read again.
export function terminalComposition(terminal: Terminal, host: HTMLElement) {
  const area = terminal.textarea;
  const listening = new AbortController();
  let open: string | null = null;
  const send = (text: string, typed: boolean) => {
    if (area) area.value = "";
    if (text) terminal.input(text, typed);
  };
  const finish = () => {
    if (!area || open === null) return;
    const text = open;
    open = null;
    // Hides xterm's overlay; emptying the textarea is what ends the browser's own composition.
    area.dispatchEvent(new Event("compositionend"));
    send(text, false);
  };
  // xterm writes a keypress itself, so its letter must not reach the textarea as well.
  const typed = area && terminal.onKey(({ domEvent }) => { if (domEvent.type === "keypress") domEvent.preventDefault(); });
  if (area) {
    const capture = { capture: true, signal: listening.signal };
    host.addEventListener("compositionstart", () => {
      open = "";
      // The selection goes when typing starts, not when it ends: Ctrl+C may end it, and copies what was selected meanwhile.
      terminal.input("", true);
    }, capture);
    host.addEventListener("compositionupdate", (event) => { if (open !== null) open = event.data; }, capture);
    host.addEventListener("compositionend", (event) => {
      if (open === null) return;
      open = null;
      send(event.data, false);
    }, capture);
    host.addEventListener("input", (event) => {
      if (open !== null || !(event instanceof InputEvent) || event.inputType !== "insertText" || !event.data) return;
      event.stopPropagation();
      send(event.data, true);
    }, capture);
    host.addEventListener("paste", (event) => {
      finish();
      // xterm sends the text itself but lets the browser put it in the textarea too.
      event.preventDefault();
    }, capture);
    host.addEventListener("blur", finish, capture);
  }
  return {
    // False when the key is not the terminal's to take.
    keydown(event: KeyboardEvent) {
      if (event.keyCode === 229) {
        // xterm compares the textarea before and after this key; a right click on a selection leaves text in it.
        if (area && open === null) area.value = "";
        return true;
      }
      if (open === null) return true;
      if (!TERMINAL_KEY.test(event.key)) return false;
      finish();
      return true;
    },
    dispose() {
      finish();
      typed?.dispose();
      listening.abort();
    },
  };
}
