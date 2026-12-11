import { useState } from "react";
import { OrbitMark } from "./OrbitMark";
import { useI18n } from "@/lib/i18n";
import { PRIMARY_BUTTON } from "@/lib/button-style";

const KEY = /^[a-f0-9]{64}$/;

/** The key from this PC's phone link, or the bare key; another PC's link gives none. */
function linkKey(value: string): string {
  try {
    const url = new URL(value);
    return url.host === location.host && url.pathname === "/remote" ? url.searchParams.get("key") ?? "" : "";
  } catch {
    return value;
  }
}

/** A PC browser without this PC's cookie signs in with the link from Settings → Devices, like the app's device window. */
export function PcLinkSignIn() {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [error, setError] = useState<"onboarding.linkInvalid" | "errors.request" | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const key = linkKey(value.trim());
    if (!KEY.test(key)) return setError("onboarding.linkInvalid");
    setBusy(true);
    setError(null);
    const url = `/remote?key=${key}`;
    const response = await fetch(url, { redirect: "manual" }).catch(() => null);
    setBusy(false);
    if (response?.status === 401) return setError("onboarding.linkInvalid");
    // Browser fetch hides the status of the sign-in redirect in manual mode.
    if (response?.ok || response?.status === 302 || response?.type === "opaqueredirect") location.assign(url);
    else setError("errors.request");
  };

  return (
    <form className="flex flex-col items-center px-8 py-9" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <OrbitMark size={56} shadow="tight" />
      <h1 id="onboarding-title" className="mt-5 text-[20px] font-semibold tracking-[-0.02em] text-ink">{t("onboarding.linkTitle")}</h1>
      <p className="mt-1.5 max-w-[420px] break-keep text-center text-[13.5px] leading-relaxed text-ink-secondary">
        {t("onboarding.linkBody")}
      </p>
      <input value={value} onInput={(event) => { setValue(event.currentTarget.value); setError(null); }}
        aria-label={t("onboarding.linkTitle")} aria-invalid={error === "onboarding.linkInvalid"} placeholder={`https://${location.host}/remote?key=...`}
        autoComplete="off" spellCheck={false}
        className="mt-6 h-10 w-full rounded-xl border border-hairline bg-control px-3.5 font-mono text-[13px] max-md:text-[16px] text-ink" />
      {error && <p role="alert" className="mt-2 w-full text-[12.5px] text-danger">{t(error)}</p>}
      <button type="submit" disabled={busy || !value.trim()}
        className={`mt-4 w-full rounded-xl py-2.5 text-[14px] font-semibold ${PRIMARY_BUTTON} disabled:cursor-not-allowed disabled:opacity-40`}>
        {t("onboarding.linkSubmit")}
      </button>
    </form>
  );
}
