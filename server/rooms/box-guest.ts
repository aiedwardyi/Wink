import { createHash, randomBytes, sign } from "node:crypto";

import { CHAIN_LINES } from "../../shared/bot-chain.ts";
import { pickedList } from "../../shared/chat-options.ts";
import { groupLineResponders, HOST_LABELS } from "../../shared/room-routing.ts";
import { deviceCodes } from "../../shared/wink-codes.mjs";
import { newId } from "../contracts.ts";
import { sameText, sha256 } from "../phone-devices.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { BoxLink, openRoomBox, provenBoxSeat, type BoxAccess } from "./box-link.ts";
import { MAX_PEOPLE, newCredential } from "./invites.ts";
import {
  boxPeople, joinedBox, joinedCode, joinedEntries, joinedEntry, joinedKey, joinedRoom, keepSentLine, pendingBoxPosts, personLineKey,
  pinJoinedBox, readJoined, readJoinedBox, syncedRoomBots, unsentLine, type JoinedEntry, type JoinedPost, type JoinedRoom, type JoinedState,
} from "./joined.ts";
import { joinerName } from "./names.ts";
import { boxClaim, boxLineId, type OpenBoxLine, type RoomBox } from "./room-box.ts";
import { isOwnerRoomCode } from "./seat-key.ts";

export interface BoxGuestDeps {
  localBotId?(syncId: string): string | undefined;
  onClaim?(roomId: string, entry: JoinedEntry, id: string, botId: string, quote: JoinedEntry | undefined, begin: () => boolean): void;
  hasBot?(botId: string): boolean;
}

const unready = { status: 503, body: { error: "unavailable" } };
const denied = { status: 403, body: { error: "forbidden" } };
const entriesOf = (room: JoinedRoom, lines: OpenBoxLine[]) => {
  if (!lines.length) return [];
  const head = joinedEntries(room.roomId, 1)[0]?.seq ?? 0;
  return lines.flatMap(({ id, at, member, line }, position): Array<{ item: OpenBoxLine; entry: JoinedEntry }> => {
    const bot = line.botId && room.state?.bots.find((b) => b.id === line.botId);
    if (line.botId && !bot) return [];
    const author: JoinedEntry["author"] = bot ? { kind: "bot", name: bot.name, id: bot.id }
      : member.owner ? { kind: "host", name: member.name, id: "host" } : { kind: "person", name: member.name, id: member.id };
    return [{ item: lines[position]!, entry: {
      id, at, author, seq: head + position + 1, text: line.text, ...(line.replyToId && { replyToId: line.replyToId }),
      ...(!bot && member.owner && { seat: member.id }),
      ...(!bot && line.responderIds && { responderIds: line.responderIds }),
    } }];
  });
};

function responders(state: JoinedState, post: JoinedPost, quote?: JoinedEntry | null) {
  const people = [state.host, ...HOST_LABELS].map((name) => ({ id: "host", name })).concat(state.people);
  return groupLineResponders(post.text, state.bots, state.teamBots ?? [], people, state.answers ?? { kind: "mentions" }, quote, post.mentionIds, post.mentionAt).map(({ id }) => id);
}

function offlinePost(room: JoinedRoom, post: JoinedPost, lines: OpenBoxLine[]) {
  if (!room.state || post.responderIds) return post;
  const entries = entriesOf(room, lines).map(({ entry }) => entry);
  const quote = post.replyToId ? joinedEntry(room.roomId, post.replyToId) ?? entries.find((entry) => entry.id === post.replyToId) : undefined;
  const line = ({ id, text, author }: JoinedEntry) => ({ id, text, author, role: author.kind === "bot" ? "bot" : "user" });
  const list = pickedList([...joinedEntries(room.roomId, CHAIN_LINES), ...entries].map(line), post.text, Boolean(post.mentionIds?.length), quote && line(quote));
  return { ...post, responderIds: list ? [list.author.id] : responders(room.state, post, quote) };
}

export class GuestBox {
  private readonly roomId: string;
  private readonly access: BoxAccess;
  private readonly deps: BoxGuestDeps;
  private readonly changed: () => void;
  private readonly offline: () => boolean;
  private link?: BoxLink;
  private watching = false;
  private full?: string;
  private held: OpenBoxLine[] = [];

  constructor(roomId: string, access: BoxAccess, deps: BoxGuestDeps, changed: () => void, offline: () => boolean) {
    this.roomId = roomId;
    this.access = access;
    this.deps = deps;
    this.changed = changed;
    this.offline = offline;
  }

  start(header?: string) {
    const creds = joinedKey(this.roomId);
    const pk = header ?? joinedBox(this.roomId)?.pk;
    if (!creds || !pk) return;
    if (!this.link) {
      const box = openRoomBox(this.access, this.roomId, creds.relayHost, pk);
      if (!box) return;
      if (header) pinJoinedBox(this.roomId, header);
      this.link = new BoxLink(box);
      this.held = box.lines;
    }
    if (!this.watching) {
      this.watching = true;
      this.link.watch(() => this.sync(), () => { this.watching = false; });
    }
  }

  close() {
    this.link?.close();
    this.link = undefined;
    this.watching = false;
  }

  final(entries: readonly JoinedEntry[]) {
    if (!this.link || !entries.length) return;
    const seen = joinedBox(this.roomId)?.seen ?? 0;
    const ids = new Map(entries.map((entry) => [entry.id, entry.seq]));
    this.held = this.held.filter((item) => {
      const seq = ids.get(item.id);
      if (!seq) return true;
      if (item.seq <= seen) readJoined(this.roomId, seq);
      this.link!.box.forget(item.id);
      return false;
    });
  }

  view(room: JoinedRoom) {
    return entriesOf(room, this.held).map(({ entry }) => entry);
  }

  summary(room: JoinedRoom) {
    if (!this.held.length) return;
    const seen = joinedBox(this.roomId)?.seen ?? 0;
    const entries = entriesOf(room, this.held);
    const unread = entries.filter(({ item }) => item.seq > seen && (item.line.botId || (item.member.id !== room.me.id && !(item.member.owner && room.me.host)))).length;
    return { unread, lastEntry: entries.at(-1)?.entry };
  }

  read(room: JoinedRoom, seq: number) {
    const found = entriesOf(room, this.held).find(({ entry }) => entry.seq === seq);
    if (!found) return false;
    if (readJoinedBox(this.roomId, found.item.seq)) this.changed();
    return true;
  }

  delivered(sendId: string) {
    const me = joinedRoom(this.roomId)?.me;
    return this.held.some((item) => item.member.id === me?.id && item.line.sendId === sendId);
  }

  isFull(sendId: string) {
    return this.full === sendId;
  }

  locked(sendId: string) {
    return this.delivered(sendId) || this.link?.box.blocked(sendId);
  }

  private owner(box: RoomBox, room: JoinedRoom) {
    const pk = loadOrCreateIdentity(this.access.dir).pk;
    return room.me.host && room.state?.hostSeats?.includes(room.me.id) && isOwnerRoomCode(joinedCode(this.roomId))
      && box.members.some((m) => m.owner && m.id === room.me.id && m.pk === pk) ? box.admin : undefined;
  }

  private async answer(box: RoomBox, room: JoinedRoom) {
    const state = room.state;
    if (!state || !this.deps.onClaim || !this.owner(box, room)) return;
    const bots = syncedRoomBots(room, this.deps.localBotId);
    if (!bots.length) return;
    const entries = entriesOf(room, this.held);
    for (const { item, entry } of entries) {
      if (item.line.botId || item.line.attempted || !box.members.some((m) => m.pk === item.member.pk)) continue;
      const quote = entry.replyToId ? joinedEntry(this.roomId, entry.replyToId) ?? entries.find((v) => v.entry.id === entry.replyToId)?.entry : undefined;
      const hits = item.line.responderIds ?? responders(state, item.line, quote);
      for (const { id, botId } of bots) {
        if (!hits.includes(id) || this.deps.hasBot?.(botId) === false) continue;
        if (!item.claimed.includes(boxClaim(item.id, id)) && (box.online || !await box.claim(item.id, id, true))) continue;
        const begin = box.offer(item.id, id);
        if (begin && this.link && joinedRoom(this.roomId)?.status === "joined") {
          this.deps.onClaim(this.roomId, entry, id, botId, quote ?? undefined, () => this.link?.box === box && begin());
        }
      }
    }
  }

  async reply(id: string, replyToId: string, text: string) {
    const link = this.link;
    if (!link) return false;
    return link.run(async (box) => {
      const room = joinedRoom(this.roomId);
      if (!room || !this.owner(box, room)) return false;
      const sendId = randomBytes(18).toString("base64url");
      const status = await box.post({ sendId, replyToId, botId: id, text });
      return status === 200 || box.pending.some((line) => line.sendId === sendId);
    });
  }

  sync() {
    const link = this.link;
    if (!link) return;
    return link.run(async (box) => {
      if (this.link !== link || await box.refresh() !== 200 || this.link !== link) return;
      const room = joinedRoom(this.roomId);
      if (!room || room.status !== "joined") return;
      this.held = box.lines;
      if (!box.online && this.offline()) {
        const current = new Map(room.state?.people.map((p) => [p.id, p]));
        for (const { id, name, owner } of box.members) if (!owner && !current.has(id)) current.set(id, { id, name, works: false });
        for (const id of box.removed) current.delete(id);
        if (room.state && (current.size !== room.state.people.length || room.state.people.some(({ id }) => !current.has(id)))) {
          boxPeople(this.roomId, [...current.values()]);
        }
        const sender = joinedRoom(this.roomId) ?? room;
        const posts = pendingBoxPosts(this.roomId);
        this.full = undefined;
        for (const post of posts) {
          if (this.link !== link || !this.offline()) break;
          if (post.fileIds?.length || post.questionId) continue;
          const id = boxLineId(this.roomId, room.me.id, post.sendId);
          if (this.held.some((item) => item.id === id) || joinedEntry(this.roomId, id)) continue;
          const body = JSON.stringify(post);
          const pending = box.pending.find((line) => line.sendId === post.sendId);
          const first = keepSentLine(this.roomId, body, personLineKey(post.text, post.replyToId));
          const status = await box.post(pending ?? { ...offlinePost(sender, post, box.lines), ...(!first && { attempted: true as const }) });
          if (status !== 200) {
            if (status === 507) this.full = post.sendId;
            box.abandon(post.sendId);
            if (first && !box.blocked(post.sendId)) unsentLine(this.roomId, body);
            break;
          }
        }
      }
      for (const post of box.pending) if (post.botId) await box.post(post);
      if (this.held.length) {
        if (this.link === link) await this.answer(box, joinedRoom(this.roomId) ?? room);
        this.final(this.held.flatMap(({ id }) => joinedEntry(this.roomId, id) ?? []));
      }
      if (box.received) await box.ack(box.received);
      if (this.link === link) this.changed();
    }).catch(() => {});
  }

  async invite() {
    const host = this.access.host();
    if (!this.link || !host) return;
    return this.link.run(async (box) => {
      const room = joinedRoom(this.roomId);
      if (!room || await box.refresh() !== 200 || box.online) return;
      const admin = this.owner(box, room);
      if (!admin) return;
      const secret = newCredential();
      admin.invites = { ...admin.invites, [room.me.id]: sha256(secret) };
      if (await box.update(box.members, admin) === 200) return { code: `wkr1:${host}:box_${this.roomId}.${secret}` };
    });
  }

  async remove(id: string) {
    return this.link?.run(async (box) => {
      const room = joinedRoom(this.roomId);
      if (!room || await box.refresh() !== 200 || box.online) return false;
      const admin = this.owner(box, room);
      if (!admin?.people?.some((p) => p.id === id) || box.members.some((m) => m.id === id && m.owner)) return false;
      const device = admin.devices?.[id];
      if (device) admin.barred.push(device);
      admin.people = admin.people.filter((p) => p.id !== id);
      admin.removed.push(id);
      admin.joined = admin.joined.filter((p) => p.id !== id);
      admin.invites = {};
      if (await box.update(box.members.filter((m) => m.id !== id), admin) !== 200) return false;
      boxPeople(this.roomId, room.state!.people.filter((p) => p.id !== id));
      this.changed();
      return true;
    });
  }

  async join(secret: string, fields: Record<string, unknown>, proof: unknown) {
    const roomId = this.roomId;
    const host = this.access.host();
    const peer = host && provenBoxSeat(proof, host, roomId, "join", fields.device);
    if (!peer || !this.link) return denied;
    return this.link.run(async (box) => {
      const room = joinedRoom(roomId);
      const pk = joinedBox(roomId)?.pk;
      if (!room?.state || !pk || await box.refresh() !== 200 || box.online) return unready;
      const admin = this.owner(box, room);
      const code = admin?.invites?.[room.me.id];
      if (!admin || !code || !sameText(code, sha256(secret)) || admin.barred.includes(peer.device)) return denied;
      const previous = admin.joined.find((person) => person.device === peer.device);
      const seat = box.members.find((member) => member.pk === peer.pk && member.seat === peer.seat);
      const grant = (id: string) => {
        const data = Buffer.from(JSON.stringify(["wink-guest/1", roomId, id, peer.pk, peer.seat, peer.device]));
        return deviceCodes.member + createHash("sha256").update(sign(null, data, loadOrCreateIdentity(this.access.dir).privateKey)).digest("base64url");
      };
      const { host, bots, teamBots, roomName, instructions, answers, hostSeats } = room.state;
      const joined = (person: { id: string; name: string }, key: string) => {
        const state = { version: 0, me: person, host, bots, teamBots, roomName, instructions, answers, hostSeats, people: admin.people };
        return { status: 200, body: { roomId, person, key, box: { pk, host: room.relayHost, state } } };
      };
      if (previous && seat?.id === previous.id && !seat.owner) {
        const key = grant(previous.id);
        return sameText(previous.hash, sha256(key)) ? joined({ id: seat.id, name: seat.name }, key) : denied;
      }
      const people = admin.people ?? [];
      if (people.length >= MAX_PEOPLE) return { status: 409, body: { error: "room-full" } };
      if (Object.values(admin.devices ?? {}).includes(peer.device) || box.members.some((m) => m.pk === peer.pk || m.seat === peer.seat)) return denied;
      const name = joinerName(fields.name, [host, ...[...people, ...bots, ...(teamBots ?? [])].map((p) => p.name)]);
      const person = { id: newId(), name };
      const member = { ...person, pk: peer.pk, seat: peer.seat, owner: false };
      const key = grant(person.id);
      admin.joined.push({ ...person, device: peer.device, hash: sha256(key) });
      admin.devices = { ...admin.devices, [person.id]: peer.device };
      admin.people = [...people, person];
      if (await box.update([...box.members, member], admin) !== 200) return unready;
      boxPeople(roomId, [...room.state.people, { ...person, works: false }]);
      this.changed();
      return joined(person, key);
    });
  }
}
