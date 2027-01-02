import { useState } from "react";
import { KeyRound } from "lucide-react";

import { CREDENTIAL_TARGETS } from "../../shared/credential-request";
import { credentialErrorMessage, saveCredential } from "@/lib/credentials";
import { useI18n } from "@/lib/i18n";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { KeyForm } from "./SecretRequestCard";

const TARGET = CREDENTIAL_TARGETS.geminiApiKey;

/** Saves the Gemini key to the store voice uses, then moves Gemini chat onto it. */
export function GeminiKeyEntry({ className, onSaved }: { className?: string; onSaved?: () => void }) {
  const { t } = useI18n();
  const { dispatch, refreshInstances } = useStore();
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const key = value.trim();
    if (saving || !key) return;
    setSaving(true);
    setError(null);
    try {
      dispatch({ type: "configStatus", config: await saveCredential("geminiApiKey", key) });
      const status: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ gemini: { chatAuth: "key" } }) });
      dispatch({ type: "configStatus", config: status });
      setValue("");
      await refreshInstances(true);
      onSaved?.();
    } catch (e) {
      setError(credentialErrorMessage(e, t));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div data-gemini-key="" className={className}>
      <KeyForm target="geminiApiKey" label={TARGET.label} placeholder={TARGET.placeholder} helpUrl={TARGET.helpUrl}
        value={value} onChange={setValue} saving={saving} submitLabel={t("secret.saveSecurely")} onSubmit={() => void save()} />
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    </div>
  );
}

/** Gemini on a key with none saved: the chat's key card, in place of the Google sign-in. */
export function GeminiKeyCard({ onSaved }: { onSaved?: () => void }) {
  return (
    <div className="w-full max-w-[520px] overflow-hidden rounded-2xl border border-hairline/50 bg-card shadow-sm">
      <div className="flex items-center gap-3 p-4">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-control text-ink">
          <KeyRound size={19} />
        </div>
        <span className="truncate text-[14px] font-semibold text-ink">{TARGET.label}</span>
      </div>
      <GeminiKeyEntry className="border-t border-hairline/40 bg-panel/40 px-4 py-3" onSaved={onSaved} />
    </div>
  );
}
