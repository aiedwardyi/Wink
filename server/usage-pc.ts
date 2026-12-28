// Which of the owner's other PCs a usage row is about, so this PC's windows can say so.
import type { Message } from "./store.ts";

type Pc = { deviceId: string; name: string; current: boolean };

export function withoutOtherPc(message: Message): Message {
  if (!message.tool?.otherPc) return message;
  const { otherPc: _otherPc, ...tool } = message.tool;
  return { ...message, tool };
}

export function usageAccountName(nickname?: string | null, account?: string) {
  const email = account?.trim();
  return nickname || (email && /^[^@\s:]+@[^@\s:]+$/.test(email) ? email : undefined);
}

export function workerUsageAccount(text: string, lookup: (engine: string, label: string) => string | undefined) {
  const match = /^LIMIT: \S+’s plan does not include this model\. Switched to ((Claude|Codex|Grok|Gemini|Muse) \d+) in the same pane\./.exec(text)
    ?? /^LIMIT: Grok hit its usage limit and started again on ((Grok) \d+) in the same pane\./.exec(text)
    ?? /^LIMIT: \S+(?: hit its usage limit|’s plan does not include this model)\. Its work so far stays in .+ Next in the Usage order with room: ((Claude|Codex|Grok|Gemini|Muse) \d+)\.$/.exec(text);
  if (!match) return;
  const name = lookup(match[2], match[1]);
  if (name) return { label: match[1], name };
}

// Keep the worker's numbered instruction intact for the bot.
export function clientUsageNote(message: Message & { workerUsage?: ReturnType<typeof workerUsageAccount> }): Message {
  if (!message.workerUsage) return message;
  const { workerUsage, ...row } = message;
  if (!row.text || row.roomWorker) return row;
  const prefix = row.text.includes("Switched to ") ? "Switched to " : row.text.includes("started again on ") ? "started again on " : "Next in the Usage order with room: ";
  return { ...row, text: row.text.replace(prefix + workerUsage.label, () => prefix + workerUsage.name) };
}

/** Undefined for this PC's rows, rows with no PC, and another person's bot in a team group. */
export function usagePc(message: Message, here: string, devices: () => readonly Pc[], ownBot: (botId: string) => boolean): { name?: string } | undefined {
  const owner = message.tool?.usageWait?.ownerDeviceId ?? message.tool?.usageLimit?.ownerDeviceId;
  if (!owner || owner === here) return undefined;
  const pc = devices().find((device) => device.deviceId === owner && !device.current);
  if (pc) return { name: pc.name };
  return !message.from || ownBot(message.from.botId) ? {} : undefined;
}
