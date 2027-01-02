// Which of the owner's other PCs live sync talks to, in both directions. A record in the sync folder names a
// PC's address, key and chat sync writer, but anything that can write the folder can write a record, so a key
// or writer that two records claim is trusted for neither, and Drive sync carries those PCs' changes alone.
import { DEVICE_STALE_MS, type DeviceListItem } from "../device-sync.ts";

export interface LivePeer {
  device: DeviceListItem;
  key: string;
  writerId: string;
}

function livePeerKey(device: DeviceListItem): string | null {
  return device.syncKey ?? device.loadKey ?? null;
}

/** Other PCs seen within the presence window that publish a key and a writer no other record, and not this PC, claims. */
export function livePeers(devices: readonly DeviceListItem[], own: { writerId: string | null; key: string | null }, now: number): Map<string, LivePeer> {
  const writers = new Map<string, number>();
  const keys = new Map<string, number>();
  const claim = (claims: Map<string, number>, value: string | null | undefined) => {
    if (value) claims.set(value, (claims.get(value) ?? 0) + 1);
  };
  claim(writers, own.writerId);
  claim(keys, own.key);
  for (const device of devices) {
    if (device.current) continue;
    claim(writers, device.syncWriter);
    claim(keys, livePeerKey(device));
  }
  const peers = new Map<string, LivePeer>();
  for (const device of devices) {
    const key = livePeerKey(device);
    const writerId = device.syncWriter;
    // A record Drive has not confirmed yet counts only while it is recent; an old one may be a retired PC.
    if (device.current || device.offline || now - device.lastSeen > DEVICE_STALE_MS || !key || !writerId) continue;
    if (writers.get(writerId) !== 1 || keys.get(key) !== 1) continue;
    peers.set(device.deviceId, { device, key, writerId });
  }
  return peers;
}
