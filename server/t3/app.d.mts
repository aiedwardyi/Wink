import type { IncomingMessage, ServerResponse } from "node:http";

type ChatBot = { id: string; threadId: string; name: string; cwd: string; modelSelection: object };

export function createApp(options: {
  root: string;
  lookup: (id: string, byThread?: boolean) => ChatBot | undefined;
  context: (bot: ChatBot) => string;
}): {
  handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;
  close: () => Promise<void>;
};
