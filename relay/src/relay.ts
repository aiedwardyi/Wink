// The relay process: one plain TCP listener that peeks each ClientHello and
// either terminates TLS for relay.<base> or splices raw bytes to a PC
// (design section 5).

import { createPublicKey, type KeyObject } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { createSecureContext, createServer as createTlsServer, type SecureContext, type TLSSocket } from "node:tls";
import { googleDiscoveryKeySource, type GoogleKeySource } from "../../shared/google-id-token.ts";
import { ALPN_ACME, ALPN_CONTROL, ALPN_DATA, labelFromHost } from "../../shared/relay-protocol.ts";
import { parseClientHello } from "../../shared/tls-client-hello.ts";
import { Accounts } from "./accounts.ts";
import { CertManager, type AcmeClientLike } from "./acme.ts";
import { BASE_RE } from "./config.ts";
import { handleControl, handleData, type ChannelContext } from "./channels.ts";
import { EabIssuer, type GtsOptions } from "./eab.ts";
import { Enroller, TICKET_TTL_SEC } from "./enroll.ts";
import { GoogleEnroller, GoogleEnrollJournal } from "./google-enroll.ts";
import { createApiServer } from "./http.ts";
import { Hub } from "./hub.ts";
import { InviteStore } from "./invites.ts";
import { DEFAULT_LIMITS, RateLimiter, type RelayLimits } from "./limits.ts";
import { silentLogger, type Logger } from "./log.ts";
import {
  ALERT_INTERNAL_ERROR,
  ALERT_NO_APPLICATION_PROTOCOL,
  ALERT_UNRECOGNIZED_NAME,
  peerAddress,
  peerPrefix,
  rateKey,
  sendAlert,
} from "./net-util.ts";
import { readLinkOff, RevocationList } from "./revocation.ts";
import { RoomBoxStore } from "./room-box.ts";
import { GuestLinkStore, RoomCodeStore } from "./room-codes.ts";
import { SnagStore } from "./snags.ts";
import { StatsStore, type StatsConfig } from "./stats.ts";
import { ReportStore } from "./reports.ts";
import { reportOwnerHash } from "../../shared/team-report.ts";
import { TeamLog } from "./team.ts";

/** ALPN ids served on relay.<base>, besides acme-tls/1. */
const RELAY_ALPNS: readonly string[] = [ALPN_CONTROL, ALPN_DATA, "http/1.1"];
/** Explicit phone ALPN offers must include one of these. */
const PHONE_ALPNS: readonly string[] = ["http/1.1", ALPN_ACME];

export interface RelayOptions {
  /** Base domain, e.g. from config. Never hardcoded. */
  base: string;
  /** Earlier bases still routed, each with its own relay.<base> certificate. */
  oldBases?: string[];
  operatorPrivateKey: KeyObject;
  /** /var/lib/wink-relay in production. */
  dataDir: string;
  revokedLabelsFile?: string;
  /** Fixed certificate for every relay.<base>; when absent, `acme` must be set. */
  certificate?: { key: string | Buffer; cert: string | Buffer };
  acme?: {
    directoryUrl: string;
    email?: string;
    termsOfServiceAgreed: boolean;
    createClient?: (opts: { directoryUrl: string; accountKey: Buffer }) => AcmeClientLike;
  };
  /** Without this, /v1/account and /v1/pcs answer 404. `keys` is injected by tests. */
  google?: {
    desktopClientId: string;
    webClientId: string;
    signinOrigin: string;
    keys?: GoogleKeySource;
  };
  /** The site with the page for short guest links. Without it no PC is offered them and /v1/links answers 404. */
  guestSite?: string;
  /** With `google`, turns on session recording and GET /v1/team for this Google account. */
  teamOwnerEmail?: string;
  /** Without this, /v1/stats answers 404. */
  stats?: StatsConfig;
  /** Without this, /v1/acme/eab answers 404. */
  gts?: GtsOptions;
  limits?: Partial<RelayLimits>;
  log?: Logger;
  now?: () => number;
  ticketTtlSec?: number;
  revocationPollMs?: number;
  linksOffPollMs?: number;
}

export interface Relay {
  readonly relayHost: string;
  readonly hub: Hub;
  readonly certManager: CertManager | null;
  /** Count of sockets still reading their ClientHello. */
  readonly pendingHandshakes: number;
  listen(port: number, host?: string): Promise<AddressInfo>;
  /** Re-reads the revoked-labels file, cuts newly revoked labels, and re-reads the links switched off by hand. */
  reloadRevocations(): Promise<void>;
  /** Drains: PCs get `draining`, splices get the grace period, then everything closes. */
  close(): Promise<void>;
}

export async function createRelay(opts: RelayOptions): Promise<Relay> {
  const base = opts.base.toLowerCase();
  const bases = [...new Set([base, ...(opts.oldBases ?? []).map((old) => old.toLowerCase())])];
  const relayHost = hostForRelay(base);
  const relayHosts = bases.map(hostForRelay);
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const log = opts.log ?? silentLogger;
  const now = opts.now ?? Date.now;
  const operatorPublicKey = createPublicKey(opts.operatorPrivateKey);
  if (operatorPublicKey.asymmetricKeyType !== "ed25519") throw new Error("operator key must be Ed25519");

  const teamOwnerEmail = opts.google ? opts.teamOwnerEmail?.toLowerCase() : undefined;
  const team = teamOwnerEmail ? await TeamLog.open(opts.dataDir, now, log) : undefined;
  const snags = team ? await SnagStore.open(opts.dataDir, limits.snagsPerLabelPerDay, now, log) : undefined;
  const reports = teamOwnerEmail ? new ReportStore(opts.dataDir, teamOwnerEmail) : undefined;
  const roomCodes = await RoomCodeStore.open(opts.dataDir, now, log);
  const stats = opts.stats ? await StatsStore.open(opts.dataDir, opts.stats, now, log) : undefined;
  const googleEnrolls = opts.google ? await GoogleEnrollJournal.open(opts.dataDir) : undefined;
  const hub = new Hub({ limits, log, now, team, joinedWithGoogle: (label) => googleEnrolls?.has(label) ?? false });
  const revoked = new RevocationList(opts.revokedLabelsFile, log);
  await revoked.load();
  const guestLinks = opts.guestSite ? await GuestLinkStore.open(opts.dataDir, log) : undefined;
  const linksOffFile = join(opts.dataDir, "links-off");
  if (guestLinks) await writeFile(linksOffFile, "", { flag: "a" });
  const linksOff = new RevocationList(guestLinks ? linksOffFile : undefined, log, readLinkOff);
  await linksOff.load();
  const store = await InviteStore.open(opts.dataDir, now);
  const ticketTtlSec = opts.ticketTtlSec ?? TICKET_TTL_SEC;
  const enroller = new Enroller({
    operatorPrivateKey: opts.operatorPrivateKey,
    operatorPublicKey,
    store,
    isRevoked: (label) => revoked.has(label),
    onTestEnroll: (label) => team?.markTest(label),
    now,
    ticketTtlSec,
  });
  const ctx: ChannelContext = {
    hub,
    limits,
    log,
    revoked,
    operatorPublicKey,
    operatorPrivateKey: opts.operatorPrivateKey,
    ticketTtlSec,
    now,
    snags,
    reportOwner: reports && teamOwnerEmail ? reportOwnerHash(teamOwnerEmail) : undefined,
    roomCodes,
    guestLinks,
  };

  const serving = new Map<string, SecureContext>();
  const challenges = new Map<string, SecureContext>();
  const connLimit = new RateLimiter(limits.connPerIpPerSec, limits.connPerIpBurst, now);
  const authLimit = RateLimiter.perMinute(limits.controlAuthPerIpPerMin, now);

  const accounts = opts.google
    ? new Accounts({
        desktopClientId: opts.google.desktopClientId,
        webClientId: opts.google.webClientId,
        keys: opts.google.keys ?? googleDiscoveryKeySource(),
        operatorPrivateKey: opts.operatorPrivateKey,
        operatorPublicKey,
        isRevoked: (label) => revoked.has(label),
        now,
        ticketTtlSec,
      })
    : undefined;
  const eab = opts.gts ? new EabIssuer(opts.gts, { operatorPublicKey, isRevoked: (label) => revoked.has(label), log, now }) : undefined;
  const googleEnroller = accounts && googleEnrolls
    ? new GoogleEnroller({
        accounts,
        journal: googleEnrolls,
        operatorPrivateKey: opts.operatorPrivateKey,
        isRevoked: (label) => revoked.has(label),
        limits,
        now,
        ticketTtlSec,
      })
    : undefined;
  const roomBoxes = new RoomBoxStore(opts.dataDir, now, (label) => hub.status(label).online);
  const api = createApiServer({
    bases,
    relayHosts,
    hub,
    enroller,
    accounts,
    googleEnroller,
    signinOrigin: opts.google?.signinOrigin,
    team,
    teamOwnerEmail,
    snags,
    reports,
    roomCodes,
    guestLinks,
    guestSite: opts.guestSite,
    linkOff: (name, tag) => linksOff.has(`${name} ${tag}`),
    isRevoked: (label) => revoked.has(label),
    roomBoxes: { store: roomBoxes, operatorPublicKey, revoked },
    stats,
    eab,
    limits,
    log,
    now,
  });

  const relayTls = createTlsServer({
    SNICallback: (name, cb) => {
      const context = serving.get(name);
      return context ? cb(null, context) : cb(new Error("no certificate"));
    },
    ALPNCallback: ({ protocols }) => protocols.find((p) => RELAY_ALPNS.includes(p)),
    handshakeTimeout: limits.tlsHandshakeTimeoutMs,
    minVersion: "TLSv1.2",
  });
  relayTls.on("secureConnection", (socket: TLSSocket) => {
    socket.on("error", () => {});
    switch (socket.alpnProtocol || "http/1.1") {
      case ALPN_CONTROL:
        if (!authLimit.take(rateKey(socket.remoteAddress))) {
          log.log("control-rejected", { peer: peerPrefix(socket.remoteAddress), reason: "rate-limited" });
          socket.destroy();
          return;
        }
        handleControl(ctx, socket);
        return;
      case ALPN_DATA:
        handleData(ctx, socket);
        return;
      case "http/1.1":
        api.emit("connection", socket);
        return;
      default:
        socket.destroy();
    }
  });
  relayTls.on("tlsClientError", (error: NodeJS.ErrnoException, socket: TLSSocket) => {
    log.log("tls-error", { peer: peerPrefix(socket.remoteAddress), reason: tlsReason(error) });
    socket.destroy();
  });

  const acmeTls = createTlsServer({
    SNICallback: (name, cb) => {
      const context = challenges.get(name);
      return context ? cb(null, context) : cb(new Error("no challenge"));
    },
    ALPNProtocols: [ALPN_ACME],
    handshakeTimeout: limits.tlsHandshakeTimeoutMs,
  });
  acmeTls.on("secureConnection", (socket: TLSSocket) => {
    log.log("acme-challenge-served", {});
    socket.on("error", () => {});
    socket.end();
  });
  acmeTls.on("tlsClientError", (_error: Error, socket: TLSSocket) => socket.destroy());

  const certManagers: CertManager[] = [];
  if (opts.certificate) {
    const context = createSecureContext({ key: opts.certificate.key, cert: opts.certificate.cert });
    for (const host of relayHosts) serving.set(host, context);
  } else if (opts.acme) {
    const acme = opts.acme;
    for (const host of relayHosts) {
      certManagers.push(
        new CertManager({
          host,
          dir: join(opts.dataDir, "acme", host),
          legacyDir: join(opts.dataDir, "acme"),
          directoryUrl: acme.directoryUrl,
          email: acme.email,
          termsOfServiceAgreed: acme.termsOfServiceAgreed,
          createClient: acme.createClient,
          log,
          now,
          onCertificate: (context) => serving.set(host, context),
          onChallenge: (context) => (context ? challenges.set(host, context) : challenges.delete(host)),
        }),
      );
    }
  } else {
    throw new Error("either certificate or acme is required");
  }
  const certManager = certManagers[0] ?? null;

  const sockets = new Set<Socket>();
  const pending = new Set<Socket>();
  let closing = false;

  const route = (socket: Socket, buffered: Buffer, sni: string | null, alpn: string[]) => {
    const peer = peerPrefix(socket.remoteAddress);
    if (sni === null) {
      log.log("phone-rejected", { peer, reason: "no-sni" });
      socket.destroy();
      return;
    }
    if (relayHosts.includes(sni)) {
      if (alpn.includes(ALPN_ACME)) {
        if (!challenges.has(sni)) {
          socket.destroy();
          return;
        }
        handOff(socket, buffered, acmeTls);
        return;
      }
      // A client without ALPN gets the HTTP API, like any plain HTTPS client.
      const proto = alpn.length === 0 ? "http/1.1" : alpn.find((p) => RELAY_ALPNS.includes(p));
      if (!proto) {
        log.log("relay-rejected", { peer, reason: "alpn" });
        sendAlert(socket, ALERT_NO_APPLICATION_PROTOCOL);
        return;
      }
      if (!serving.has(sni)) {
        log.log("relay-rejected", { peer, reason: "no-certificate" });
        sendAlert(socket, ALERT_INTERNAL_ERROR);
        return;
      }
      handOff(socket, buffered, relayTls);
      return;
    }
    const label = bases.map((each) => labelFromHost(sni, each)).find((found) => found !== null) ?? null;
    if (!label) {
      log.log("phone-rejected", { peer, reason: "unknown-sni" });
      sendAlert(socket, ALERT_UNRECOGNIZED_NAME);
      return;
    }
    if (alpn.length > 0 && !alpn.some((p) => PHONE_ALPNS.includes(p))) {
      log.log("phone-rejected", { label, peer, reason: "alpn" });
      sendAlert(socket, ALERT_NO_APPLICATION_PROTOCOL);
      return;
    }
    hub.dispatchPhone(label, socket, buffered, peerAddress(socket.remoteAddress));
  };

  const server = createNetServer({ noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (closing) {
      socket.destroy();
      return;
    }
    const peer = peerPrefix(socket.remoteAddress);
    if (!connLimit.take(rateKey(socket.remoteAddress))) {
      log.log("conn-rejected", { peer, reason: "rate-limited" });
      socket.destroy();
      return;
    }
    if (sockets.size > limits.maxConnections) {
      log.log("conn-rejected", { peer, reason: "connection-limit" });
      socket.destroy();
      return;
    }
    if (pending.size >= limits.maxPendingHandshakes) {
      log.log("conn-rejected", { peer, reason: "pending-limit" });
      socket.destroy();
      return;
    }
    pending.add(socket);
    let buffered: Buffer = Buffer.alloc(0);
    const done = () => {
      pending.delete(socket);
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", done);
    };
    const timer = setTimeout(() => {
      done();
      log.log("handshake-rejected", { peer, reason: "timeout", bytesIn: buffered.length });
      socket.destroy();
    }, limits.handshakeTimeoutMs);
    const onData = (chunk: Buffer) => {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const info = parseClientHello(buffered);
      if (info === "more") return;
      done();
      socket.pause();
      if (info === "invalid") {
        log.log("handshake-rejected", { peer, reason: "invalid", bytesIn: buffered.length });
        socket.destroy();
        return;
      }
      route(socket, buffered, info.sni, info.alpn);
    };
    socket.on("data", onData);
    socket.once("close", done);
  });

  let revocationTimer: NodeJS.Timeout | undefined;
  let linksOffTimer: NodeJS.Timeout | undefined;
  // SIGHUP forces a re-read; the poll only re-reads on a new mtime.
  const reloadRevocations = async (force = true) => {
    try {
      roomBoxes.prune();
    } catch {
      log.log("room-box-prune-failed", {});
    }
    for (const label of await revoked.reload(force)) {
      log.log("label-revoked", { label });
      hub.revoke(label);
      roomBoxes.revoke(label);
    }
    if (force) await linksOff.reload(true);
  };

  return {
    relayHost,
    hub,
    certManager,
    get pendingHandshakes() {
      return pending.size;
    },
    async listen(port, host) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      revocationTimer = setInterval(() => void reloadRevocations(false), opts.revocationPollMs ?? 60_000);
      revocationTimer.unref();
      linksOffTimer = setInterval(() => void linksOff.reload(), opts.linksOffPollMs ?? 30_000);
      linksOffTimer.unref();
      await Promise.all(certManagers.map((manager) => manager.start()));
      log.log("relay-listening", {});
      // SAFETY: the server listens on TCP, so address() is an AddressInfo, not a pipe name or null.
      return server.address() as AddressInfo;
    },
    reloadRevocations,
    async close() {
      if (closing) return;
      closing = true;
      log.log("relay-draining", { count: hub.sessionCount });
      clearInterval(revocationTimer);
      clearInterval(linksOffTimer);
      for (const manager of certManagers) manager.stop();
      const listening = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of pending) socket.destroy();
      hub.drain();
      api.close();
      api.closeIdleConnections();
      await hub.whenSplicesDone(limits.drainGraceMs);
      hub.destroySplices();
      await team?.close();
      await snags?.close();
      await roomCodes.close();
      await guestLinks?.close();
      roomBoxes.close();
      await reports?.close();
      await stats?.close();
      api.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      await listening;
      log.log("relay-closed", {});
    },
  };
}

function hostForRelay(base: string): string {
  if (!BASE_RE.test(base)) {
    throw new Error("invalid base domain");
  }
  return `relay.${base}`;
}

function handOff(socket: Socket, buffered: Buffer, server: ReturnType<typeof createTlsServer>): void {
  socket.unshift(buffered);
  server.emit("connection", socket);
}

function tlsReason(error: NodeJS.ErrnoException): string {
  const code = String(error.code ?? "").toLowerCase();
  return /^[a-z0-9_]{1,32}$/.test(code) ? code : "handshake";
}
