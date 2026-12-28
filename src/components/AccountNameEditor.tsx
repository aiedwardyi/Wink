import { useId } from "react";
import { fetchResponse, responseBody } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { holdReload } from "@/lib/reload-hold";
import { useSavedField } from "@/lib/saved-field";
import { ROW_BUTTON } from "./SettingsPrimitives";

const ERRORS = {
  "too-long": "accounts.name.tooLong",
  "invalid-character": "accounts.name.invalidCharacter",
  taken: "accounts.name.taken",
  reserved: "accounts.name.reserved",
  "unknown-account": "accounts.name.unknownAccount",
} as const;

export type SavedAccountName = { id: string; number: number; nickname: string | null; name: string };

export function AccountNameEditor({ id, nickname, onSaved, onClose, inline = false }: {
  id: string;
  nickname: string | null;
  onSaved: (account: SavedAccountName) => void;
  onClose: () => void;
  inline?: boolean;
}) {
  const { t } = useI18n();
  const field = useId();
  const { draft, change, saving, save, error, setError } = useSavedField(`account:${id}`);
  const value = draft ?? nickname ?? "";
  const cancel = () => { change(null); onClose(); };
  const submit = () => save(async () => {
    const response = await fetchResponse(`/api/accounts/${encodeURIComponent(id)}/name`, {
      method: "POST", body: JSON.stringify({ nickname: value.trim() || null }),
    }).catch(() => { throw new Error(t("accounts.name.failed")); });
    const body = await responseBody(response).catch(() => { throw new Error(t("accounts.name.failed")); });
    if (!response.ok || !body) {
      const code = Object.entries(ERRORS).find(([key]) => key === body?.code)?.[1] ?? "accounts.name.failed";
      throw new Error(t(code));
    }
    onSaved(body);
  }, onClose).catch((cause) => setError(cause instanceof Error ? cause.message : t("accounts.name.failed")));
  return (
    <form data-account-name-editor="" className={inline ? "account-name-inline" : "flex min-w-0 flex-col gap-2 py-2"} onSubmit={(event) => { event.preventDefault(); void holdReload(submit()); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
      <label htmlFor={field} className={inline ? "sr-only" : undefined}>{t("accounts.name.nickname")}</label>
      <input id={field} autoFocus value={value} onInput={(event) => change(event.currentTarget.value)} autoComplete="off" spellCheck={false}
        aria-describedby={error ? `${field}-error` : undefined} aria-invalid={Boolean(error)}
        className={cn("min-w-0 rounded-[3px] border border-hairline bg-control px-2 text-[13px] text-ink", inline ? "h-6 w-[18ch] max-w-full" : "h-9 [@media(pointer:coarse)]:h-11")} />
      {error && <span id={`${field}-error`} role="alert" className="text-danger">{error}</span>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={cancel} className={ROW_BUTTON}>{t("accounts.name.cancel")}</button>
        <button type="submit" disabled={saving} className={ROW_BUTTON}>{t("accounts.name.save")}</button>
      </div>
    </form>
  );
}
