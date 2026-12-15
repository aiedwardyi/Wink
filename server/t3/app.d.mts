import type { IncomingMessage, ServerResponse } from "node:http";
import type { Message } from "../store.ts";
import type { claudeAccounts, codexAccounts } from "./claude.ts";
import type { ModelSelection } from "../contracts.ts";
import type { StartTurnOptions } from "../index.ts";
import type { StartedTurn } from "../send-receipt.ts";
import type { chatLifecycle } from "./lifecycle.ts";
import type { ChatRecord } from "./record.ts";
import type { chatCards } from "./cards.ts";

type ChatBot = { id: string; threadId: string; name: string; cwd: string; modelSelection: object };

export function createApp(options: {
  root: string;
  record?: ChatRecord;
  writers?: Map<string, string>;
  occupied?: (id: string, threadId: string) => boolean;
  busyRejection?: (reason: string) => Error;
  restoreAccounts: () => Promise<unknown>;
  claudeAccounts: () => ReturnType<typeof claudeAccounts>;
  codexAccounts: () => ReturnType<typeof codexAccounts>;
  pick: (id: string, selection: ModelSelection) => void;
  copiedHistory?: (threadId: string) => Message[];
  lookup: (id: string, byThread?: boolean) => ChatBot | undefined;
  context: (bot: ChatBot) => string;
  pin: (bot: ChatBot) => void;
  integrations: (botId: string, threadId: string, depth: number) => { agents: object; terminal: object | null };
  sent: (req: IncomingMessage, threadId: string) => void;
  publish: (frame: Record<string, unknown>) => void;
  clientMessage: (message: Message) => Message;
  hosted: (groupId: string) => boolean;
} & ReturnType<typeof chatLifecycle> & ReturnType<typeof chatCards>): {
  owns: (botId: string, source?: StartTurnOptions) => boolean;
  writer: (botId: string) => string | undefined;
  refresh: (botId: string) => void;
  refreshRights: (botId: string) => void;
  card: (threadId: string, row: Message) => Promise<void>;
  assertLegacy: (botId: string, source?: StartTurnOptions) => void;
  start: (botId: string, text: string, source?: StartTurnOptions) => Promise<StartedTurn>;
  interrupt: (threadId: string, turnId?: string) => Promise<boolean>;
  ask: (botId: string, text: string, root?: string | null, source?: StartTurnOptions) => Promise<{ text: string; replied: boolean }>;
  reply: (threadId: string, id: string, from: { botId: string; name: string; color: string }, text: string) => void;
  launch: (threadId: string, row: object) => void;
  handle: (req: IncomingMessage, res: ServerResponse, url: URL, owner: boolean) => Promise<void>;
  messageLookup: (method: string, url: URL) => boolean;
  page: (threadId: string, limit?: number) => Promise<{ messages: Message[]; activeLeafId: string | null; hasMore: boolean } | undefined>;
  react: (threadId: string, messageId: string, emoji: string, by: string) => Promise<Message | null | undefined>;
  close: () => Promise<void>;
};
