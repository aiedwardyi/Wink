import type { Bot, Group, GroupDefaultResponder, Message } from "@/state/store";
import { t, type Translate } from "./i18n";

/** Be defensive around rooms loaded while an older server is still running,
 * and around a lead removed by another client before the group patch arrives. */
export function effectiveDefaultResponder(
  group: Pick<Group, "defaultResponder">,
  members: Array<{ id: string }>,
): GroupDefaultResponder {
  const value = group.defaultResponder;
  if (value?.kind === "everyone" || value?.kind === "mentions") return value;
  if (value?.kind === "member" && members.some((member) => member.id === value.botId)) return value;
  return members[0] ? { kind: "member", botId: members[0].id } : { kind: "mentions" };
}

export function defaultResponderName(group: Pick<Group, "defaultResponder">, members: Array<Pick<Bot, "id" | "name">>): string | null {
  const value = effectiveDefaultResponder(group, members);
  if (value.kind !== "member") return null;
  return members.find((member) => member.id === value.botId)?.name ?? null;
}

export function groupResponseHint(group: Pick<Group, "dm" | "defaultResponder">, members: Array<Pick<Bot, "id" | "name">>, translate: Translate = t): string {
  if (group.dm) return translate("room.hint.dm");
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return translate("room.hint.everyone");
  if (value.kind === "mentions") return translate("room.hint.mentions");
  const name = defaultResponderName(group, members) ?? translate("room.leadBot");
  return translate("room.hint.lead", { name });
}

/** Complete composer placeholder for a room — never an English fragment glued into another phrase. */
// A textarea cannot ellipsize its placeholder, and the box stops growing at six lines.
const HINT_NAME_MAX = 40;

function hintName(name: string): string {
  const chars = Array.from(name);
  return chars.length > HINT_NAME_MAX ? `${chars.slice(0, HINT_NAME_MAX - 1).join("")}…` : name;
}

export function groupComposerHint(group: Pick<Group, "name" | "dm" | "defaultResponder">, members: Array<Pick<Bot, "id" | "name">>, translate: Translate = t): string {
  const name = hintName(group.name);
  if (group.dm) return translate("composer.roomDm", { name });
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return translate("composer.roomEveryone", { name });
  if (value.kind === "mentions") return translate("composer.roomMentions", { name });
  const lead = defaultResponderName(group, members) ?? translate("room.lead");
  return translate("composer.roomLead", { name, lead });
}

/** Same routing sendGroup uses: explicit @mentions win, then the replied-to
 * member, otherwise the room's default responder. Keep this aligned with server/store.ts
 * `roomResponders` / `mentionedBots`. */
export function roomRespondersForComposer<T extends { id: string; name: string; hidden?: boolean }>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder">,
  replyTo?: Pick<Message, "from" | "author"> | null,
  picked?: readonly string[],
): T[] {
  const available = members.filter((member) => !member.hidden);
  if (/(?:^|\s)@everyone\b/i.test(text)) return available;
  const mentioned = mentionedMembers(text, available, picked);
  if (mentioned.length) return mentioned;
  const replied = members.find((member) => member.id === replyTo?.from?.botId);
  if (replied) return replied.hidden ? [] : [replied];
  if (replyTo?.author?.owner) return [];
  const fallback = effectiveDefaultResponder(group, available);
  if (fallback.kind === "everyone") return available;
  if (fallback.kind === "member") {
    const lead = available.find((member) => member.id === fallback.botId);
    return lead ? [lead] : [];
  }
  return [];
}

function mentionedMembers<T extends { id?: string; name: string; hidden?: boolean }>(text: string, peers: T[], picked: readonly string[] = []): T[] {
  const candidates = peers
    .filter((p) => !p.hidden && p.name.trim())
    .sort((a, b) => b.name.length - a.name.length);
  const lower = text.toLowerCase();
  const found: T[] = [];
  let at = -1;
  while ((at = lower.indexOf("@", at + 1)) !== -1) {
    if (at > 0 && !/\s/.test(text[at - 1])) continue;
    const rest = lower.slice(at + 1);
    const named = candidates.filter((p) => {
      const name = p.name.toLowerCase();
      if (!rest.startsWith(name)) return false;
      const after = rest[name.length];
      return after === undefined || !/[a-z0-9]/i.test(after);
    });
    const chosen = named.filter((p) => p.name.length === named[0]!.name.length && p.id !== undefined && picked.includes(p.id));
    const hit = chosen.find((p) => !found.includes(p)) ?? chosen[0] ?? named[0];
    if (hit && !found.includes(hit)) found.push(hit);
  }
  return found;
}
