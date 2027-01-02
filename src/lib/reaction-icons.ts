// Files, not inline markup: inline copies share gradient ids and draw blank once the first copy is skipped by layout.
const ICONS = import.meta.glob<string>("../assets/reactions/*.svg", { query: "?no-inline", import: "default", eager: true });

const SLUG: Record<string, string> = {
  "👍": "thumbs-up",
  "👎": "thumbs-down",
  "❤": "red-heart",
  "🔥": "fire",
  "🚀": "rocket",
  "💡": "light-bulb",
  "👌": "ok-hand",
  "❓": "red-question-mark",
  "😂": "face-with-tears-of-joy",
  "😮": "face-with-open-mouth",
  "👀": "eyes",
  "🤝": "handshake",
  "💀": "skull",
  "🎉": "party-popper",
};

export const reactionIcon = (emoji: string): string | undefined => ICONS[`../assets/reactions/${SLUG[emoji.replace(/️/g, "")]}.svg`];
