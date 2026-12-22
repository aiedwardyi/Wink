// One room's own switches: alerts on this device, and Auto translate on this PC and its phones.
// Alerts: Desktop toasts need no push; on a phone the first turn-on asks for push permission.
import { useEffect, useRef, useState } from "react";
import { SwitchRow } from "./BotDetailsRows";

import { useI18n } from "@/lib/i18n";
import { fallbackError } from "@/lib/error-text";
import { setRoomAlerts, useRoomAlertsOn } from "@/lib/room-alerts";
import { useAutoTranslate } from "@/lib/room-translate";
import { trackScreen } from "@/lib/usage-stats";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { enableWebPush, readWebPushState, syncWebPushRooms, webPushSupported, type WebPushState } from "@/lib/web-push";
import { useStore } from "@/state/store";

function useRoomAlerts(chat: string) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const wanted = useRoomAlertsOn(chat);
  const pushable = useIsPhone() && webPushSupported();
  const [push, setPush] = useState<WebPushState | null>(null);
  const [enabling, setEnabling] = useState(false);
  const version = useRef(0);
  const pending = useRef<Promise<WebPushState> | null>(null);
  const note = useRef<string | null>(null);
  useEffect(() => {
    const current = ++version.current;
    setPush(null);
    setEnabling(false);
    if (pushable) void readWebPushState().then((next) => {
      if (version.current === current) setPush(next);
    }).catch(() => {});
    return () => { version.current++; };
  }, [chat, pushable]);
  const on = wanted && (enabling || push === null || push === "on");
  const toggle = () => {
    if (note.current && state.error === note.current) dispatch({ type: "error", message: null });
    note.current = null;
    const current = ++version.current;
    const next = !on;
    trackScreen("room-alerts");
    setRoomAlerts(chat, next);
    setEnabling(next && pushable && push !== "on");
    if (next && pushable && push !== "on") {
      const settle = (state: WebPushState, cause?: unknown) => {
        // A denied permission can resolve before the optimistic switch has painted.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (version.current !== current) return;
          setPush(state);
          setEnabling(false);
          if (state === "on") return;
          setRoomAlerts(chat, false);
          const message = state === "blocked" ? t("settings.phoneNotifications.state.blocked")
            : state === "unsupported" ? t("settings.phoneNotifications.state.unsupported")
            : fallbackError(cause, t("settings.phoneNotifications.enableError"));
          note.current = message;
          dispatch({ type: "error", message });
        }));
      };
      pending.current ??= enableWebPush().finally(() => { pending.current = null; });
      void pending.current.then((state) => {
        if (state === "on") void syncWebPushRooms().catch(() => {});
        settle(state);
      }, (cause) => settle("off", cause));
    } else if (pushable) void syncWebPushRooms().catch(() => {});
  };
  return { on, toggle };
}

export function AlertsRow({ chat }: { chat: string }) {
  const { t } = useI18n();
  const { on, toggle } = useRoomAlerts(chat);
  return <SwitchRow label={t("room.alerts")} aria={t(on ? "teamRoom.alertsOff" : "teamRoom.alertsOn")} on={on} onToggle={toggle} />;
}

export function AutoTranslateRow({ base }: { base: string }) {
  const { t } = useI18n();
  const { shown, on, toggle } = useAutoTranslate(base);
  return shown && <SwitchRow label={t("room.autoTranslate")} on={on} onToggle={toggle} />;
}
