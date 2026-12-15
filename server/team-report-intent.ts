import type { PhoneRelayStatus } from "../shared/relay-protocol.ts";
import { REPORT_OWNER } from "../shared/team-report.ts";

export const TEAM_REPORT_RULE = "The user asked to send this to the team owner. Use report_issue to collect the evidence, then send it. If an earlier report failed or was never confirmed, retry that one unless they attached something new.";

const CALL_PHRASE = /에디\s*에게\s*보[내네](?:[ \t]*(?:줘요?|주세요|줄래요?|요))?[ \tㅋㅎㅠㅜ~^。！？]*(?:[.!?…]|\r?\n|$)/u;

export function reportOwnerConnected(status: PhoneRelayStatus, owner: string | null): boolean {
  return status.state === "connected" && owner !== null && REPORT_OWNER.test(owner) && status.reportOwner === owner;
}

function requestText(raw: string): string {
  return raw.replace(/<pasted-text\b[^>]*>[\s\S]*?(?:<\/pasted-text>|$)/gi, "")
    .replace(/<attached-(?:image|file)\b[^>]*>/gi, "")
    .replace(/```[\s\S]*?(?:```|$)/g, "").replace(/^\s*>.*$/gm, "")
    .replace(/["“][^"”]*["”]|‘[^’]*’|「[^」]*」|『[^』]*』|`[^`]*`|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu, "").trim();
}

export function reportIntent(raw: string): "send" | "none" {
  const text = requestText(raw);
  if (/(?:imported|forwarded|quoted|transcript|인용|전달받은)\s*(?:text|message|instructions|내용|메시지)?\s*:/i.test(text)) return "none";
  return CALL_PHRASE.test(text) ? "send" : "none";
}
