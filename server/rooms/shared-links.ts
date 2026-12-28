// A bot's reply links files on its own PC; the room keeps a copy of each, so the
// same link opens for everyone. The log is append-only and a copy lands after
// its line, so the copies travel beside the line, as reactions do.
import { createReadStream } from "node:fs";

import { answerParts, CHAIN_LINES } from "../../shared/bot-chain.ts";
import { isRelativeHref, localFilePath } from "../../shared/markdown-file-target.ts";
import { asIs, inert, type PromptText } from "../replies.ts";
import { oneLineName } from "../../shared/room-routing.ts";
import { linksIn, mayLink, type StagedLinks } from "../shared-files.ts";
import type { Message, Store } from "../store.ts";
import type { HostedGroup } from "./asks.ts";
import { recentTeamEntries, roomById, roomEntry, type RoomEntry, type RoomFile } from "./db.ts";
import { broadcastDoorLinks, linksLanded } from "./door-streams.ts";
import { copyRoomFile, discardUnpostedRoomFile, keepLinkedRoomFiles, roomFilePath } from "./files.ts";
import type { GuestClient, GuestResult, PostedLines } from "./guest-client.ts";
import { holdsRoomLine } from "./mirror.ts";

type Rows = Pick<Store, "messagesFor" | "patchMessage">;

const lastRead = new Map<string, { entryId: string; hrefs: Promise<Set<string>> }>();

/** A long answer's row keeps one set of links for all its lines. */
export const rowLinks = (row: Pick<Message, "roomEntryId" | "roomParts">, links: Record<string, RoomFile>) =>
  [row.roomEntryId!, ...(row.roomParts ?? [])].map((id) => ({ id, links }));

/** The links in a bot's line, read once for all the files its PC sends one by one. */
export function lineLinks(entry: RoomEntry): Promise<Set<string>> {
  const last = lastRead.get(entry.author.id);
  if (last?.entryId === entry.id) return last.hrefs;
  const hrefs = linksIn(entry.text);
  lastRead.set(entry.author.id, { entryId: entry.id, hrefs });
  return hrefs;
}

/** Puts the room's copies behind links `entry` holds; false when its line is gone or no link can hold one. */
export function linkRoomFiles(store: Rows, group: HostedGroup, entry: RoomEntry, files: Record<string, RoomFile>): boolean {
  const { roomId } = group.hosted;
  const message = store.messagesFor(group.threadId).find((row) => holdsRoomLine(row, entry.id));
  // Every object has a `toString` or `__proto__` of its own, which would read as a file.
  const kept = Object.entries(files).filter(([href]) => !(href in {}));
  if (!message || !kept.length) return false;
  const links = { ...message.roomLinks, ...Object.fromEntries(kept) };
  keepLinkedRoomFiles(roomId, kept.map(([, file]) => file.id));
  store.patchMessage(group.threadId, message.id, { roomLinks: links });
  broadcastDoorLinks(roomId, rowLinks(message, links));
  return true;
}

/** The copies of a host's bot's answer, put beside the line `entryId` it was posted as; one that can't be shared leaves its text as it was. */
export async function shareHostLinks(store: Rows, group: HostedGroup, entryId: string | undefined, staging: Promise<StagedLinks>): Promise<void> {
  const { roomId } = group.hosted;
  const { links, done } = await staging;
  try {
    const entry = entryId && roomEntry(roomId, entryId);
    if (!entry) return;
    for (const { href, name, path, uploadId } of links) {
      const file = await copyRoomFile(path, roomId, { owner: "host", name, uploadId, still: () => Boolean(roomById(roomId)) }).catch(() => null);
      if (file && !linkRoomFiles(store, group, entry, { [href]: file })) discardUnpostedRoomFile(roomId, file.id);
    }
  } finally {
    await done();
  }
}

/** The same for this PC's own bot in a room another PC hosts: each line the host makes of the answer gets its own files. */
export async function shareMemberLinks(client: Pick<GuestClient, "upload" | "linkFiles" | "linksOver" | "discard" | "takesLinks" | "resend">, roomId: string, staging: Promise<StagedLinks>, posted: PostedLines): Promise<void> {
  // copies that could not be made end the wait for them too
  const staged = await staging.catch((error: unknown) => ({ links: [], done: () => Promise.reject(error) }) as StagedLinks);
  try {
    for (const posting of posted) {
      const line = await posting;
      if (!line || !client.takesLinks(roomId) || !mayLink(line.text)) continue;
      const over = () => client.linksOver(roomId, line.id);
      // a second miss lets the bots start; the file still goes to the people once the host takes it
      const send = <T>(post: () => Promise<GuestResult<T>>) => {
        let missed = 0;
        return client.resend(roomId, async () => {
          const reply = await post();
          if (!reply.ok && missed++) await over();
          return reply;
        });
      };
      try {
        const hrefs = staged.links.length ? await linksIn(line.text) : new Set<string>();
        for (const { href, name, path, bytes, uploadId } of staged.links) {
          if (!hrefs.has(href)) continue;
          const file = await send(() => client.upload(roomId, createReadStream(path), name, uploadId, String(bytes)));
          if (file.ok && !(await send(() => client.linkFiles(roomId, line.id, { [href]: file.value.id }))).ok) await client.discard(roomId, [file.value.id]);
        }
      } finally {
        await client.resend(roomId, over);
      }
    }
  } finally {
    await staged.done();
  }
}

export const FILES_LINE = "Files on these lines, saved on this PC:";

/** For a bot's prompt: each file `text` links that has no copy among `links`. */
export async function missingFiles(text: string, links: Record<string, unknown>): Promise<PromptText[]> {
  const hrefs = mayLink(text) ? await linksIn(text).catch(() => []) : [];
  return [...hrefs].flatMap((href) => {
    if (Object.hasOwn(links, href)) return [];
    const path = localFilePath(href) ?? (isRelativeHref(href) && !/^[#?]/.test(href) ? href : "");
    const name = path.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/\s+/g, " ").slice(0, 200);
    return name ? [inert`${oneLineName(name)}: (could not download)`] : [];
  });
}

/** What a host's bot reads of the files teammates' bots linked in the lines that woke it and the ones they answer, once each copy came or can't. */
export async function teamLinkedFiles(store: Rows, group: HostedGroup, lineIds: readonly (string | undefined)[]): Promise<string> {
  const { roomId } = group.hosted;
  const held = (id: string | undefined) => (id && roomEntry(roomId, id)) || [];
  const asked = lineIds.flatMap(held);
  const lines = new Map([...asked, ...asked.flatMap((entry) => held(entry.replyToId))].filter(({ author }) => author.kind === "bot" && author.owner)
    .flatMap((entry) => answerParts(entry, () => recentTeamEntries(roomId, CHAIN_LINES, entry.seq))).map((entry) => [entry.id, entry]));
  const out: PromptText[] = [];
  for (const entry of lines.values()) {
    await linksLanded(entry.id);
    const links = store.messagesFor(group.threadId).find((row) => holdsRoomLine(row, entry.id))?.roomLinks ?? {};
    out.push(...Object.values(links).map((file) => inert`${oneLineName(file.name)}: ${asIs(roomFilePath(roomId, file.id))}`), ...await missingFiles(entry.text, links));
  }
  return out.length ? [FILES_LINE, ...out.map((line) => line.text)].join("\n") : "";
}

/** A file removed in Media leaves every link to it plain again. */
export function unlinkRoomFile(store: Rows, group: HostedGroup, fileId: string): void {
  for (const message of store.messagesFor(group.threadId)) {
    const kept = Object.entries(message.roomLinks ?? {}).filter(([, file]) => file.id !== fileId);
    if (!message.roomLinks || kept.length === Object.keys(message.roomLinks).length) continue;
    const links = Object.fromEntries(kept);
    store.patchMessage(group.threadId, message.id, { roomLinks: kept.length ? links : undefined });
    broadcastDoorLinks(group.hosted.roomId, rowLinks(message, links));
  }
}
