// One room's own switches: alerts on this device, and Auto translate on this PC and its phones.
// Alerts: Desktop toasts need no push; on a phone the first turn-on asks for push permission.
import { SwitchRow } from "./BotDetailsRows";
import { SamsungAlertHint } from "./PhoneNotificationSettings";

import { useI18n } from "@/lib/i18n";
import { fallbackError } from "@/lib/error-text";
import { setRoomAlerts, usePhoneAlerts, useRoomAlertsOn } from "@/lib/room-alerts";
import { useAutoTranslate } from "@/lib/room-translate";
import { trackScreen } from "@/lib/usage-stats";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { checkWebPush, enableWebPush, syncWebPushRooms, webPushSupported } from "@/lib/web-push";

function useRoomAlerts(chat: string) {
  const { t } = useI18n();
  const wanted = useRoomAlertsOn(chat);
  const { state, permission, wishes, failed } = usePhoneAlerts(checkWebPush);
  const pushable = useIsPhone() && webPushSupported();
  const hint = state === "samsung" ? <SamsungAlertHint /> : undefined;
  const wished = wishes.includes(chat);
  const on = !hint && wanted && (!pushable || wished || state === null || state === "on");
  const note = failed?.wishes.includes(chat) ? fallbackError(failed.cause, t("settings.phoneNotifications.enableError"))
    : wished && permission === "denied" ? t("settings.phoneNotifications.state.blocked")
    : wished && permission === "default" ? t("settings.phoneNotifications.wait.question")
    : null;
  const toggle = () => {
    trackScreen("room-alerts");
    setRoomAlerts(chat, !on);
    if (!pushable) return;
    if (!on && state !== "on") enableWebPush(chat);
    else void syncWebPushRooms(on ? chat : undefined).catch(() => {});
  };
  return { on, hint, note, toggle };
}

export function AlertsRow({ chat }: { chat: string }) {
  const { t } = useI18n();
  const { on, hint, note, toggle } = useRoomAlerts(chat);
  return (
    <SwitchRow label={t("room.alerts")} hint={hint} disabled={!!hint} aria={t(on ? "teamRoom.alertsOff" : "teamRoom.alertsOn")} on={on} onToggle={toggle}>
      {note && <p role="alert" className="mt-2 text-[12px] text-danger">{note}</p>}
    </SwitchRow>
  );
}

export function AutoTranslateRow({ base }: { base: string }) {
  const { t } = useI18n();
  const { shown, on, toggle } = useAutoTranslate(base);
  return shown && <SwitchRow label={t("room.autoTranslate")} on={on} onToggle={toggle} />;
}
