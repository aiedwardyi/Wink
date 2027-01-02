import { z } from "zod";
import { hostFor, labelFromHost, LABEL_RE, PC_NAME_MAX, relayPcName } from "../shared/relay-protocol.ts";
import type { DeviceListItem } from "./device-sync.ts";
import { idTokenClaims } from "./phone-relay/account.ts";
import { teamIdToken, teamRelayBase, type TeamTokenSource } from "./team-stats.ts";

const pc = z.object({ label: z.string().regex(LABEL_RE), name: z.string().max(PC_NAME_MAX).trim() });
type Entry = z.infer<typeof pc>;
type Account = TeamTokenSource & { owner(): { sub: string } | null; onSession(reset: () => void): void };
type Local = { host: string | null; deviceId: string; name?: string };

export function createDeviceDirectory(baked: string | null, account: Account, changed: (reset: boolean) => void,
  request: typeof fetch = fetch, clock = () => performance.now()) {
  // Only the baked relay may receive the desktop sign-in.
  const base = teamRelayBase(baked);
  let connectedHost: string | null = null;
  let pending: AbortController | undefined;
  let next = 0;
  let live: Entry[] = [];
  let seenAt = 0;
  let checkedAt: number | undefined;
  account.onSession(() => {
    pending?.abort();
    pending = undefined;
    next = 0;
    live = [];
    checkedAt = undefined;
    changed(true);
  });

  function connected(host: string | null) {
    if (host === connectedHost) return;
    connectedHost = host;
    if (host && base && account.owner()) changed(false);
  }

  async function refresh(sub: string) {
    const controller = new AbortController();
    let confirmed: number | undefined;
    pending = controller;
    try {
      const token = await teamIdToken(account);
      if (!token || controller.signal.aborted || idTokenClaims(token)?.sub !== sub) return;
      const started = clock();
      const response = await request(`https://relay.${base}/v1/pcs`, {
        headers: { authorization: `Bearer ${token}` }, redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
      });
      if (!response.ok) return;
      const body = await response.json();
      if (!Array.isArray(body) || controller.signal.aborted) return;
      const rows: Entry[] = [];
      for (const item of body) {
        const entry = pc.safeParse(item);
        if (entry.success) rows.push(entry.data);
      }
      if (body.length && !rows.length) return;
      seenAt = Date.now();
      confirmed = started;
      if (JSON.stringify(live) !== JSON.stringify(rows)) {
        live = rows;
        changed(false);
      }
    } catch {
      // Only a successful list can tell us that a PC disconnected.
    } finally {
      if (pending === controller) {
        // A failed refresh keeps the names, but cannot vouch for an old connection.
        checkedAt = confirmed;
        pending = undefined;
        next = clock() + 10_000;
      }
    }
  }

  function read(picked: DeviceListItem[], listed: DeviceListItem[], here: Local) {
    const sub = account.owner()?.sub;
    if (!base || !sub) return picked;
    if (!pending && clock() >= next) void refresh(sub);
    const hosts = new Set(listed.flatMap(row => [row.host, row.relayHost]));
    const added = [];
    for (const { label, name } of live) {
      const host = hostFor(label, base);
      const current = host === here.host;
      if (hosts.has(host) || (current && picked.some(row => row.current))) continue;
      hosts.add(host);
      added.push({ deviceId: current ? here.deviceId : "link:" + label, name: relayPcName(label, current ? here.name || name : name), host,
        current, offline: false, checking: false, lastSeen: seenAt, directory: true });
    }
    return added.length ? [...picked, ...added].sort((a, b) => a.name.localeCompare(b.name)) : picked;
  }
  function onlineAt(host: string) {
    if (!base || checkedAt === undefined) return;
    const label = labelFromHost(host, base);
    if (live.some(row => row.label === label)) return checkedAt;
  }
  return Object.assign(read, { connected, onlineAt });
}
