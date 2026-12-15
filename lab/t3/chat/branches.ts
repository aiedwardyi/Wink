import type { Bot } from "../../../src/state/store-types.ts";

type Binding = { projectId: string; t3ThreadId: string };
export type Branch = (threadId: string, messageId: string, parent?: Binding) => Promise<Binding>;

// Use the open chat's own projection and receipts, including after a restart.
const chats = new Map<string, { bot: () => Bot; branch: Branch }>();

export function registerBranches(root: string, bot: () => Bot, branch: Branch) {
  const key = JSON.stringify([root, bot().threadId]);
  const chat = { bot, branch };
  chats.set(key, chat);
  return () => { if (chats.get(key) === chat) chats.delete(key); };
}

export function branchChat(root: string, threadId: string) {
  return chats.get(JSON.stringify([root, threadId]));
}
