import { useState } from "react";
import { Check, ExternalLink, KeyRound, Loader2, LockKeyhole, RefreshCw, X } from "lucide-react";

import {
  CREDENTIAL_TARGETS,
  isCredentialTargetId,
  credentialCardTarget,
  credentialResumeOutcome,
  customKeyRecord,
  isOpenSecret,
  type CredentialId,
} from "../../shared/credential-request";
import { CARD_BUTTON, PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { credentialErrorMessage } from "@/lib/credentials";
import { useI18n } from "@/lib/i18n";
import { api, useStoreDispatch, type ConfigStatus, type Message } from "@/state/store";

/** A key card's entry: the get-key button first, Gemini's steps, then the field. The Connections Gemini row uses it too. */
export function KeyForm({ target, label, placeholder, helpUrl, value, onChange, saving, locked = false, submitLabel, onSubmit, className }: {
  target: CredentialId;
  label: string;
  placeholder: string;
  helpUrl: string;
  value: string;
  onChange: (value: string) => void;
  saving: boolean;
  /** Saved already: the field stays shut and the button only continues. */
  locked?: boolean;
  submitLabel: string;
  onSubmit: () => void;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const gemini = target === "geminiApiKey";
  const pasteHint = locale === "ko" && isCredentialTargetId(target) &&
    placeholder === CREDENTIAL_TARGETS[target].placeholder && placeholder.startsWith("Paste your ");
  return (
    <form onSubmit={(event) => { event.preventDefault(); onSubmit(); }} className={className}>
      {helpUrl && (
        <a
          data-get-key=""
          href={helpUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(PRIMARY_BUTTON, CARD_BUTTON, "flex w-full items-center justify-center gap-1.5 px-3 py-2 text-[12.5px] font-medium")}
        >
          {t(gemini ? "secret.getFreeKey" : target === "boxToken" ? "secret.howToGet" : "secret.whereToGet")} <ExternalLink size={12} />
        </a>
      )}
      {gemini && (
        <ol data-key-steps="" className="mt-2 list-decimal space-y-0.5 pl-5 text-[12px] leading-relaxed text-ink-secondary">
          <li><span className="font-semibold text-ink">{t("secret.getFreeKey")}</span> - {t("secret.geminiStep1")}</li>
          <li>{t("secret.geminiStep2")}</li>
          <li>{t("secret.geminiStep3")}</li>
        </ol>
      )}
      <div className={cn("flex gap-2", helpUrl && "mt-3")}>
        <input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={gemini || pasteHint ? t("secret.geminiPlaceholder") : placeholder}
          disabled={saving || locked}
          aria-label={label}
          className="min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-3 py-2 text-[13px] text-ink outline-none placeholder:text-ink-secondary/60 focus:border-accent disabled:opacity-60 max-md:text-[16px]"
        />
        <button
          type="submit"
          disabled={saving || (!value.trim() && !locked)}
          className={cn(CARD_BUTTON, "flex items-center gap-1.5 bg-accent px-3 py-2 text-[12.5px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50")}
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <LockKeyhole size={13} />}
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

export function SecretRequestCard({
  botId,
  threadId,
  message,
}: {
  botId: string;
  threadId: string;
  message: Message;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const secret = message.secret!;
  const service = secret.service;
  // A custom service and a note supplied by the bot keep their own words.
  const target = isCredentialTargetId(secret.target) ? secret.target : undefined;
  const preset = target && CREDENTIAL_TARGETS[target];
  const label = preset && secret.label === preset.label
    ? t("secret.apiKey", { service: preset.label.replace(/ API Key$/, "") }) : secret.label;
  const detail = target && preset && secret.description === preset.description
    ? t(`secret.${target}`) : secret.description;
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedLocally, setSavedLocally] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const endpoint = `/api/bots/${encodeURIComponent(botId)}/secret-cards/${encodeURIComponent(message.id)}`;
  const error = localError ?? secret.error;
  const outcome = credentialResumeOutcome(secret);
  const provided = outcome === "provided";
  const declined = outcome === "dismissed";
  const open = isOpenSecret(secret);
  const description = provided
    ? secret.resumed
      ? t("secret.savedContinuing")
      : t("secret.savedWillContinue")
    : declined
      ? t("secret.declined")
      : secret.replace
        ? `${t("secret.replacesSaved")} ${detail}`
        : detail;
  const footerLabel = declined
    ? t("secret.footerDeclineFailed")
    : secret.resumed
      ? t("secret.footerResumed")
      : error
        ? t("secret.footerResumeFailed")
        : t("secret.footerWaiting");

  // A successful decline has no durable card to show. If its continuation
  // failed, bring the card back with the same retry affordance as a saved key.
  if (declined && (secret.resumed || !error)) return null;

  const notifyProvided = async () => {
    await api(`${endpoint}/provided`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    });
  };

  const retryResume = async () => {
    if (saving) return;
    setSaving(true);
    setLocalError(null);
    try {
      await api(`${endpoint}/resume`, {
        method: "POST",
        body: JSON.stringify({ threadId }),
      });
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (saving || (!value.trim() && !savedLocally)) return;
    setSaving(true);
    setLocalError(null);
    try {
      if (!savedLocally) {
        const next = value.trim();
        const result: { saved: boolean; config: ConfigStatus } = await api("/api/credentials", {
          method: "POST",
          body: JSON.stringify({ target: credentialCardTarget(secret), value: service ? JSON.stringify(customKeyRecord(service, next)) : next, card: { botId, threadId, messageId: message.id } }),
        });
        if (result.saved !== true) throw new Error("credential-save-failed");
        dispatch({ type: "configStatus", config: result.config });
        setValue("");
        setSavedLocally(true);
      }
      await notifyProvided();
    } catch (error) {
      setLocalError(credentialErrorMessage(error, t));
    } finally {
      setSaving(false);
    }
  };

  const dismiss = () => {
    void api(`${endpoint}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }).catch(() => {});
  };

  return (
    <div className="flex w-full justify-start">
      <div className={cn("w-full max-w-[520px] overflow-hidden rounded-2xl border border-hairline/50 bg-card shadow-sm", secret.retired && "opacity-70")}>
        <div className="flex items-start gap-3 p-4">
          <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-control text-ink">
            <KeyRound size={19} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14px] font-semibold text-ink">{label}</span>
              {provided && (
                <span className="flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                  <Check size={11} /> {t("secret.saved")}
                </span>
              )}
            </div>
            {description && (
              <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-secondary">
                {description}
              </p>
            )}
            {service && open && (
              <div className="mt-2 rounded-lg border border-hairline/60 bg-panel/60 px-3 py-2">
                <div className="break-all text-[17px] font-semibold text-ink">{service.name}</div>
                <div className="mt-0.5 break-all text-[15px] font-medium text-ink">
                  {t("secret.onlySentTo", { host: service.host })}
                </div>
              </div>
            )}
            {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
          </div>
          {open && (
            <button
              onClick={dismiss}
              disabled={saving}
              aria-label={t("secret.notNow")}
              title={t("secret.notNow")}
              className="rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"
            >
              <X size={15} />
            </button>
          )}
        </div>
        {open && (
          <KeyForm
            target={secret.target}
            label={label}
            placeholder={secret.placeholder}
            helpUrl={secret.helpUrl}
            value={value}
            onChange={setValue}
            saving={saving}
            locked={savedLocally}
            submitLabel={savedLocally ? t("secret.continueTask") : t("secret.saveSecurely")}
            onSubmit={() => void save()}
            className="border-t border-hairline/40 bg-panel/40 px-4 py-3"
          />
        )}
        {secret.retired && (
          <div className="flex items-center gap-1.5 border-t border-hairline/40 bg-panel/40 px-4 py-2.5 text-[11.5px] text-ink-secondary">
            <X size={12} /> {t("ask.askedAgain")}
          </div>
        )}
        {(provided || declined) && (
          <div className={cn(
            "flex items-center justify-between border-t border-hairline/40 bg-panel/40 px-4 py-2.5 text-[11.5px]",
            declined ? "text-danger" : "text-success",
          )}>
            <span className="flex items-center gap-1.5">
              {secret.resumed ? <Check size={12} /> : error ? <KeyRound size={12} /> : <Loader2 size={12} className="animate-spin" />}
              {footerLabel}
            </span>
            {!secret.resumed && error && (
              <button
                onClick={() => void retryResume()}
                disabled={saving}
                className={cn(CARD_BUTTON, "flex items-center gap-1.5 bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50")}
              >
                {saving ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} {t("onboarding.tryAgain")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
