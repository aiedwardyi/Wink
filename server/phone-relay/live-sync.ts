import { join } from "node:path";

import { parseSetupCode } from "../../shared/relay-protocol.ts";
import { refuseLiveSync } from "../live-sync/auth.ts";
import { isLiveSyncPath } from "../live-sync/wire.ts";
import type { PhoneAccessOptions, loadRelayClient } from "../phone-access.ts";
import { relayVerdict } from "../phone-auth.ts";
import { ACCOUNT_RETRY_MS, realClock, type Cancel } from "./clock.ts";
import type { PhoneRelay } from "./index.ts";
import { relayMode } from "./mode.ts";
import { readAccount, readIdentity, readTicket, ticketProblem } from "./store.ts";

function hasTicket(dir: string, now: number, ticketDir = dir): boolean {
  const ticket = readTicket(ticketDir);
  if (ticket.kind !== "ok") return false;
  const identity = readIdentity(dir);
  return identity.kind === "ok" && !ticketProblem(ticket.value, identity.value, now);
}

export function createSyncRelay(options: PhoneAccessOptions, load: typeof loadRelayClient) {
  const clock = options.clock ?? realClock;
  const code = options.setupCode && parseSetupCode(options.setupCode);
  const setup = code && code.ok ? code.value : null;
  let running = false;
  let listed = false;
  let owner: string | null = null;
  let signedOut = false;
  let current: string | null = null;
  let generation = 0;
  let relay: PhoneRelay | null = null;
  let host: string | null = null;
  let retry: Cancel | null = null;

  function publish(next: string | null) {
    if (host === next) return;
    host = next;
    options.onSyncHost?.(host);
  }

  function stop() {
    generation++;
    retry?.();
    retry = null;
    const old = relay;
    relay = null;
    publish(null);
    return old?.stop();
  }

  async function connect(run: number, base: string, sub: string | null, saved: boolean) {
    try {
      const client = await load();
      if (run !== generation) return;
      const config = { ...options.config(), base, enabled: true };
      const dataDir = options.dataDir;
      // One PC label counts once against the enrollment limit, but a sync ticket never configures phone access.
      const ticketDir = saved ? dataDir : join(dataDir, "live-sync", base);
      if (!hasTicket(dataDir, clock.now(), ticketDir)) {
        if (setup) {
          await client.enroll({ dataDir, ticketDir, config, invite: setup.invite });
        } else {
          const google = options.google;
          if (!google || !sub || google.sub() !== sub || base !== options.teamBase) return;
          const joined = await client.googleEnroll({
            dataDir, ticketDir, base, sub: () => google.sub(), idToken: () => google.idToken(), freshIdToken: () => google.freshIdToken(),
          });
          if (!joined.ok) return backoff(run, base, sub, saved);
        }
      }
      if (run !== generation) return;
      // Never pass the app handler, phone directory account or sign-in alias to this tunnel.
      const link = client.start({
        dataDir, ticketDir, config,
        handler(req, res) {
          if (!isLiveSyncPath(req.url)) {
            res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
            return res.end(JSON.stringify({ error: "phone access is off" }));
          }
          if (run !== generation || !host || req.headers.origin !== undefined || relayVerdict(req, host).kind !== "live-sync" || !options.liveSync) {
            return refuseLiveSync(res);
          }
          return options.liveSync(req, res);
        },
        onStatus(status) {
          if (run !== generation) return;
          if (status.state === "connected") publish(status.host);
          if (status.state === "rejected") publish(null);
        },
      });
      relay = link;
      const status = link.status();
      if (status.state === "connected") publish(status.host);
    } catch {
      backoff(run, base, sub, saved);
    }
  }

  function backoff(run: number, base: string, sub: string | null, saved: boolean) {
    if (run !== generation) return;
    retry = clock.schedule(ACCOUNT_RETRY_MS, () => {
      retry = null;
      void connect(run, base, sub, saved);
    });
  }

  function update() {
    const eligible = running && listed && !signedOut && options.liveSync && options.env.ORBIT_RELAY !== "0";
    const key = eligible ? owner ?? "setup" : null;
    if (key === current) return;
    current = key;
    const stopped = stop();
    if (!key) return stopped;
    const mode = relayMode({ ...options.config(), enabled: true }, options.env);
    const saved = mode.kind === "on" && hasTicket(options.dataDir, clock.now()) && (owner !== null || readAccount(options.dataDir).kind === "missing");
    const base = saved ? mode.base : setup?.base ?? (owner && options.teamBase);
    if (base) void connect(generation, base, owner, saved);
    return stopped;
  }

  return {
    host: () => host,
    running(active: boolean) {
      running = active;
      return update();
    },
    recheck(present: boolean, sub: string | null) {
      if (owner && !sub) signedOut = true;
      if (sub) signedOut = false;
      listed = present;
      owner = sub;
      void update();
    },
  };
}
