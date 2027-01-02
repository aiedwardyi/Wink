// The rooms that alert on this device, by chat id (group id or `joined:<roomId>`): only the ones switched on by hand.
import { useEffect, useSyncExternalStore } from "react";

export const ROOM_ALERTS_ON_KEY = "openmausbot.roomAlertsOn.v1";
const ALL_NOTIFICATIONS_KEY = "omb-all-notifications";
const SAVES_KEY = "openmausbot.alertSaves.v1";

const watchers = new Set<() => void>();
let cached: { raw: string | null; list: string[] } | null = null;

export function roomAlertsOn(): string[] {
  let raw: string | null = null;
  try {
    raw = globalThis.localStorage?.getItem(ROOM_ALERTS_ON_KEY) ?? null;
  } catch {
    // Storage blocked: no room alerts.
  }
  if (cached?.raw === raw) return cached.list;
  let list: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((chat): chat is string => typeof chat === "string");
  } catch {
    // Corrupt: start over with every room off.
  }
  cached = { raw, list };
  return list;
}

export function setRoomAlerts(chat: string, on: boolean): void {
  if (roomAlertsOn().includes(chat) === on) return;
  const rest = roomAlertsOn().filter((each) => each !== chat);
  try {
    globalThis.localStorage?.setItem(ROOM_ALERTS_ON_KEY, JSON.stringify(on ? [...rest, chat] : rest));
  } catch {
    return;
  }
  for (const watcher of [...watchers]) watcher();
}

const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};

export function allNotificationsOn(): boolean {
  try {
    return globalThis.localStorage?.getItem(ALL_NOTIFICATIONS_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setAllNotifications(on: boolean): void {
  localStorage.setItem(ALL_NOTIFICATIONS_KEY, on ? "on" : "off");
  for (const watcher of watchers) watcher();
}

export function useAllNotificationsOn(): boolean {
  return useSyncExternalStore(watch, allNotificationsOn, allNotificationsOn);
}

export function useRoomAlertsOn(chat: string): boolean {
  return useSyncExternalStore(watch, roomAlertsOn).includes(chat);
}

/** Rises for good, so the PC can tell the newest choice whichever page sent it. Once the storage was emptied the clock keeps it rising, or the number that `stands` on the PC. */
export function countSave(stands = 0): number | undefined {
  try {
    const count = Math.max(Date.now(), Math.max(stands, Number(localStorage.getItem(SAVES_KEY)) || 0) + 1);
    localStorage.setItem(SAVES_KEY, String(count));
    return count;
  } catch {
    return undefined;
  }
}

export type WebPushState = "unsupported" | "install" | "samsung" | "off" | "on" | "blocked";
/** Phone notifications. A wish ("" from Settings, else the group's chat id) stands from its tap until they are on, it is taken back, or it fails. */
export interface PhoneAlerts {
  state: WebPushState | null;
  permission?: NotificationPermission;
  wishes: string[];
  failed?: { cause: unknown; wishes: string[] };
}
let phone: PhoneAlerts = { state: null, wishes: [] };

export const phoneAlerts = () => phone;

export function setPhoneAlerts(next: Partial<PhoneAlerts>): void {
  phone = { ...phone, ...next };
  for (const watcher of [...watchers]) watcher();
}

/** A row that opens has them read again, one that closes takes the failure along. */
export function usePhoneAlerts(read: () => void): PhoneAlerts {
  useEffect(() => {
    read();
    return () => setPhoneAlerts({ failed: undefined });
  }, [read]);
  return useSyncExternalStore(watch, phoneAlerts, phoneAlerts);
}
