import { isDeepStrictEqual } from "node:util";

import { readIdentity, readTicket } from "../phone-relay/store.ts";
import { roomAskDeps, takenNames, type HostedGroup } from "./asks.ts";
import { BoxLink, openRoomBox, provenBoxSeat, type BoxAccess } from "./box-link.ts";
import { committedRoomText, recordRoomJoin, roomEntry, roomPeople, roomsDatabase, type RoomPerson } from "./db.ts";
import { acceptBoxGuest, barRoomPerson, roomDevices } from "./invites.ts";
import { mirrorRoomEntry, writeRoomEntry } from "./mirror.ts";
import { boxClaim, hasRoomBox, type BoxAdmin, type BoxMember, type OpenBoxLine, type RoomBox } from "./room-box.ts";
import { seatKey } from "./seat-key.ts";
import { hostedSend } from "./send.ts";

function acceptLine(group: HostedGroup, item: OpenBoxLine) {
  const { store } = roomAskDeps();
  const { roomId } = group.hosted;
  const { member, id, line } = item;
  const { text, sendId, replyToId, botId } = line;
  const seen = roomEntry(roomId, id);
  const mirrored = seen && store.findLast(group.threadId, (row) => row.roomEntryId === id);
  const person = roomPeople(roomId, true).find((p) => p.id === member.id);
  if (mirrored && (botId || line.attempted || !person)) return;
  if (seen && (botId || !person)) {
    mirrorRoomEntry(store, roomId, group.threadId, seen, sendId);
    return;
  }
  const author = botId ?? (member.owner ? "host" : member.id);
  if (!seen && store.findLast(group.threadId, (row) => row.sendId === sendId && row.author?.id === author &&
    (!member.owner || Boolean(row.roomEntryId && roomEntry(roomId, row.roomEntryId)?.seat === member.id)))) return;
  const quote = replyToId && roomEntry(roomId, replyToId) ? { replyToId } : {};
  if (botId) {
    const bot = member.owner && group.memberIds.includes(botId) && store.bot(botId);
    if (!bot || bot.hidden || !quote.replyToId) return;
    writeRoomEntry(store, group, { id, author: { kind: "bot", id: botId, name: bot.name }, text, ...quote, requestIds: [quote.replyToId], unshared: true }, sendId);
    return;
  }
  if (!person) {
    // A line sent before removal stays in history, but cannot start work now.
    if (!member.owner) writeRoomEntry(store, group, { id, author: { kind: "person", id: member.id, name: member.name }, text, responderIds: [], ...quote }, sendId);
    return;
  }
  if (Boolean(person.host) !== member.owner || !committedRoomText("person", text)) return;
  const claimed = group.memberIds.filter((bot) => item.claimed.includes(boxClaim(id, bot)));
  hostedSend(group, { kind: "person", id: member.id }, text, quote.replyToId, sendId, [], line.responderIds && { responderIds: line.responderIds }, undefined, line.mentionIds, undefined, { id, claimed, recover: seen }, line.mentionAt);
}

async function takeRoomBox(group: HostedGroup, box: RoomBox, remove: (id: string) => boolean) {
  const { roomId } = group.hosted;
  const status = await box.refresh();
  if (status !== 200) return status;
  if (!box.online || !box.admin) return 409;
  const admin = box.admin;
  const lines = box.lines;
  let next = 0;
  for (const id of admin.removed) {
    if (!roomPeople(roomId).some((p) => p.id === id) || remove(id)) barRoomPerson(roomId, id, admin.devices?.[id]);
  }
  if (admin.joined.length || admin.removed.length) {
    const members = box.members;
    for (const { id, name, version } of box.arrivals(admin)) {
      while (next < lines.length && lines[next]!.version < version) acceptLine(group, lines[next++]!);
      const guest = admin.joined.find(person => person.id === id);
      if (guest && members.some(member => !member.owner && member.id === id)) acceptBoxGuest(roomId, guest, takenNames(roomAskDeps(), group));
      else if (admin.removed.includes(id)) recordRoomJoin(roomsDatabase(), roomId, { id, name, joinedAt: Date.now() });
    }
    const saved = await box.update(members, roster(roomId, admin));
    if (saved !== 200) return saved;
  }
  for (const [index, item] of lines.entries()) {
    if (index >= next) acceptLine(group, item);
    box.forget(item.id);
  }
  return box.received ? box.ack(box.received) : 200;
}

function roster(roomId: string, previous?: BoxAdmin): BoxAdmin {
  const devices = roomDevices(roomId);
  return {
    devices: Object.fromEntries(devices.filter((d) => !d.removed).map(({ id, device }) => [id, device])),
    barred: devices.filter((d) => d.removed).map((d) => d.device),
    people: roomPeople(roomId).map(({ id, name }) => ({ id, name })),
    joined: [], removed: [], invites: previous?.invites ?? {},
  };
}

type HostedBox = { link: BoxLink; ready: Promise<boolean>; pk: string; watching?: boolean };

export class HomeBoxes {
  private readonly rooms = new Map<string, HostedBox>();
  private readonly access: BoxAccess;
  private readonly remove: (roomId: string, id: string) => boolean;

  constructor(access: BoxAccess, remove: (roomId: string, id: string) => boolean) {
    this.access = access;
    this.remove = remove;
  }

  close() {
    for (const { link } of this.rooms.values()) link.close();
    this.rooms.clear();
  }

  private open(group: HostedGroup, host: string) {
    const { roomId } = group.hosted;
    const held = this.rooms.get(roomId);
    if (held) return held;
    const identity = readIdentity(this.access.dir);
    if (identity.kind !== "ok") return;
    const pk = identity.value.pk;
    const box = openRoomBox(this.access, roomId, host, pk);
    if (!box) return;
    const link = new BoxLink(box);
    const take = () => link.run(async (box) => {
      if (this.rooms.get(roomId)?.link !== link) return false;
      const status = await takeRoomBox(group, box, (id) => this.remove(roomId, id));
      return status === 200 || status === 404;
    }).catch(() => false);
    const room: HostedBox = { link, pk, ready: take() };
    this.rooms.set(roomId, room);
    void room.ready.then((ready) => {
      if (this.rooms.get(roomId) !== room) return;
      if (!ready) {
        this.rooms.delete(roomId);
        link.close();
      } else if (box.version) this.watch(room, group);
    });
    return room;
  }

  private watch(room: HostedBox, group: HostedGroup) {
    if (room.watching) return;
    room.watching = true;
    const { roomId } = group.hosted;
    room.link.watch(() => {
      if (this.rooms.get(roomId) !== room) return;
      void room.link.run((box) => takeRoomBox(group, box, (id) => this.remove(roomId, id))).catch(() => {});
    }, () => { room.watching = false; });
  }

  ready(group: HostedGroup, host: string) {
    try {
      return this.open(group, host)?.ready ?? true;
    } catch {
      return false;
    }
  }

  async enroll(group: HostedGroup, person: RoomPerson, host: string, device: unknown, header: unknown) {
    const { roomId } = group.hosted;
    const peer = provenBoxSeat(header, host, roomId, person.id, device);
    const home = peer && this.open(group, host);
    if (!peer || !home || !(await home.ready)) return;
    return home.link.run(async (box) => {
      const admin = roster(roomId, box.admin);
      const current = roomPeople(roomId, true).find((p) => p.id === person.id);
      if (!current || admin.devices?.[person.id] !== device || home.pk === peer.pk) return;
      const prior = box.members.find((d) => d.id === person.id || d.pk === peer.pk || d.seat === peer.seat);
      if (prior && (prior.id !== person.id || prior.pk !== peer.pk || prior.seat !== peer.seat)) return;
      const mine: BoxMember = { id: "host", name: roomAskDeps().hostName(), pk: home.pk, seat: seatKey(this.access.dir), owner: true };
      const member: BoxMember = { id: person.id, name: current.name, pk: peer.pk, seat: peer.seat, owner: !!current.host };
      const members = box.version ? box.members : [mine];
      const index = members.findIndex((d) => d.id === member.id);
      const next = index < 0 ? [...members, member] : members.map((d, i) => i === index ? member : d);
      if (!isDeepStrictEqual(next, box.members) || !isDeepStrictEqual(admin, box.admin)) {
        const ticket = readTicket(this.access.dir);
        if (await box.update(next, admin, ticket.kind === "ok" ? ticket.value : undefined) !== 200) return;
      }
      this.watch(home, group);
      return home.pk;
    }).catch(() => undefined);
  }

  async removeMember(roomId: string, id: string, bar: boolean) {
    const home = this.rooms.get(roomId);
    if (!home) {
      const identity = readIdentity(this.access.dir);
      return identity.kind !== "ok" || !hasRoomBox(this.access.dir, identity.value.pk, roomId);
    }
    if (!await home.ready) return false;
    return home.link.run(async (box) => {
      if (!box.version) return true;
      if (bar && !roomPeople(roomId).some((person) => person.id === id)) return false;
      const admin = roster(roomId, box.admin);
      const device = admin.devices?.[id];
      if (device && bar) admin.barred.push(device);
      if (admin.devices) delete admin.devices[id];
      admin.people = admin.people?.filter((p) => p.id !== id);
      if (bar) admin.invites = {};
      return await box.update(box.members.filter((member) => member.id !== id), admin) === 200;
    }).catch(() => false);
  }
}
