import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, Check, Laptop, Monitor, Pencil, Plus } from "lucide-react";

import { isImeKey } from "@/lib/composer-enter";
import { inPcWindow, leaveFor } from "@/lib/back-navigation";
import { onThisPc } from "@/lib/devices-setup";
import { useSavedField } from "@/lib/saved-field";
import { useI18n, type LocaleId } from "@/lib/i18n";
import { isPhone } from "@/lib/phone-swipe";
import { cn } from "@/lib/cn";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { usePresence } from "@/lib/use-presence";
import { useBackLayer } from "@/lib/use-back-layer";
import { api, useStoreDispatch } from "@/state/store";
import { PC_LOAD_MS } from "../../shared/pc-load";
import type { PcLoad } from "./PcLoadBars";

export interface DeviceItem {
  deviceId: string;
  name: string;
  host: string;
  relayHost?: string;
  directory?: boolean;
  current: boolean;
  offline: boolean;
  checking?: boolean;
  laptop?: boolean;
  presence?: number;
  /** Its last reading came with CPU and memory, so its row keeps their height until the next one. */
  measured?: boolean;
}

export const DeviceIcon = ({ device, size, className }: { device?: DeviceItem; size?: number; className?: string }) =>
  device?.laptop ? <Laptop size={size} className={cn("shrink-0", className)} /> : <Monitor size={size} className={cn("shrink-0", className)} />;

const DEVICES_CHANGE = "orbit-devices-change";
const SAVED = "omb-devices";
type VisibleLoad = { value: PcLoad };
type Connection = { presence: string; since: number };
/** Which PCs' CPU and memory a view draws; one that draws none never asks for them. */
type LoadScope = "none" | "others" | "all";
// This PC's reading, listed or not. No device id is empty.
const THIS_PC = "";
const EMPTY_LOADS: ReadonlyMap<string, VisibleLoad> = new Map();
let lastLoads = EMPTY_LOADS;
let requested = 0;
let lastRoster = 0;
let lastSnapshot = 0;
let connections = new Map<string, Connection>();
const listeners = new Set<() => void>();

function subscribeLoads(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publishLoads(loads: ReadonlyMap<string, VisibleLoad>) {
  lastLoads = loads;
  for (const listener of listeners) listener();
}

// Sign-out can happen with every Devices view closed.
if (typeof window !== "undefined") window.addEventListener(DEVICES_CHANGE, (event) => {
  if (event instanceof CustomEvent && event.detail?.reset) {
    connections.clear();
    lastRoster = lastSnapshot = requested;
    publishLoads(EMPTY_LOADS);
  }
});

function rosterOnly(devices: (DeviceItem & { load?: unknown })[]): DeviceItem[] {
  return devices.some((device) => "load" in device) ? devices.map(({ load, ...device }) => device) : devices;
}

function savedDevices(): DeviceItem[] | null {
  try {
    const body = JSON.parse(localStorage.getItem(SAVED) ?? "null");
    if (!Array.isArray(body)) return null;
    const devices = rosterOnly(body);
    if (devices !== body) keepDevices(devices);
    return devices;
  } catch {
    return null;
  }
}

function keepDevices(devices: DeviceItem[]) {
  try {
    const text = JSON.stringify(devices.filter(device => !device.directory));
    if (localStorage.getItem(SAVED) !== text) localStorage.setItem(SAVED, text);
  } catch {
    /* The next open fetches again. */
  }
}

function connection(device: DeviceItem) {
  return `${device.host}/${device.presence ?? ""}`;
}

function updateLoads(request: number, devices: DeviceItem[], snapshot?: Record<string, PcLoad>) {
  if (request <= lastRoster && !snapshot) return;
  const next = new Map(lastLoads);
  if (request > lastRoster) {
    lastRoster = request;
    const online = new Map<string, Connection>();
    const retained = new Set([THIS_PC]);
    for (const device of devices) {
      if (device.offline || device.current) continue;
      const id = device.deviceId;
      retained.add(id);
      if (device.checking) continue;
      const presence = connection(device);
      const before = connections.get(id);
      online.set(id, before?.presence === presence ? before : { presence, since: request });
    }
    connections = online;
    for (const id of next.keys()) if (!retained.has(id)) next.delete(id);
  }
  if (snapshot && request > lastSnapshot) {
    lastSnapshot = request;
    const fill = (id: string, value: PcLoad) => {
      const previous = next.get(id)?.value;
      if (previous?.cpu === value.cpu && previous.memUsed === value.memUsed && previous.memTotal === value.memTotal) return;
      next.set(id, { value });
    };
    if (snapshot[THIS_PC]) fill(THIS_PC, snapshot[THIS_PC]);
    for (const device of devices) {
      const id = device.deviceId;
      const value = snapshot[id];
      const live = connections.get(id);
      // A slow reply can only fill a row on the same uninterrupted connection.
      if (!value || !live || live.since > request || live.presence !== connection(device) || device.offline || device.checking) continue;
      fill(id, value);
    }
  }
  if (next.size !== lastLoads.size || [...next].some(([id, load]) => lastLoads.get(id) !== load)) publishLoads(next);
}

/** A row's reading; no device is this PC before it is listed. */
export function loadOf(loads: ReadonlyMap<string, VisibleLoad>, device?: DeviceItem): PcLoad | undefined {
  return loads.get(!device || device.current ? THIS_PC : device.deviceId)?.value;
}

export function useDevices(enabled: boolean, watching = false, saved = false, scope: LoadScope = "none") {
  const [roster, setRoster] = useState(() => saved ? savedDevices() : null);
  const showLoads = watching && scope !== "none";
  const loads = useSyncExternalStore(subscribeLoads, () => showLoads ? lastLoads : EMPTY_LOADS, () => EMPTY_LOADS);
  const wasWatching = useRef(false);
  const refresh = useRef<(() => Promise<void>) | undefined>(undefined);
  const reload = useCallback(async () => { await refresh.current?.(); }, []);

  useEffect(() => {
    const closed = wasWatching.current && !watching;
    wasWatching.current = watching;
    if (!enabled) return;
    let watchingPage = true;
    let applied = 0;
    let lastPollRoster = 0;
    let lastRosterAt = -Infinity;
    let online = new Map<string, Connection>();
    let loadDueAt = 0;
    let pending: AbortController | undefined;
    const cancelLoad = () => {
      pending?.abort();
      pending = undefined;
    };
    const reset = () => {
      applied = requested;
      lastRosterAt = -Infinity;
      online = new Map();
      loadDueAt = 0;
      cancelLoad();
    };
    const load = async (polling = false) => {
      if (document.visibilityState !== "visible") return;
      const now = performance.now();
      // Require a new reply since the previous poll so a stalled roster cannot trigger load.
      const withLoad = polling && (scope === "all" || online.size > 0) && applied > lastPollRoster
        && now - lastRosterAt < PC_LOAD_MS && now >= loadDueAt;
      if (polling) lastPollRoster = applied;
      const controller = withLoad ? new AbortController() : undefined;
      if (controller) {
        cancelLoad();
        pending = controller;
        loadDueAt = now + PC_LOAD_MS;
      }
      const request = ++requested;
      const active = () => watchingPage && document.visibilityState === "visible" && !controller?.signal.aborted;
      try {
        const body: { devices: DeviceItem[]; loads?: Record<string, PcLoad>; ownLoad?: PcLoad } = controller
          ? await api("/api/devices?load=1", { signal: controller.signal }) : await api("/api/devices");
        if (!active() || (!withLoad && request <= applied)) return;
        const devices = rosterOnly(body.devices ?? []);
        const here = devices.find((device) => device.current);
        const own = here ? body.loads?.[here.deviceId] : body.ownLoad;
        updateLoads(request, devices, withLoad && own ? { ...body.loads, [THIS_PC]: own } : withLoad ? body.loads : undefined);
        if (request <= applied) return;
        if (showLoads) {
          if (!withLoad && [...connections].some(([id, live]) => online.get(id) !== live)) {
            loadDueAt = 0;
            cancelLoad();
          }
          online = connections;
        }
        applied = request;
        lastRosterAt = performance.now();
        const measured = new Set(withLoad ? [] : savedDevices()?.flatMap((device) => (device.measured ? device.deviceId : [])));
        const rows = devices.map((device) => ({ ...device, measured: lastLoads.has(device.deviceId) || measured.has(device.deviceId) || undefined }));
        if (request === lastRoster) keepDevices(rows);
        setRoster(rows);
      } catch {
        if (active() && (withLoad || request > applied)) reset();
      } finally {
        if (pending === controller) pending = undefined;
      }
    };
    const visibility = () => {
      reset();
      void load();
    };
    const refreshRoster = (event?: Event) => {
      if (event instanceof CustomEvent && event.detail?.reset) {
        reset();
        setRoster((devices) => devices?.filter(device => !device.directory) ?? null);
      }
      return load();
    };
    refresh.current = refreshRoster;
    if (!closed) void load();
    const timer = watching ? window.setInterval(() => { void load(true); }, 1_000) : undefined;
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener(DEVICES_CHANGE, refreshRoster);
    return () => {
      watchingPage = false;
      cancelLoad();
      refresh.current = undefined;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener(DEVICES_CHANGE, refreshRoster);
    };
  }, [enabled, watching, showLoads, scope]);

  return [roster ?? [], reload, roster !== null, loads] as const;
}

type Navigate = (url: string) => void;

/** The sign-in page's PC list, for a relay browser; it also reaches PCs missing from this PC's roster. */
function choosePcUrl(locale: LocaleId): string | null {
  const host = window.location.hostname;
  const pc = /^[a-z2-7]{16}\.(.+)$/.exec(host);
  return window.ogb || host.endsWith(".ts.net") || !pc ? null : `https://${pc[1]}/?pick=1&lang=${locale}`;
}

/** Browsers jump in place, leaving no Back step to this PC; the desktop app opens the PC in its own window. */
export function DeviceSwitcher({
  navigate = leaveFor,
  labeled = false,
  iconOnly = false,
  drawerOpen,
}: {
  navigate?: Navigate;
  /** Phone drawer: current PC's icon and name. The menu is portaled so the drawer cannot clip it. */
  labeled?: boolean;
  /** Phone icon rail: with `labeled`, the icon alone as a 40 px button. */
  iconOnly?: boolean;
  /** Phone drawer state: the portaled menu shuts with it. */
  drawerOpen?: boolean;
}) {
  const { t, locale } = useI18n();
  const dispatch = useStoreDispatch();
  const deviceWindow = window.ogb?.deviceWindow;
  // Another PC's desktop app window has no preload, and its server can't know which PC you sit at.
  const remoteWindow = !window.ogb && /\bElectron\//.test(navigator.userAgent);
  const visible = labeled || Boolean(deviceWindow) || (!window.ogb && !isPhone());
  const [open, setOpen] = useState(false);
  const [devices] = useDevices(visible, open, true);
  // The drawer is transformed, so a phone menu pinned inside it would clip. Portal it instead.
  const [pinned, setPinned] = useState<CSSProperties>();
  const [renaming, setRenaming] = useState(false);
  const [offlineNote, setOfflineNote] = useState<string | null>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const presence = usePresence(open);
  // The menu lives on the body, so the drawer sliding shut would strand it over the chat.
  useEffect(() => {
    if (labeled && drawerOpen === false) {
      setOpen(false);
      setRenaming(false);
    }
  }, [labeled, drawerOpen]);

  const here = devices.find((device) => device.current);
  const nickname = useSavedField(here && `device:${here.deviceId}`);
  const picker = choosePcUrl(locale);
  const shown = visible && (Boolean(picker) || (devices.length >= 2 && (!labeled || Boolean(here))));
  const tip = iconOnly && here ? `${t("chrome.devices")}: ${here.name}` : undefined;
  const close = () => {
    setOpen(false);
    setRenaming(false);
    setOfflineNote(null);
  };
  useBackLayer(open && shown, close);
  if (!shown) return null;

  const rename = (value: string) => {
    const name = value.trim();
    if (!name || name.length > 64) return;
    void nickname.save(async () => {
      await api("/api/devices/name", { method: "PUT", body: JSON.stringify({ name }) });
      window.dispatchEvent(new Event(DEVICES_CHANGE));
    }, () => setRenaming(false)).catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
  };

  const menu = presence.mounted && (
    <>
      {!presence.closing && <div className={cn("fixed inset-0", labeled ? "z-50" : "z-30")} onMouseDown={close} />}
      <ul
        data-closing={presence.closing || undefined}
        inert={presence.closing}
        className={cn(
          "animate-pop-in mt-1 w-60 overflow-hidden rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60",
          labeled ? "fixed z-50" : "absolute right-0 top-full z-40",
        )}
        style={pinned}
      >
            {devices.map((device) => device.current && renaming ? (
                <li key={device.deviceId} className="flex items-center gap-1 px-2.5 py-1">
                  <input
                    ref={renameInput}
                    autoFocus
                    value={nickname.draft ?? device.name}
                    onChange={(event) => nickname.change(event.currentTarget.value)}
                    maxLength={64}
                    aria-label={t("chrome.renameDevice")}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !isImeKey(event.nativeEvent)) rename(event.currentTarget.value);
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        nickname.change(null);
                        setRenaming(false);
                      }
                    }}
                    className="min-w-0 flex-1 rounded-md border border-hairline bg-raised px-2 py-1.5 text-[14px] text-ink outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    onClick={() => rename(renameInput.current?.value ?? "")}
                    aria-label={t("room.save")}
                    title={t("room.save")}
                    className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
                  >
                    <Check size={15} />
                  </button>
                </li>
              ) : (
                <li key={device.deviceId} className="flex items-center">
                  <button
                    type="button"
                    data-device-id={device.deviceId}
                    onClick={() => {
                      if (device.current) return close();
                      // A browser sent to an offline PC lands on a raw error, so say so in place.
                      if (!deviceWindow && device.offline) return setOfflineNote(t("chrome.deviceOfflineNote", { name: device.name }));
                      if (!deviceWindow) {
                        navigate(`https://${device.host}/`);
                        if (inPcWindow()) close();
                        return;
                      }
                      void deviceWindow.open(device.host, device.name, device.relayHost).then((opened) => {
                        if (!opened) dispatch({ type: "toggleAppSettings", open: true, section: "companion" });
                      }).catch(() => {});
                      close();
                    }}
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-3 py-2 pl-3.5 text-left text-[14px] text-ink disabled:hover:bg-transparent",
                      MENU_ITEM_HOVER,
                      device.current ? "pr-2" : "pr-3.5",
                      (device.offline || device.checking) && !device.current && "opacity-50",
                    )}
                  >
                    <span className="text-ink-secondary">
                      <DeviceIcon device={device} size={16} />
                    </span>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{device.name}</span>
                      {device.current && !remoteWindow && <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] text-accent">
                        <Check size={14} />
                        {t("chrome.deviceCurrent")}
                      </span>}
                    </span>
                    {!device.current && (device.checking ? (
                      <span className="text-[12px] text-ink-secondary">{t("chrome.deviceChecking")}</span>
                    ) : device.offline ? (
                      <span className="text-[12px] text-ink-secondary">{t("chrome.deviceOffline")}</span>
                    ) : null)}
                  </button>
                  {device.current && (
                    <button
                      type="button"
                      onClick={() => setRenaming(true)}
                      aria-label={t("chrome.renameDevice")}
                      title={t("chrome.renameDevice")}
                      className="mr-1.5 flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
                    >
                      <Pencil size={14} />
                    </button>
                  )}
                </li>
              ))}
            {offlineNote && <li data-device-note role="status" className="px-3.5 py-1.5 text-[13px] text-ink-secondary">{offlineNote}</li>}
            {onThisPc() && <li>
              <div className="mx-2 my-1 border-t border-hairline/40" />
              <button type="button" data-connect-device onClick={() => {
                close();
                dispatch({ type: "toggleAppSettings", open: true, section: "companion" });
              }} className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink-secondary hover:text-ink", MENU_ITEM_HOVER)}>
                <Plus size={16} className="shrink-0" />
                <span>{t("settings.devices.connect")}</span>
              </button>
            </li>}
            {picker && <li>
              {devices.length > 0 && <div className="mx-2 my-1 border-t border-hairline/40" />}
              <a href={picker} data-pc-picker className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink-secondary hover:text-ink", MENU_ITEM_HOVER)}>
                <ArrowLeftRight size={16} className="shrink-0" />
                <span>{t("chrome.choosePc")}</span>
              </a>
            </li>}
          </ul>
    </>
  );

  return (
    <div data-device-switcher className={cn(labeled && "min-w-0 max-w-full")}>
      <button
        type="button"
        data-device-tag={labeled ? "" : undefined}
        onClick={(event) => {
          if (open) return close();
          const menuWidth = 240; // mirrors w-60
          if (labeled) {
            const rect = event.currentTarget.getBoundingClientRect();
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
            setPinned({ top: rect.bottom, left });
          } else {
            // The menu hangs off the button row's right edge; a narrow sidebar would push it off screen.
            const row = (event.currentTarget.offsetParent ?? event.currentTarget).getBoundingClientRect();
            const aside = event.currentTarget.closest("aside")?.getBoundingClientRect();
            const [min, max] = aside && aside.width >= menuWidth + 16 ? [aside.left + 8, aside.right - 8] : [8, window.innerWidth - 8];
            setPinned({ right: row.right - Math.min(Math.max(row.right, min + menuWidth), max) });
          }
          setOpen(true);
        }}
        aria-expanded={open}
        aria-label={tip ?? t("chrome.devices")}
        className={cn(
          "flex items-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink",
          labeled && !iconOnly ? "min-w-0 max-w-full justify-start gap-1.5 py-1 pl-0.5 pr-1.5 text-[13px] leading-none" : "size-10 justify-center",
        )}
        title={tip ?? (labeled && here ? here.name : t("chrome.devices"))}
      >
        {here ? <DeviceIcon device={here} size={labeled && !iconOnly ? 18 : 20} /> : <Monitor size={20} />}
        {labeled && !iconOnly && here && <span className="truncate">{here.name}</span>}
      </button>
      {labeled && menu ? createPortal(menu, document.body) : menu}
    </div>
  );
}

/** Which PC this is in a desktop browser. Phones keep the picker in the bot list. */
export function DeviceTag(_props?: { navigate?: Navigate }) {
  const local = Boolean(window.ogb);
  const phone = isPhone();
  const [devices] = useDevices(!local && !phone);
  const device = devices.length > 1 ? devices.find((item) => item.current) : undefined;
  if (local || phone || !device) return null;
  return (
    <span
      data-device-tag
      title={device.name}
      className="flex min-w-0 items-center gap-1 text-[12px] leading-none text-ink-secondary"
    >
      <DeviceIcon device={device} size={14} />
      <span className="truncate">{device.name}</span>
    </span>
  );
}
