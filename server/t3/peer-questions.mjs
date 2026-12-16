import { redactSecretsInText } from "../redact.ts";

export const questionText = (sender, text) => "@" + sender.name + "\n\n" + text;

// Only the public question belongs in the bubble. The provider gets a private envelope.
export function peerQuestions(accepted, message) {
  const incoming = new Map();
  let saved;
  function remember(marker, source) {
    if (source.peerSender && source.transcriptText && !source.cardContinuation) {
      incoming.set(marker, redactSecretsInText(questionText(source.peerSender, source.transcriptText)));
    }
  }
  function read(id, marker) {
    if (incoming.has(marker)) return incoming.get(marker);
    saved ??= new Map(Array.from(accepted().values(), row => [row.messageId, row.winkId]));
    const key = saved.get(id);
    const row = key && message(key);
    if (row?.role === "user" && row.from?.botId) return row.text;
  }
  return { remember, read };
}
