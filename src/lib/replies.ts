import { attachedFilePreview, linkWords } from "@/lib/composer-attachments";
import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { visitorName } from "../../shared/visitors";

export function replySnippet(text: string, limit = 160): string {
  const withImages = text.replace(/<attached-image\s+path="[^"]*"(?:\s+[a-z]+="[^"]*")*\s*\/>/g, "[image]");
  const clean = linkWords(attachedFilePreview(withImages, (name) => `[file: ${name}]`))
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}
export function replyAuthor(message: Message, fallback = t("chrome.aBot")): string {
  return (message.author && visitorName(message.author)) ?? message.from?.name ?? (message.role === "user" ? t("chat.you") : fallback);
}
