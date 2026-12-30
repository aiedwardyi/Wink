// Control (ALPN wink-ctl/1) and data (ALPN wink-data/1) channels after the
// outer TLS handshake (design sections 3 and 4).

import { createHash, timingSafeEqual, type KeyObject } from "node:crypto";
import type { TLSSocket } from "node:tls";
import {
  FrameDecoder,
  encodeFrame,
  newNonce,
  publicKeyFromRaw,
  rawPublicKey,
  signAccountTicket,
  verifyAccountTicket,
  verifyAuth,
  verifyTicket,
  signTicket,
  PROTOCOL_VERSION,
  SNAG_MAX_BYTES,
  teamSnagSchema,
  type AuthMessage,
  type GuestLinkName,
  type NoticeCode,
  type ReadyMessage,
  type RelayMessage,
  type SnagMessage,
} from "../../shared/relay-protocol.ts";
import type { Hub, Session } from "./hub.ts";
import type { RelayLimits } from "./limits.ts";
import type { Logger } from "./log.ts";
import { peerPrefix } from "./net-util.ts";
import type { RevocationList } from "./revocation.ts";
import type { GuestLinkStore, RoomCodeStore } from "./room-codes.ts";
import type { SnagStore } from "./snags.ts";

const POOL = Object.freeze({ min: 3, max: 8 });

export interface ChannelContext {
  hub: Hub;
  limits: RelayLimits;
  log: Logger;
  revoked: RevocationList;
  operatorPublicKey: KeyObject;
  operatorPrivateKey: KeyObject;
  ticketTtlSec: number;
  now: () => number;
  /** Set only when the relay has a team owner. */
  snags?: SnagStore;
  reportOwner?: string;
  roomCodes?: RoomCodeStore;
  /** Set only when the site has the page for guest links. */
  guestLinks?: GuestLinkStore;
}

type AccountSet = { subHash: string; name: string; person: string; refreshed?: string };
type Check =
  | { ok: true; label: string; ticket?: string; account?: AccountSet | null; ignored?: { reason: string; hash: string } }
  | { ok: false; reason: string; notice?: NoticeCode };

/** Checks an `auth` frame against the hello nonce. Pure apart from the clock. */
function checkAuth(ctx: ChannelContext, msg: AuthMessage, nonce: string): Check {
  const now = ctx.now();
  const ticket = verifyTicket(msg.ticket, ctx.operatorPublicKey, { now });
  if (!ticket.ok) {
    // An expired ticket or one the operator key no longer verifies needs a new invite.
    const gone = ticket.reason === "expired" || ticket.reason === "bad-signature";
    return { ok: false, reason: `ticket-${ticket.reason}`, notice: gone ? "revoked" : undefined };
  }
  const claims = ticket.value;
  if (claims.label !== msg.label) return { ok: false, reason: "label-mismatch" };
  const authKey = publicKeyFromRaw(msg.pk);
  const ticketKey = publicKeyFromRaw(claims.pk);
  if (!authKey || !ticketKey || !rawPublicKey(authKey).equals(rawPublicKey(ticketKey))) {
    return { ok: false, reason: "key-mismatch" };
  }
  if (!verifyAuth(msg.pk, nonce, msg.label, msg.sig)) return { ok: false, reason: "bad-signature" };
  if (ctx.revoked.has(claims.label)) return { ok: false, reason: "revoked", notice: "revoked" };

  // Past half life: hand back a fresh ticket for the same key.
  const nowSec = Math.floor(now / 1000);
  let refreshed: string | undefined;
  if (nowSec >= claims.iat + (claims.exp - claims.iat) / 2) {
    refreshed = signTicket(
      { label: claims.label, pk: rawPublicKey(ticketKey).toString("base64url"), iat: nowSec, exp: nowSec + ctx.ticketTtlSec },
      ctx.operatorPrivateKey,
    );
  }

  if (msg.account === null) return { ok: true, label: claims.label, ticket: refreshed, account: null };
  if (msg.account === undefined) return { ok: true, label: claims.label, ticket: refreshed };

  const account = verifyAccountTicket(msg.account, ctx.operatorPublicKey, { now });
  // A bad account ticket must not take down a valid relay login.
  if (!account.ok) {
    return {
      ok: true,
      label: claims.label,
      ticket: refreshed,
      ignored: { reason: account.reason, hash: createHash("sha256").update(msg.account, "utf8").digest("base64url") },
    };
  }
  if (account.value.label !== claims.label) return { ok: false, reason: "account-label-mismatch" };
  let refreshedAccount: string | undefined;
  if (nowSec >= account.value.iat + (account.value.exp - account.value.iat) / 2) {
    refreshedAccount = signAccountTicket(
      { label: account.value.label, subHash: account.value.subHash, iat: nowSec, exp: nowSec + ctx.ticketTtlSec },
      ctx.operatorPrivateKey,
    );
  }
  return {
    ok: true,
    label: claims.label,
    ticket: refreshed,
    account: { subHash: account.value.subHash, name: msg.name ?? "", person: msg.person ?? "", refreshed: refreshedAccount },
  };
}

/** Control frames are tiny; a peer that stops reading is cut instead of buffered for. */
const MAX_CONTROL_BACKLOG = 64 * 1024;

function send(socket: TLSSocket, message: RelayMessage): void {
  if (socket.destroyed || !socket.writable) return;
  if (socket.writableLength > MAX_CONTROL_BACKLOG) {
    socket.destroy();
    return;
  }
  socket.write(encodeFrame(message));
}

/** Runs one control channel: hello, auth, ready, then ping/pong and notices. */
export function handleControl(ctx: ChannelContext, socket: TLSSocket): void {
  const { hub, limits, log } = ctx;
  const peer = peerPrefix(socket.remoteAddress);
  const decoder = new FrameDecoder();
  const nonce = newNonce();
  let session: Session | undefined;
  let lastSeen = ctx.now();
  let pinger: NodeJS.Timeout | undefined;
  let closing = false;
  let closeTimer: NodeJS.Timeout | undefined;

  const close = () => socket.destroy();
  const authTimer = setTimeout(() => {
    log.log("control-rejected", { peer, reason: "auth-timeout" });
    close();
  }, limits.authTimeoutMs);

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);
  socket.on("error", () => {});
  socket.once("close", () => {
    clearTimeout(authTimer);
    clearInterval(pinger);
    clearTimeout(closeTimer);
    if (session) hub.end(session);
  });

  const link = {
    notice: (code: NoticeCode) => send(socket, { type: "notice", code }),
    want: (n: number) => send(socket, { type: "want", n }),
    poked: () => send(socket, { type: "poked" }),
    close: () => {
      if (closing) return;
      closing = true;
      clearTimeout(authTimer);
      clearInterval(pinger);
      if (!socket.destroyed) socket.end();
      closeTimer = setTimeout(() => socket.destroy(), 2_000);
    },
  };

  const onMessage = (msg: RelayMessage): boolean => {
    lastSeen = ctx.now();
    if (!session) {
      if (msg.type !== "auth") return false;
      clearTimeout(authTimer);
      const result = checkAuth(ctx, msg, nonce);
      if (!result.ok) {
        log.log("control-rejected", { peer, reason: result.reason });
        if (result.notice) link.notice(result.notice);
        link.close();
        return true;
      }
      if (result.ignored) {
        // subHash is sha256 of the ticket. The logger has no other hash-shaped field.
        log.log("account-ignored", {
          peer,
          label: result.label,
          reason: `account-${result.ignored.reason}`,
          subHash: result.ignored.hash,
        });
      }
      if (!hub.canRegister(result.label) || hub.draining) {
        log.log("control-rejected", { peer, label: result.label, reason: "capacity" });
        link.notice("draining");
        link.close();
        return true;
      }
      session = hub.register(result.label, link);
      session.pokes = msg.pokes === true;
      if (result.account) hub.setAccount(session, result.account.subHash, result.account.name, result.account.person);
      const ready: ReadyMessage = { type: "ready", session: session.id, poolToken: session.poolToken, pool: { ...POOL } };
      if (result.ticket) ready.ticket = result.ticket;
      if (result.account?.refreshed) ready.account = result.account.refreshed;
      if (ctx.snags && hub.recordsTeam(result.label)) ready.snags = true;
      if (hub.recordsTeam(result.label)) ready.active = true;
      if (ctx.reportOwner) ready.reportOwner = ctx.reportOwner;
      if (ctx.roomCodes) ready.roomCodes = true;
      if (ctx.guestLinks) {
        ready.shortLinks = true;
        if (!msg.shortLinks) ctx.guestLinks.set(result.label, []);
      }
      ready.pokes = true;
      send(socket, ready);
      const waiting = hub.waitingCount(result.label);
      if (waiting > 0) link.want(waiting);
      pinger = setInterval(() => {
        if (ctx.now() - lastSeen > limits.pingIntervalMs * 2.5) {
          log.log("control-dead", { label: session?.label, reason: "missed-pings" });
          close();
          return;
        }
        send(socket, { type: "ping" });
      }, limits.pingIntervalMs);
      return true;
    }
    if (msg.type === "ping") send(socket, { type: "pong" });
    else if (msg.type === "snag") onSnag(session.label, msg);
    else if (msg.type === "active") hub.active(session);
    else if (msg.type === "roomcode") onRoomCode(session.label, msg.id, msg.long === true);
    else if (msg.type === "links") onLinks(session.label, msg.id, msg.links);
    else if (msg.type === "poke") hub.poke(session);
    else if (msg.type !== "pong") return false;
    hub.seen(session);
    return true;
  };

  // A bad snag is dropped, never fatal: phone access rides this channel.
  const onSnag = (label: string, msg: SnagMessage) => {
    const parsed = teamSnagSchema.safeParse(msg.data);
    let reason: string;
    if (!ctx.snags || !hub.recordsTeam(label)) reason = "snags-off";
    else if (Buffer.byteLength(JSON.stringify(msg), "utf8") > SNAG_MAX_BYTES) reason = "too-large";
    else if (!parsed.success) reason = "bad-snag";
    else {
      reason = ctx.snags.add(label, parsed.data);
      send(socket, { type: "snagged", id: parsed.data.id });
    }
    log.log("snag", { label, reason });
  };

  const onRoomCode = (label: string, id: string, long: boolean) => {
    const minted = ctx.roomCodes?.mint(label, long);
    send(socket, minted ? { type: "roomcoded", id, ...minted } : { type: "roomcoded", id });
    log.log("room-code", { label, reason: minted ? "minted" : "refused" });
  };

  const onLinks = (label: string, id: string, links: GuestLinkName[]) => {
    const taken = ctx.guestLinks?.set(label, links) ?? [];
    send(socket, { type: "linked", id, links: taken });
    log.log("guest-links", { label, count: taken.length });
  };

  socket.on("data", (chunk: Buffer) => {
    if (closing) return;
    decoder.push(chunk);
    try {
      for (let msg = decoder.next(); msg; msg = decoder.next()) {
        if (socket.destroyed) return;
        if (!onMessage(msg)) {
          log.log("control-rejected", { peer, label: session?.label, reason: "unexpected-frame" });
          close();
          return;
        }
        if (closing) return;
      }
    } catch {
      log.log("control-rejected", { peer, label: session?.label, reason: "bad-frame" });
      close();
    }
  });

  send(socket, { type: "hello", v: PROTOCOL_VERSION, nonce });
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** Runs one data channel until it is parked or spliced. */
export function handleData(ctx: ChannelContext, socket: TLSSocket): void {
  const { hub, limits, log } = ctx;
  const peer = peerPrefix(socket.remoteAddress);
  const decoder = new FrameDecoder();
  const timer = setTimeout(() => {
    log.log("join-rejected", { peer, reason: "join-timeout" });
    socket.destroy();
  }, limits.joinTimeoutMs);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);
  socket.on("error", () => {});
  socket.once("close", () => clearTimeout(timer));

  const reject = (reason: string) => {
    log.log("join-rejected", { peer, reason });
    socket.destroy();
  };
  const onData = (chunk: Buffer) => {
    decoder.push(chunk);
    let msg: RelayMessage | undefined;
    try {
      msg = decoder.next();
    } catch {
      reject("bad-frame");
      return;
    }
    if (!msg) return;
    clearTimeout(timer);
    socket.off("data", onData);
    // Nothing may follow `join` before `go`.
    if (msg.type !== "join" || decoder.buffered > 0) {
      reject("bad-frame");
      return;
    }
    const token = digest(msg.poolToken);
    const label = hub.labelOf(msg.session);
    const result = hub.join(msg.session, (session) => timingSafeEqual(token, digest(session.poolToken)), socket);
    if (result === "parked" || result === "spliced") log.log("join", { label, peer, reason: result });
    else reject(result);
  };
  socket.on("data", onData);
}
