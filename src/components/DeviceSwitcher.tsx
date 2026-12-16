import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, Check, Laptop, Monitor, Pencil, Plus } from "lucide-react";

import { leaveFor } from "@/lib/back-navigation";
import { onThisPc } from "@/lib/devices-setup";
import { useI18n, type LocaleId } from "@/lib/i18n";
import { isPhone } from "@/lib/phone-swipe";
import { cn } from "@/lib/cn";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { usePresence } from "@/lib/use-presence";
import { useBackLayer } from "@/lib/use-back-layer";
import { api, useStoreDispatch } from "@/state/store";
import { PC_LOAD_MS, PC_LOAD_STALE_MS } from "../../shared/pc-load";
import { PcLoadLine, type PcLoad } from "./PcLoadBars";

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
type VisibleLoad = { value: PcLoad; expiresAt: number };
const EMPTY_LOADS: ReadonlyMap<string, VisibleLoad> = new Map();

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

function keepOnlineLoads(current: ReadonlyMap<string, VisibleLoad>, eligible: ReadonlySet<string>, snapshot?: ReadonlyMap<string, VisibleLoad>) {
  const next = new Map<string, VisibleLoad>();
  let changed = false;
  for (const [id, load] of snapshot ?? current) {
    if (!eligible.has(id)) continue;
    const before = current.get(id);
    const value = load.value;
    let entry = load;
    if (before && before.value.cpu === value.cpu && before.value.memUsed === value.memUsed && before.value.memTotal === value.memTotal) {
      entry = before.expiresAt === load.expiresAt ? before : { ...load, value: before.value };
    }
    next.set(id, entry);
    changed ||= entry !== before;
  }
  return changed || next.size !== current.size ? next : current;
}

/** Saved roster rows paint before the PC replies. Load is held only for the visible list. */
export function useDevices(enabled: boolean, watching = false, saved = false, includeCurrent = true) {
  const [roster, setRoster] = useState(() => ({ devices: saved ? savedDevices() : null, loads: EMPTY_LOADS }));
  const wasWatching = useRef(false);
  const refresh = useRef<(() => Promise<void>) | undefined>(undefined);
  const reload = useCallback(async () => { await refresh.current?.(); }, []);

  useEffect(() => {
    const closed = wasWatching.current && !watching;
    wasWatching.current = watching;
    const clearLoads = () => setRoster((current) => current.loads.size ? { ...current, loads: EMPTY_LOADS } : current);
    clearLoads();
    if (!enabled) return;
    let watchingPage = true;
    let requested = 0;
    let applied = 0;
    let lastPollRoster = 0;
    let lastRosterAt = -Infinity;
    let online = new Map<string, string>();
    let loadDueAt = 0;
    let pending: AbortController | undefined;
    const cancelLoad = () => {
      pending?.abort();
      pending = undefined;
    };
    const reset = () => {
      applied = requested;
      online = new Map();
      loadDueAt = 0;
      cancelLoad();
      clearLoads();
    };
    const load = async (polling = false) => {
      if (document.visibilityState !== "visible") return;
      const now = performance.now();
      // Require a new reply since the previous poll so a stalled roster cannot trigger load.
      const withLoad = polling && online.size > 0 && applied > lastPollRoster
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
        const body: { devices: DeviceItem[]; loads?: Record<string, PcLoad>; loadTtlMs?: Record<string, number> } = controller
          ? await api("/api/devices?load=1", { signal: controller.signal }) : await api("/api/devices");
        if (!active() || (!withLoad && request <= applied)) return;
        const late = request <= applied;
        const measured = new Set(withLoad ? Object.keys(body.loads ?? {}) : savedDevices()?.flatMap((device) => (device.measured ? device.deviceId : [])));
        const devices = rosterOnly(body.devices ?? []).map((device) => ({ ...device, measured: measured.has(device.deviceId) || undefined }));
        const eligible = new Set<string>();
        if (watching) {
          const next = new Map(devices.filter((device) => (includeCurrent || !device.current) && !device.offline && !device.checking)
            .map((device) => [device.deviceId, `${device.host}/${device.presence ?? ""}`]));
          let connected = false;
          for (const [id, presence] of next) {
            // A late snapshot can fill in a row only if the newer roster still has the same live connection.
            if ((withLoad && !late) || online.get(id) === presence) eligible.add(id);
            if (online.get(id) !== presence) connected = true;
          }
          if (connected && !withLoad) {
            loadDueAt = 0;
            cancelLoad();
          }
          if (!late) online = next;
        }
        if (!late) {
          applied = request;
          lastRosterAt = performance.now();
          keepDevices(devices);
        }
        const snapshot = withLoad ? new Map<string, VisibleLoad>() : undefined;
        if (snapshot) {
          const receivedAt = performance.now();
          for (const [id, value] of Object.entries(body.loads ?? {})) {
            const expiresAt = now + Math.min(body.loadTtlMs?.[id] ?? PC_LOAD_STALE_MS, PC_LOAD_STALE_MS);
            if (expiresAt > receivedAt) snapshot.set(id, { value, expiresAt });
          }
        }
        setRoster((current) => ({ devices: late ? current.devices : devices, loads: keepOnlineLoads(current.loads, eligible, snapshot) }));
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
        setRoster(({ devices }) => ({ devices: devices?.filter(device => !device.directory) ?? null, loads: EMPTY_LOADS }));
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
  }, [enabled, watching, includeCurrent]);

  useEffect(() => {
    if (!watching || !roster.loads.size) return;
    const deadline = Math.min(...Array.from(roster.loads.values(), (load) => load.expiresAt));
    const timer = window.setTimeout(() => {
      const now = performance.now();
      setRoster((current) => ({ ...current, loads: new Map([...current.loads].filter(([, load]) => load.expiresAt > now)) }));
    }, Math.max(0, Math.ceil(deadline - performance.now())));
    return () => window.clearTimeout(timer);
  }, [watching, roster.loads]);

  return [roster.devices ?? [], reload, roster.devices !== null, watching ? roster.loads : EMPTY_LOADS] as const;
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
  const [devices, , , loads] = useDevices(visible, open, true);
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
    api("/api/devices/name", { method: "PUT", body: JSON.stringify({ name }) })
      .then(() => {
        window.dispatchEvent(new Event(DEVICES_CHANGE));
        setRenaming(false);
      })
      .catch(() => {});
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
            {devices.map((device) => {
              const load = loads.get(device.deviceId)?.value;
              return device.current && renaming ? (
                <li key={device.deviceId} className="flex items-center gap-1 px-2.5 py-1">
                  <input
                    ref={renameInput}
                    autoFocus
                    defaultValue={device.name}
                    maxLength={64}
                    aria-label={t("chrome.renameDevice")}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) rename(event.currentTarget.value);
                      if (event.key === "Escape") {
                        event.stopPropagation();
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
                      if (!deviceWindow) return navigate(`https://${device.host}/`);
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
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate">{device.name}</span>
                        {device.current && !remoteWindow && <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] text-accent">
                          <Check size={14} />
                          {t("chrome.deviceCurrent")}
                        </span>}
                      </span>
                      {load && !device.offline && !device.checking && <PcLoadLine load={load} />}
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
              );
            })}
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
