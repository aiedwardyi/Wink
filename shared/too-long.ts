// How each engine and local server says that a text is longer than its model holds, by its own code or docs. Limits on rates, answers and files read alike, so only whole phrases count.
const PHRASES = [
  // Claude Code 2.1.358 and the Claude API
  "prompt(?: is |_)too[ _]long", "input is too long for requested model", "conversation too long", "context limit reached", "below the context limit", "exceed context limit:", "autocompact is thrashing:",
  // Codex 0.180.0, OpenAI, and whoever speaks like it: Grok, Muse, Unsloth
  "context[ _]?(?:window|length)[ _]?exceeded", "ran out of room in the model's context window", "input exceeds the maximum length of ",
  "exceeds? the (?:(?:available|maximum|model's|[\\d,]+-token) ){0,2}context (?:window|size|length)", "maximum context length (?:is|of) ",
  // Gemini
  "input token count exceeds the maximum number of tokens", "fit in the available context limit",
  // Grok
  "maximum prompt length is ", "too long for this model", "input length [\\d,]+ exceeds the maximum allowed length of ",
  // llama-server
  "exceed_context_size_error", "larger than the max context size",
  // Ollama, LM Studio, Muse, Unsloth
  "(?:longer|greater) than the (?:model's )?context length", "tokens when (?:the )?context (?:the )?overflows", "message too long: [\\d,]+ tokens",
];
// a phrase inside a path or a quoted file name is that file's
const TOO_LONG = new RegExp(`(?<![\\\\/])(?:${PHRASES.join("|")})(?![\\\\/]|\\.\\w|[^'"\`\\n]*\\.[a-z]\\w{0,4}['"\`])`, "i");
// these reasons come first: they quote a file's name, or what a hook, a closing process or a cut-off left behind
const OTHER_REASON = /^(?:error: )?(?:[\w ]+ hook failed \(|[\w-]+ exited (?:-?\d+|null|unknown)\b|\[ede_diagnostic\]|project folder not found:|spawn failed:|file refused:|(?:cannot|can't|could not|couldn't|failed to|unable to) (?:read|open|load|find|write) |E(?:NOENT|ACCES|PERM|ISDIR)\b|(?:\[Errno \d+\] )?no such file|(?:open|read|stat) (?:[a-z]:)?[\\/])/i;

/** Whether these are a model's own words that a text is longer than it holds. */
export const saysTooLong = (words: string): boolean => !OTHER_REASON.test(words) && TOO_LONG.test(words);

// Wink's own lines for a refused turn, by what is too much for the model: the message, what the turn did, or all that goes with every message.
const LINES = { message: "This message is too big for", turn: "This turn grew too long for", chat: "This chat needs more room than" };
type TooMuch = keyof typeof LINES;

export const tooLongLine = (what: TooMuch, model: string): string => `${LINES[what]} ${model}`;

export function readTooLongLine(line: string): { what: TooMuch; model: string } | undefined {
  const what = (["message", "turn", "chat"] as const).find((key) => line.startsWith(`${LINES[key]} `));
  return what && { what, model: line.slice(LINES[what].length + 1) };
}
