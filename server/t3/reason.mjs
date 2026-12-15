// Names a failure for the log. Quoted parts can hold a message, and long strings can be a token or key.
export function reason(error) {
  const name = error?.name ?? "Error";
  // A parser quotes the text it could not read.
  if (typeof error?.message !== "string" || !error.message || error instanceof SyntaxError) return name;
  const text = error.message.split(/\r?\n/, 1)[0]
    .replace(/(["`]).*?(?:\1|$)/g, "[text]")
    .replace(/\bBearer\s+\S+/gi, "[key]")
    .replace(/\S+@\S+/g, "[address]")
    .replace(/[\w.+/=-]{24,}/g, part => /\d/.test(part) ? "[id]" : part)
    .replace(/\b(?:sk|pk|key|ghp|xox\w)[-_]\S+/gi, "[key]")
    .slice(0, 300);
  const code = error.cause?.code ?? error.code;
  return name + ": " + text + (typeof code === "string" ? " (" + code + ")" : "");
}
