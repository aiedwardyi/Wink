import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { googleSubHash } from "../shared/google-id-token.ts";
import { writeFileAtomic } from "./atomic.ts";
import {
  DEVICE_HEARTBEAT_MS, DEVICE_STALE_MS, MAX_DEVICE_FILES,
  deviceHostSchema, deviceIdSchema, deviceSchema, type DeviceRecord,
} from "./device-sync.ts";
import { createDriveClient, type DriveFile } from "./drive-client.ts";
import { decodeDrivePath, drivePathHash } from "./drive-mirror.ts";
import type { GoogleAccount } from "./google-account.ts";

const MAX_BYTES = 16 * 1024;
const DIRECTORY_POLL_MS = 30_000;
const registration = deviceSchema.pick({
  deviceId: true, name: true, relayHost: true, laptop: true, machine: true, lastSeen: true, removed: true,
}).extend({
  // A signed-in PC can be discoverable without accepting remote connections.
  host: deviceHostSchema.or(z.literal("")),
}).refine((pc) => !pc.host ? !pc.relayHost : pc.host === pc.relayHost || /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(pc.host));
const entry = z.object({ id: z.string(), md5: z.string(), record: registration });
type Entry = z.infer<typeof entry>;
const snapshot = deviceSchema.pick({ removed: true }).extend({
  owner: z.string(), entries: z.array(entry).max(MAX_DEVICE_FILES * 2),
});
type Snapshot = z.infer<typeof snapshot>;
type Session = {
  saved: Snapshot;
  checked: number;
  published: number;
  running: Promise<void> | null;
  publish: boolean;
  pending: boolean;
};
type Options = {
  dataDir: string;
  account: Pick<GoogleAccount, "status" | "owner" | "getAccessToken" | "onSession">;
  self: () => Omit<DeviceRecord, "lastSeen">;
  changed: (reset: boolean) => void;
  uploaded?: () => void;
  fetch?: typeof fetch;
  now?: () => number;
};

const privateFile = (file: DriveFile) => !file.trashed && file.ownedByMe === true && file.shared === false;

// Legacy mirror paths and independent registrations both refer to the same installation id.
function installation(file: DriveFile): string | undefined {
  if (!privateFile(file) || file.mimeType === "application/vnd.google-apps.folder") return;
  const id = file.appProperties?.winkPc;
  if (id && file.name === `pc-${id}.json`) return deviceIdSchema.safeParse(id).data;
  const path = decodeDrivePath(file.name);
  if (!path || file.appProperties?.ph !== drivePathHash(path)) return;
  return /^devices\/([A-Za-z0-9][A-Za-z0-9._-]{0,95})\.json$/.exec(path)?.[1];
}

function loadSnapshot(path: string, owner: string): Snapshot {
  try {
    const saved = snapshot.parse(JSON.parse(readFileSync(path, "utf8")));
    if (saved.owner === owner) return saved;
  } catch {}
  return { owner, entries: [] };
}

/** Discovery only. Neither a registration nor a mirror record authenticates a connection. */
export function createDeviceDirectory({ dataDir, account, self, changed, uploaded, fetch, now = Date.now }: Options) {
  const path = join(dataDir, "device-directory.json");
  function owner() {
    const state = account.status().state;
    const sub = account.owner()?.sub;
    return sub && (state === "signed-in" || state === "offline") ? googleSubHash(sub) : null;
  }
  function session(): Session | null {
    const key = owner();
    if (!key) return null;
    return { saved: loadSnapshot(path, key), checked: now(), published: -Infinity, running: null, publish: false, pending: false };
  }
  let active = session();
  const current = (state: Session) => active === state && state.saved.owner === owner();

  function save(state: Session) {
    try {
      writeFileAtomic(path, JSON.stringify(state.saved), { mode: 0o600 });
    } catch { /* This session still has the last list. */ }
    changed(false);
  }

  function records(): DeviceRecord[] {
    if (!active || !current(active)) return [];
    const { entries, removed } = active.saved;
    return [...entries.map(({ record }) => record), { ...self(), lastSeen: now(), removed }];
  }

  async function sync(state: Session) {
    const publish = state.publish;
    state.publish = false;
    const client = createDriveClient({
      fetch,
      getAccessToken: async () => {
        if (!current(state)) throw new Error("Account changed");
        const token = await account.getAccessToken();
        if (!current(state)) throw new Error("Account changed");
        return token;
      },
    });
    const root = await client.findOrCreateRoot();
    if (!current(state)) return;
    if (!privateFile(root)) {
      if (state.saved.entries.length) {
        state.saved.entries = [];
        save(state);
      }
      return;
    }
    const files = (await client.listDeviceFiles(root.id)).flatMap((file) => {
      const id = installation(file);
      return id ? [{ file, id }] : [];
    }).sort((a, b) => Date.parse(b.file.modifiedTime) - Date.parse(a.file.modifiedTime) || a.file.id.localeCompare(b.file.id));
    const previous = new Map(state.saved.entries.map((item) => [item.id, item]));
    const entries: Entry[] = [];
    const seen = new Set<string>();
    for (const { file, id } of files) {
      if (!current(state)) return;
      if (seen.has(file.name) || entries.length >= MAX_DEVICE_FILES * 2 || !file.md5Checksum || !file.size || Number(file.size) > MAX_BYTES) continue;
      seen.add(file.name);
      const cached = previous.get(file.id);
      if (cached?.md5 === file.md5Checksum && cached.record.deviceId === id) {
        entries.push(cached);
        continue;
      }
      try {
        const bytes = await client.downloadFile(file.id, file.size);
        if (bytes.length > MAX_BYTES || createHash("md5").update(bytes).digest("hex") !== file.md5Checksum) {
          if (cached?.record.deviceId === id) entries.push(cached);
          continue;
        }
        const record = registration.parse(JSON.parse(bytes.toString("utf8")));
        if (record.deviceId === id) entries.push({ id: file.id, md5: file.md5Checksum, record });
      } catch {
        if (cached?.record.deviceId === id) entries.push(cached);
      }
    }
    if (!current(state)) return;
    // A rename can share the previous heartbeat time. Apply the newest Drive copy last.
    entries.reverse();
    if (JSON.stringify(state.saved.entries) !== JSON.stringify(entries)) {
      state.saved.entries = entries;
      save(state);
    }
    const here = self();
    const own = files.find(({ file }) => file.appProperties?.winkPc === here.deviceId)?.file;
    // Concurrent first launches may have created different roots. Re-register
    // in the canonical one as soon as a listing shows our record is missing.
    if (!publish && own) return;
    const removal = { ...entries.find(({ id }) => id === own?.id)?.record.removed, ...state.saved.removed };
    const removed = Object.fromEntries(Object.entries(removal).filter(([id, at]) =>
      !entries.some(({ record }) => record.deviceId === id && record.lastSeen > at)).slice(-MAX_DEVICE_FILES));
    const record = registration.safeParse({ ...here, lastSeen: now(), removed });
    if (!record.success) return;
    const bytes = Buffer.from(JSON.stringify(record.data));
    if (own) await client.updateMedia(own.id, bytes);
    else await client.createFile(root.id, `pc-${here.deviceId}.json`, { winkPc: here.deviceId }, bytes);
    if (current(state)) {
      state.published = record.data.lastSeen;
      uploaded?.();
    }
  }

  function refresh(publish = false): Promise<void> {
    const state = active;
    if (!state || !current(state)) return Promise.resolve();
    state.publish ||= publish;
    if (state.running) return state.running;
    state.pending = false;
    state.running = sync(state).catch(() => {
      // Keep the last snapshot. Retry a failed registration on the next poll.
      state.published = -Infinity;
    }).finally(() => {
      state.running = null;
      if (!current(state)) return;
      const at = now();
      if (state.saved.entries.some(({ record }) => state.checked <= record.lastSeen + DEVICE_STALE_MS && at > record.lastSeen + DEVICE_STALE_MS)) {
        changed(false);
      }
      state.checked = at;
      if (state.publish || state.pending) return refresh();
    });
    return state.running;
  }

  account.onSession(() => {
    active = session();
    void refresh(true);
    changed(true);
  });

  return {
    start() {
      void refresh(true);
      // Even a closed picker with chat sync disabled must learn about a new PC.
      const timer = setInterval(() => {
        if (active && !active.running) void refresh(now() - active.published >= DEVICE_HEARTBEAT_MS);
      }, DIRECTORY_POLL_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
    poked() {
      // A peer can publish after this pass has already listed the files.
      if (active?.running) active.pending = true;
      else void refresh();
    },
    refresh,
    read: records,
    remove(id: string, at: number) {
      if (!active || !current(active)) return false;
      active.saved.removed = Object.fromEntries(Object.entries({ ...active.saved.removed, [id]: at }).slice(-MAX_DEVICE_FILES));
      save(active);
      void refresh(true);
      return true;
    },
  };
}
