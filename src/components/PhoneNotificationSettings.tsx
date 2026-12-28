import { fallbackError } from "@/lib/error-text";
import { useState } from "react";

import { FRONT_DOOR, relaySignInSite } from "@/lib/devices-setup";
import { useI18n } from "@/lib/i18n";
import { allNotificationsOn, setAllNotifications, useAllNotificationsOn, usePhoneAlerts } from "@/lib/room-alerts";
import { checkWebPush, disableWebPush, enableWebPush, syncWebPushRooms, testWebPush, webPushSupported } from "@/lib/web-push";
import { useStore } from "@/state/store";
import { DETAILS_BOX, SwitchRow } from "./BotDetailsRows";

export function AllNotificationsRow() {
  const { t } = useI18n();
  const on = useAllNotificationsOn();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const toggle = async () => {
    setError("");
    setSaving(true);
    try {
      setAllNotifications(!on);
      if (webPushSupported()) await syncWebPushRooms();
    } catch (cause) {
      setError(fallbackError(cause, t("settings.notifications.saveError")));
      if (allNotificationsOn() !== on) setAllNotifications(on);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={DETAILS_BOX}>
      <SwitchRow label={t("settings.notifications.all")} hint={t("settings.notifications.allHelp")} on={on} disabled={saving} onToggle={toggle}>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      </SwitchRow>
    </div>
  );
}

export function SamsungAlertHint() {
  const { t } = useI18n();
  const site = relaySignInSite();
  const address = site === `https://${FRONT_DOOR}` || site === "https://wink.edwardyi.dev" ? FRONT_DOOR : location.origin;
  return <span className="wrap-anywhere">{t("settings.phoneNotifications.state.samsung", { address })}</span>;
}

export function PhoneNotificationSettings() {
  const { t } = useI18n();
  const { state: app } = useStore();
  const on = useAllNotificationsOn();
  const { state, permission, wishes, failed } = usePhoneAlerts(checkWebPush);
  const [own, setNote] = useState<{ kind: "ok" | "error"; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>, fallback: string) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await action();
    } catch (cause) {
      setNote({ kind: "error", message: fallbackError(cause, fallback) });
    } finally {
      setBusy(false);
    }
  };

  if (!state) return null;

  const wait = permission === "granted" ? "connecting" : "question";
  const note = state === "off" && failed ? { kind: "error", message: fallbackError(failed.cause, t("settings.phoneNotifications.enableError")) }
    : state === "off" && wishes.length ? { kind: "ok", message: t(`settings.phoneNotifications.wait.${wait}`) }
    : state === "samsung" ? null : own;
  const button = "rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
  return (
    <div>
      <div className="text-[14px] font-medium text-ink">{t("settings.phoneNotifications.title")}</div>
      <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
        {t("settings.phoneNotifications.help")}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span data-web-push-state={state} className="min-w-0 flex-1 text-[13px] text-ink-secondary">
          {state === "samsung" ? <SamsungAlertHint /> : state === "on" && !on ? t("settings.phoneNotifications.paused") : t(`settings.phoneNotifications.state.${state}`)}
        </span>
        {state === "off" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNote(null);
              enableWebPush();
            }}
            className={button}
          >
            {t("settings.phoneNotifications.enable")}
          </button>
        ) : null}
        {state === "on" ? (
          <>
            <button
              type="button"
              disabled={busy || !on}
              onClick={() =>
                void run(async () => {
                  await testWebPush(app.selectedId);
                  setNote({ kind: "ok", message: t("settings.phoneNotifications.testOk") });
                }, t("settings.phoneNotifications.testError"))
              }
              className={button}
            >
              {t("settings.phoneNotifications.test")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(disableWebPush, t("settings.phoneNotifications.disableError"))}
              className={button}
            >
              {t("settings.phoneNotifications.disable")}
            </button>
          </>
        ) : null}
      </div>
      {note ? (
        <p role={note.kind === "error" ? "alert" : "status"} className={`mt-2 text-[12px] ${note.kind === "error" ? "text-danger" : "text-ink-secondary"}`}>
          {note.message}
        </p>
      ) : null}
    </div>
  );
}
