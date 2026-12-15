import type { IncomingMessage, ServerResponse } from "node:http";
import type { Message } from "../store.ts";
import type { claudeAccounts } from "./claude.ts";

type ChatBot = { id: string; threadId: string; name: string; cwd: string; modelSelection: object };

export function createApp(options: {
  root: string;
  restoreAccounts: () => Promise<unknown>;
  claudeAccounts: () => ReturnType<typeof claudeAccounts>;
  copiedHistory?: (threadId: string) => Message[];
  lookup: (id: string, byThread?: boolean) => ChatBot | undefined;
  context: (bot: ChatBot) => string;
  pin: (bot: ChatBot) => void;
  integrations: (botId: string, threadId: string) => { agents: object; terminal: object | null };
  started: (bot: ChatBot, turnId: string, root?: string | null) => void;
  activity: (bot: ChatBot, activity: "working" | "waiting-on-you" | "idle") => void;
  settled: (bot: ChatBot, turnId: string, ok: boolean) => void;
}): {
  ask: (botId: string, text: string, root?: string | null) => Promise<{ text: string; replied: boolean }>;
  reply: (threadId: string, id: string, from: { botId: string; name: string; color: string }, text: string) => void;
  launch: (threadId: string, row: object) => void;
  handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;
  messageLookup: (method: string, url: URL) => boolean;
  react: (threadId: string, messageId: string, emoji: string, by: string) => Promise<Message | null | undefined>;
  close: () => Promise<void>;
};
