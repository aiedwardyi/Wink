// Which requests arrived through the phone relay. Keyed on socket identity
// (docs/phone-relay-design.md section 9): the relay ingress marks every
// socket it hands to the http.Server, so no header can fake it.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

const relaySockets = new WeakSet<Duplex>();

/** Called by the relay ingress for each socket before it reaches http.Server. */
export function markRelaySocket(socket: Duplex): void {
  relaySockets.add(socket);
}

export function isRelayRequest(req: IncomingMessage): boolean {
  return relaySockets.has(req.socket);
}

const keptSockets = new WeakSet<Duplex>();

/** For an answer to a phone, a teammate or another PC of the owner whose key was accepted, and to a guest's open page, which the door counts: its connection stays open however many strangers there are. */
export function keepRelayPlace(res: ServerResponse): void {
  keptSockets.add(res.req.socket);
  if (res.shouldKeepAlive && res.getHeader("connection") === "close") res.setHeader("connection", "keep-alive");
}

export function keepsRelayPlace(socket: Duplex): boolean {
  return keptSockets.has(socket);
}
