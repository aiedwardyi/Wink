import { redactSecretsInText } from "../redact.ts";

export const questionText = (sender, text) => "@" + sender.name + "\n\n" + text;

// Only the public question belongs in the bubble. The provider gets a private envelope.
export function peerQuestions(accepted, message) {
  const incoming = new Map();
  let saved;
  function remember(marker, source) {
    if (source.cardContinuation) return;
    const text = source.userMessage?.text ?? source.transcriptText;
    if (text) incoming.set(marker, redactSecretsInText(source.peerSender ? questionText(source.peerSender, text) : text));
  }
  function read(id, marker) {
    if (incoming.has(marker)) return incoming.get(marker);
    saved ??= new Map(Array.from(accepted().values(), row => [row.messageId, row.winkId]));
    const key = saved.get(id);
    const row = key && message(key);
    if (row?.role === "user" && (row.from?.botId || row.waited && row.sendId === key)) return row.text;
  }
  return { remember, read, hidden: new Set() };
}
