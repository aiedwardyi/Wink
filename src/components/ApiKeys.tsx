import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis, KeyRound } from "lucide-react";
import {
  CREDENTIAL_BROKER,
  CREDENTIAL_TARGETS,
  customCredentialId,
  customCredentialTarget,
  customKeyRecord,
  type BrokeredCredentialId,
  type CredentialId,
  type CustomService,
} from "../../shared/credential-request";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { credentialErrorMessage, saveCredential } from "@/lib/credentials";
import { cn } from "@/lib/cn";
import { afterFold } from "@/lib/fold-press";
import { useI18n } from "@/lib/i18n";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";
import { useWhenBack } from "@/lib/use-when-back";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { ConfirmDialog } from "./ConfirmDialog";
import { Fold } from "./Fold";
import { KeyForm } from "./SecretRequestCard";
import { AccountHead } from "./AccountConnections";
import { ACCOUNT_ROW, AccountGroup } from "./UsageDesk";

const OPEN_KEY = "omb-keys-open";
/** Until the user picks, a list this long or longer starts folded. */
const FOLD_KEYS_AT = 5;

function loadKeysOpen(): boolean | null {
  try {
    const stored = localStorage.getItem(OPEN_KEY);
    return stored === null ? null : stored === "1";
  } catch {
    return null;
  }
}

const BROKERED_CONFIGURED: Record<BrokeredCredentialId, (config: ConfigStatus) => boolean> = {
  openaiImageApiKey: (c) => c.imageGen?.configured ?? false,
  xaiApiKey: (c) => c.xai?.configured ?? false,
  geminiApiKey: (c) => c.gemini?.configured ?? false,
  ttsKey: (c) => c.tts?.configured ?? false,
  anthropicApiKey: (c) => c.anthropic?.configured ?? false,
  vertexApiKey: (c) => c.vertex?.configured ?? false,
};

export function relativeTimeLabel(at: string, locale: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(at) - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of [["day", 86_400], ["hour", 3_600], ["minute", 60]] as const) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return format.format(0, "minute");
}

type SavedKey = { id: CredentialId; label: string; target: { placeholder: string; helpUrl: string }; service?: CustomService };

/** A removed key keeps its place in the list until its row has folded away. */
function withGone(before: SavedKey[], now: SavedKey[]): SavedKey[] {
  const rows = [...now];
  before.forEach((row, i) => {
    if (!now.some((each) => each.id === row.id)) rows.splice(Math.min(i, rows.length), 0, row);
  });
  return rows;
}

/** Saved keys bots can use through call_api. Values are never shown. */
export function SavedKeys() {
  const { t, locale } = useI18n();
  const { state, dispatch } = useStore();
  const terminal = isTerminalSkin(useSkin());
  const phone = useIsPhone();
  const [uses, setUses] = useState<Record<string, { botId: string; at: string }> | "failed" | null>(null);
  const [removing, setRemoving] = useState<SavedKey | null>(null);
  const dialog = usePresence(removing);
  const shown = useRef<SavedKey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState(loadKeysOpen);
  const [replacing, setReplacing] = useState<CredentialId | null>(null);
  const [menu, setMenu] = useState<CredentialId | null>(null);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const config = state.config;
  const saved: SavedKey[] = [
    ...(Object.keys(CREDENTIAL_BROKER) as BrokeredCredentialId[])
      .filter((id) => config && BROKERED_CONFIGURED[id](config))
      .map((id) => ({ id, label: CREDENTIAL_TARGETS[id].label, target: CREDENTIAL_TARGETS[id] })),
    ...(config?.customKeys ?? []).map((k) => ({ id: customCredentialId(k.host), label: `${k.name} · ${k.host}`, target: customCredentialTarget(k), service: k })),
  ];

  const [refresh, setRefresh] = useState(0);
  useWhenBack(state.connected, () => { if (uses === "failed") setRefresh((n) => n + 1); });
  useEffect(() => {
    let live = true;
    api("/api/key-uses")
      .then((body: { uses?: Record<string, { botId: string; at: string }> }) => live && setUses(body.uses ?? {}))
      .catch(() => live && setUses("failed"));
    return () => {
      live = false;
    };
  }, [refresh]);

  const remove = (id: CredentialId) => {
    setError(null);
    const request = saveCredential(id, "");
    request
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((e) => setError(credentialErrorMessage(e, t)));
  };

  const toggleReplace = (id: CredentialId) => {
    setReplacing(replacing === id ? null : id);
    setValue("");
    setError(null);
  };

  /** Overwrites the saved key; a custom key keeps its site, header and prefix. */
  const replace = async ({ id, service }: SavedKey) => {
    const key = value.trim();
    if (saving || !key) return;
    setSaving(true);
    setError(null);
    try {
      dispatch({ type: "configStatus", config: await saveCredential(id, service ? JSON.stringify(customKeyRecord(service, key)) : key) });
      setValue("");
      setReplacing(null);
      setMenu(null);
    } catch (e) {
      setError(credentialErrorMessage(e, t));
    } finally {
      setSaving(false);
    }
  };

  const open = saved.length === 0 || (chosen ?? saved.length < FOLD_KEYS_AT);
  const toggle = () => {
    if (saved.length === 0) return;
    setChosen(!open);
    try {
      localStorage.setItem(OPEN_KEY, open ? "0" : "1");
    } catch {
      /* The fold still applies for this session. */
    }
  };

  const rows = withGone(shown.current, saved);
  useEffect(() => { shown.current = rows; });
  const section = (
    <>
      <button type="button" aria-expanded={open} disabled={saved.length === 0} onClick={toggle} className="flex min-h-[44px] w-full items-center gap-2 text-left">
        <KeyRound size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="flex-1 text-[14px] font-semibold text-ink">{t("keys.title")}</span>
        <span className="text-[12px] text-ink-secondary">{t("keys.saved", { count: saved.length })}</span>
        <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      <Fold open={open}>
        {saved.length === 0 ? (config && <p className="pb-2 text-[12.5px] leading-relaxed text-ink-secondary">{t("keys.empty")}</p>) : <AccountGroup label={t("keys.title")} terminal={terminal}>
          {rows.map((row) => {
            const { id, label, target, service } = row;
            const use = uses && uses !== "failed" ? uses[id] : undefined;
            const bot = use && state.bots.find((b) => b.id === use.botId);
            const used = !uses ? "" : uses === "failed" ? t("keys.usageUnavailable") : use
              ? t("keys.lastUsed", { bot: bot?.name ?? use.botId, time: relativeTimeLabel(use.at, locale) })
              : t("keys.notUsed");
            const actionsId = `keys-${id}-actions`;
            const actions = <>
              <button type="button" data-replace-key="" aria-expanded={replacing === id} disabled={saving} onClick={() => toggleReplace(id)}
                className={cn(ROW_BUTTON, "text-ink")}>{t(replacing === id ? "keys.cancel" : "keys.replace")}</button>
              <button type="button" onClick={() => { setMenu(null); setRemoving(row); }} aria-label={t("connections.removeKey")} className={ROW_BUTTON}>
                {t("keys.remove")}
              </button>
            </>;
            return (
              <Fold key={id} open={saved.some((each) => each.id === id)} className={ACCOUNT_ROW}>
                <div data-account-row={id} data-key-menu={phone ? "" : undefined}>
                  <AccountHead name={<span className="min-w-0 [overflow-wrap:anywhere]">{service?.name ?? label}</span>}
                    email={service ? [service.host, used].filter(Boolean).join(" · ") : used}
                    control={phone ? <button type="button" aria-label={t("keys.actions")} aria-expanded={menu === id} aria-controls={actionsId}
                      onClick={() => afterFold(actionsId, () => setMenu((open) => open === id ? null : id))} className={ROW_BUTTON}><Ellipsis size={14} aria-hidden="true" /></button>
                      : actions} />
                  {phone && <Fold open={menu === id} id={actionsId}><div className="flex min-w-0 flex-wrap justify-end gap-2 pt-2">{actions}</div></Fold>}
                  <Fold open={replacing === id}>
                    <KeyForm target={id} label={service?.name ?? label} placeholder={target.placeholder} helpUrl={target.helpUrl} value={value}
                      onChange={setValue} saving={saving} submitLabel={t("secret.saveSecurely")} onSubmit={() => void replace(row)} className="pt-2" />
                  </Fold>
                </div>
              </Fold>
            );
          })}
        </AccountGroup>}
      </Fold>
    </>
  );

  return (
    <>
      {section}
      {dialog.value && (
        <ConfirmDialog
          closing={dialog.closing}
          title={t("connections.removeKey")}
          body={t("keys.removeConfirm", { label: dialog.value.label })}
          confirmLabel={t("connections.removeKey")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            remove(dialog.value!.id);
          }}
        />
      )}
      {error && <div className="mt-1 text-[12px] text-danger">{error}</div>}
    </>
  );
}
