// Who works in a group right now: the bot in its main chat, and every bot answering beside it in a slot of its own.
import type { Group, Message } from "@/state/store";

export type Speakers = Pick<Group, "busyBotId" | "replying">;

/** The bot in the main chat. `busyBotId` can also name the first slot when the main chat is free. */
export const mainSpeakerId = ({ busyBotId, replying }: Speakers): string | undefined =>
  busyBotId && !replying?.some((work) => work.id === busyBotId && !work.short) ? busyBotId : undefined;

export const worksInGroup = ({ busyBotId, replying }: Speakers, botId?: string): boolean =>
  Boolean(botId) && (busyBotId === botId || Boolean(replying?.some((work) => work.id === botId)));

/** The main chat's own rows: a bot in a slot leaves the main bot's step and live text alone. */
export const mainRows = (messages: Message[]): Message[] =>
  messages.some((row) => row.roomReplyId) ? messages.filter((row) => !row.roomReplyId) : messages;
