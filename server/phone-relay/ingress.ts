// Phone TLS ends here, inside Wink's own process (design sections 2, 3, 6).
// A data channel that received `go` carries the phone's raw TLS bytes. We
// peek the ClientHello, then terminate TLS with this PC's certificate (or the
// ACME challenge certificate for acme-tls/1) and hand the decrypted socket to
// an http.Server that never listens: no new port is opened.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Duplex } from "node:stream";
import { TLSSocket, createSecureContext, type SecureContext } from "node:tls";

import type { HarnessHandler } from "../early-listen.ts";
import { ALPN_ACME } from "../../shared/relay-protocol.ts";
import { parseClientHello, type ClientHelloInfo } from "../../shared/tls-client-hello.ts";
import { isRoomUpload, roomUploadMs } from "../rooms/upload-timeouts.ts";
import type { ChallengeTarget } from "./acme.ts";
import { realClock, type Cancel, type Clock } from "./clock.ts";
import { keepsRelayPlace, markRelaySocket } from "./via.ts";

const { HTTPParser } = createRequire(import.meta.url)("node:_http_common") as {
  HTTPParser: { kOnMessageBegin: number };
};

const ALPN_HTTP1 = "http/1.1";
const PEEK_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Matches the relay's idle timeout; SSE heartbeats every 15 s keep streams alive. */
const IDLE_TIMEOUT_MS = 10 * 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 310_000;
/** Above this many open connections of guests and strangers each answer tells their browser to hang up. The relay carries 256 for one PC, the team's among them, and counts one until the browser closes it too, which it does not do when only this side closes. */
export const STRANGERS_KEPT = 64;
/** Connections per relay-reported peer that have not yet sent a complete request head. A whole office shares one address, and a browser opens six connections and leaves some unused for a minute. */
const MAX_PENDING_PER_PEER = 64;
const MAX_PEER_LENGTH = 64;

const relayPeers = new WeakMap<Duplex, string>();

/**
 * The phone's address as reported by the relay's authenticated `go` frame,
 * for rate limits only. Keyed on socket identity, so no header can set it.
 */
export function relayPeerForRequest(req: IncomingMessage): string | null {
  return relayPeers.get(req.socket) ?? null;
}

function cleanPeer(peer: string): string | null {
  return peer.length <= MAX_PEER_LENGTH && isIP(peer) !== 0 ? peer : null;
}

/** Replays `head`, then the rest of `source`, with backpressure both ways. */
export class SpliceStream extends Duplex {
  private readonly source: Duplex;
  private pendingWrite: (() => void) | null = null;

  constructor(source: Duplex, head: Buffer) {
    super();
    this.source = source;
    if (head.length > 0) this.push(head);
    source.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) source.pause();
    });
    source.on("end", () => this.push(null));
    source.on("drain", () => {
      const done = this.pendingWrite;
      this.pendingWrite = null;
      done?.();
    });
    source.on("error", (error) => this.destroy(error));
    source.on("close", () => this.destroy());
  }

  override _read(): void {
    this.source.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.source.write(chunk)) done();
    else this.pendingWrite = done;
  }

  override _final(done: (error?: Error | null) => void): void {
    this.source.end(done);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.pendingWrite = null;
    this.source.destroy();
    done(error);
  }
}

export type IngressRejection =
  | "invalid-hello"
  | "wrong-sni"
  | "unsupported-alpn"
  | "no-certificate"
  | "no-challenge"
  | "timeout"
  | "too-many-pending";

/** One name this PC answers to, with its own certificate and challenge. */
class Site implements ChallengeTarget {
  phone: SecureContext | null = null;
  challenge: SecureContext | null = null;

  setCertificate(keyPem: string, certPem: string): void {
    this.phone = createSecureContext({ key: keyPem, cert: certPem });
  }

  setChallenge(keyPem: string, certPem: string): void {
    this.challenge = createSecureContext({ key: keyPem, cert: certPem });
  }

  clearChallenge(): void {
    this.challenge = null;
  }
}

export interface IngressOptions {
  /** `<label>.<base>`, the SNI this PC serves, beside any alias(). */
  host: string;
  handler: HarnessHandler;
  clock?: Clock;
  /** Test hook: why a connection was refused before TLS. */
  onReject?: (reason: IngressRejection) => void;
}

export class RelayIngress {
  private readonly site = new Site();
  private readonly sites = new Map<string, Site>();
  private readonly clock: Clock;
  private readonly onReject: (reason: IngressRejection) => void;
  private readonly http: Server;
  private readonly owned = new Set<Duplex>();
  private readonly pending = new Map<string, number>();
  private readonly phones = new Set<Duplex>();
  /** Per phone socket: called when the server parsed a request head on it. */
  private readonly onRequest = new WeakMap<Duplex, (req: IncomingMessage, res: ServerResponse) => void>();
  private closed = false;

  constructor(options: IngressOptions) {
    this.sites.set(options.host.toLowerCase(), this.site);
    this.clock = options.clock ?? realClock;
    this.onReject = options.onReject ?? (() => {});
    this.http = createServer((req, res) => {
      if (this.crowded(req.socket)) res.setHeader("connection", "close");
      return options.handler.call(this.http, req, res);
    });
    this.http.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    this.http.timeout = IDLE_TIMEOUT_MS;
    // Node arms headersTimeout and requestTimeout only for a listening server;
    // servePhone enforces them per connection on the injected clock instead.
    this.http.on("request", (req: IncomingMessage, res: ServerResponse) => this.onRequest.get(req.socket)?.(req, res));
  }

  get hasCertificate(): boolean {
    return this.site.phone !== null;
  }

  /** Installs or swaps the phone certificate; new connections use it, open ones keep theirs. */
  setCertificate(keyPem: string, certPem: string): void {
    this.site.setCertificate(keyPem, certPem);
  }

  setChallenge(keyPem: string, certPem: string): void {
    this.site.setChallenge(keyPem, certPem);
  }

  clearChallenge(): void {
    this.site.clearChallenge();
  }

  /** Answers `host` too, with the certificate its target is given. */
  alias(host: string): ChallengeTarget {
    const site = new Site();
    this.sites.set(host.toLowerCase(), site);
    return site;
  }

  /** Number of streams this ingress still owns (test hook). */
  get openStreams(): number {
    return this.owned.size;
  }

  /** Takes over a data channel after `go`. `head` holds bytes already read past the frame. */
  accept(source: Duplex, head: Buffer, peer: string): void {
    if (this.closed) {
      source.destroy();
      return;
    }
    const release = this.holdPending(peer);
    if (!release) {
      this.reject(source, "too-many-pending");
      return;
    }
    this.own(source);
    source.once("close", release);
    let buf = head;
    let done = false;
    const stopTimer = this.clock.schedule(PEEK_TIMEOUT_MS, () => finish("timeout"));
    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      decide();
    };
    const finish = (reason: IngressRejection | null, info?: ClientHelloInfo) => {
      if (done) return;
      done = true;
      stopTimer();
      source.off("data", onData);
      source.pause();
      if (reason || !info) {
        this.reject(source, reason ?? "invalid-hello");
        return;
      }
      this.route(source, buf, info, peer, release);
    };
    const decide = () => {
      const info = parseClientHello(buf);
      if (info === "more") return;
      if (info === "invalid") finish("invalid-hello");
      else finish(null, info);
    };
    source.on("data", onData);
    source.once("close", () => {
      done = true;
      stopTimer();
    });
    source.on("error", () => source.destroy());
    if (buf.length > 0) decide();
    if (!done) source.resume();
  }

  /** Destroys every stream this ingress owns. Idempotent. */
  close(): void {
    this.closed = true;
    for (const site of this.sites.values()) site.clearChallenge();
    for (const stream of this.owned) stream.destroy();
    this.owned.clear();
  }

  /** Counts a connection against its peer until release(); null when the peer is at its cap. */
  private holdPending(peer: string): (() => void) | null {
    const key = cleanPeer(peer) ?? "unknown";
    const count = this.pending.get(key) ?? 0;
    if (count >= MAX_PENDING_PER_PEER) return null;
    this.pending.set(key, count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.pending.get(key) ?? 1) - 1;
      if (left > 0) this.pending.set(key, left);
      else this.pending.delete(key);
    };
  }

  private crowded(socket: Duplex): boolean {
    if (this.phones.size <= STRANGERS_KEPT || keepsRelayPlace(socket)) return false;
    return [...this.phones].filter((each) => !keepsRelayPlace(each)).length > STRANGERS_KEPT;
  }

  private own(stream: Duplex): void {
    this.owned.add(stream);
    stream.once("close", () => this.owned.delete(stream));
  }

  private reject(source: Duplex, reason: IngressRejection): void {
    this.onReject(reason);
    source.destroy();
  }

  private route(source: Duplex, head: Buffer, info: ClientHelloInfo, peer: string, release: () => void): void {
    const host = info.sni;
    const site = host === null ? undefined : this.sites.get(host);
    if (host === null || !site) return this.reject(source, "wrong-sni");
    if (info.alpn.includes(ALPN_ACME)) {
      // RFC 8737 3: the validation server offers acme-tls/1 and nothing else.
      if (info.alpn.length !== 1) return this.reject(source, "unsupported-alpn");
      const context = site.challenge;
      if (!context) return this.reject(source, "no-challenge");
      return this.serveChallenge(source, head, context, host);
    }
    if (info.alpn.length > 0 && !info.alpn.includes(ALPN_HTTP1)) return this.reject(source, "unsupported-alpn");
    const context = site.phone;
    if (!context) return this.reject(source, "no-certificate");
    this.servePhone(source, head, context, host, peer, release);
  }

  private terminate(source: Duplex, head: Buffer, context: SecureContext, host: string, alpn: string): TLSSocket {
    const stream = new SpliceStream(source, head);
    this.own(stream);
    const tlsSocket = new TLSSocket(stream, {
      isServer: true,
      secureContext: context,
      ALPNProtocols: [alpn],
      SNICallback: (name, cb) => (name.toLowerCase() === host ? cb(null, context) : cb(new Error("wrong server name"), undefined)),
    });
    this.own(tlsSocket);
    tlsSocket.on("error", () => tlsSocket.destroy());
    const stopTimer = this.clock.schedule(HANDSHAKE_TIMEOUT_MS, () => tlsSocket.destroy());
    tlsSocket.once("secure", stopTimer);
    tlsSocket.once("close", stopTimer);
    return tlsSocket;
  }

  private serveChallenge(source: Duplex, head: Buffer, context: SecureContext, host: string): void {
    const tlsSocket = this.terminate(source, head, context, host, ALPN_ACME);
    // The validation server only reads our certificate, then closes.
    tlsSocket.resume();
    tlsSocket.once("secure", () => {
      const stop = this.clock.schedule(HANDSHAKE_TIMEOUT_MS, () => tlsSocket.destroy());
      tlsSocket.once("close", stop);
    });
  }

  private servePhone(source: Duplex, head: Buffer, context: SecureContext, host: string, peer: string, release: () => void): void {
    const tlsSocket = this.terminate(source, head, context, host, ALPN_HTTP1);
    const cleaned = cleanPeer(peer);
    if (cleaned) relayPeers.set(tlsSocket, cleaned);
    markRelaySocket(tlsSocket);
    this.phones.add(tlsSocket);
    tlsSocket.once("close", () => this.phones.delete(tlsSocket));
    this.http.emit("connection", tlsSocket);
    this.armRequestDeadlines(tlsSocket, release);
  }

  /** Idle reuse waits separately from the next request's headers and body. */
  private armRequestDeadlines(socket: TLSSocket, release: () => void): void {
    const server = this.http;
    let stopHeaders: Cancel | null = null;
    let stopRequest: Cancel | null = null;
    let stopKeepAlive: Cancel | null = null;
    let generation = 0;
    const clear = () => {
      stopHeaders?.();
      stopRequest?.();
      stopKeepAlive?.();
      stopHeaders = stopRequest = stopKeepAlive = null;
    };
    const deadline = (ms: number) => (ms > 0 ? this.clock.schedule(ms, () => socket.destroy()) : null);
    function requesting(): void {
      clear();
      if (socket.destroyed) return;
      stopHeaders = deadline(server.headersTimeout);
      stopRequest = deadline(server.requestTimeout);
    }
    function waiting(current: number): void {
      if (current !== generation) return;
      clear();
      if (socket.destroyed) return;
      stopKeepAlive = deadline(KEEP_ALIVE_TIMEOUT_MS);
    }
    // Native message starts include partial headers buffered behind another request.
    const parser = (socket as TLSSocket & { parser: Record<number, (() => void) | null> }).parser;
    parser[HTTPParser.kOnMessageBegin] = () => {
      generation++;
      if (generation > 1) requesting();
    };
    this.onRequest.set(socket, (req, res) => {
      const current = generation;
      release();
      stopHeaders?.();
      stopHeaders = null;
      // A handler that never reads its request (an event stream) gets "end" only
      // after its response finishes, so a parsed message counts as received too.
      if (!req.complete && isRoomUpload(req)) {
        stopRequest?.();
        stopRequest = deadline(roomUploadMs(req, server.requestTimeout));
      }
      // Only this request's deadline is cleared, never one armed for the next.
      const mine = stopRequest;
      const received = () => {
        if (stopRequest !== mine) return;
        stopRequest?.();
        stopRequest = null;
      };
      if (req.complete) received();
      else {
        req.once("end", received);
        process.nextTick(() => {
          if (req.complete) received();
        });
      }
      // Handlers run first; one that already ended its response starts the wait now.
      if (res.writableEnded) waiting(current);
      else res.once("finish", () => waiting(current));
    });
    socket.once("close", clear);
    requesting();
  }
}
