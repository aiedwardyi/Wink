import { sign, verify } from "node:crypto";

import { labelForPublicKey, publicKeyFromRaw, rawPublicKey } from "../../shared/relay-protocol.ts";
import { loadOrCreateIdentity, type Identity } from "../phone-relay/store.ts";
import { boxTransport, RoomBox, type BoxTransport } from "./room-box.ts";
import { isSeatKey, seatKey } from "./seat-key.ts";

export const ROOM_BOX_ENABLED = false;

export interface BoxAccess {
  dir: string;
  host(): string | null;
  transport?(host: string): BoxTransport;
}

export function openRoomBox(access: BoxAccess, roomId: string, host: string, homePk: string) {
  const key = publicKeyFromRaw(homePk);
  if (!key || labelForPublicKey(rawPublicKey(key)) !== host.split(".")[0]) return;
  const relay = `relay.${host.slice(host.indexOf(".") + 1)}`;
  return new RoomBox(access.dir, loadOrCreateIdentity(access.dir), roomId, homePk, access.transport?.(relay) ?? boxTransport(relay));
}

const proof = (host: string, roomId: string, id: string, device: string, seat: string) =>
  Buffer.from(JSON.stringify(["wink-box-seat/1", host, roomId, id, device, seat]));

export function boxProof(dir: string, host: string, roomId: string, id: string, device: string, identity: Identity = loadOrCreateIdentity(dir)) {
  const seat = seatKey(dir);
  const sig = sign(null, proof(host, roomId, id, device, seat), identity.privateKey);
  return `${identity.pk}.${seat}.${sig.toString("base64url")}`;
}

export function provenBoxSeat(header: unknown, host: string, roomId: string, id: string, device: unknown) {
  if (typeof header !== "string" || typeof device !== "string" || !/^[\w-]{16,64}$/.test(device)) return;
  const [pk, seat, sig, ...extra] = header.split(".");
  const key = pk && publicKeyFromRaw(pk);
  if (!key || !isSeatKey(seat) || !sig || extra.length || !/^[\w-]{86}$/.test(sig)) return;
  if (verify(null, proof(host, roomId, id, device, seat), key, Buffer.from(sig, "base64url"))) return { pk, seat, device };
}

export class BoxLink {
  readonly box: RoomBox;
  private tail = Promise.resolve();
  private readonly controller = new AbortController();

  constructor(box: RoomBox) {
    this.box = box;
  }

  run<T>(work: (box: RoomBox) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => work(this.box));
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  watch(changed: () => void, closed?: () => void) {
    this.box.watch(changed, this.controller.signal, closed);
  }

  close() {
    this.controller.abort();
    void this.tail.then(() => this.box.close());
  }
}
