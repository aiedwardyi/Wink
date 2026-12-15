import { useId, useRef, useState } from "react";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import type { useEngineSignIn } from "./EngineSetup";
import { ROW_BUTTON } from "./SettingsPrimitives";

export const SETUP_ACTION = cn(PRIMARY_BUTTON, "inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-[12.5px] font-semibold disabled:opacity-50");

type SignIn = ReturnType<typeof useEngineSignIn>;

export function SignInActions({ signIn }: { signIn: SignIn }) {
  const { t } = useI18n();
  const { capture, deviceFlow, cancel } = signIn;
  return <>
    {capture.url && <a href={capture.url} target="_blank" rel="noreferrer"
      className={deviceFlow && !capture.inputGeneration ? SETUP_ACTION : cn(ROW_BUTTON, "text-ink")}>
      {t(deviceFlow ? "engines.openLink" : "engines.openAgain")}
    </a>}
    <button type="button" className={ROW_BUTTON} onClick={() => void cancel()}>{t("engines.cancel")}</button>
  </>;
}

export function SignInStep({ signIn }: { signIn: SignIn }) {
  const { capture, submitCode } = signIn;
  if (capture.code) return <code className="select-all break-all rounded-lg bg-inset px-3 py-2 font-mono text-[15px] tracking-wide text-ink">{capture.code}</code>;
  if (!capture.inputGeneration) return null;
  return <ReturnCode key={capture.inputGeneration} onSubmit={submitCode} />;
}

function ReturnCode({ onSubmit }: { onSubmit: SignIn["submitCode"] }) {
  const { t } = useI18n();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [sending, setSending] = useState(false);
  return (
    <form className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-2 text-left" onSubmit={async (event) => {
      event.preventDefault();
      const field = input.current;
      const value = field?.value.trim();
      if (!field || !value || sending) return;
      setSending(true);
      try {
        if (await onSubmit(value)) field.value = "";
      } finally {
        setSending(false);
      }
    }}>
      <label className="w-full text-[12px] leading-relaxed text-ink-secondary" htmlFor={id}>{t("accounts.codeHelp")}</label>
      <input id={id} ref={input} type="password" disabled={sending} autoComplete="off" autoCapitalize="none" spellCheck={false}
        aria-label={t("accounts.loginCode")} placeholder={t("accounts.loginCode")} maxLength={4096}
        onInput={(event) => setFilled(Boolean(event.currentTarget.value.trim()))}
        className="h-9 w-60 min-w-0 max-w-full flex-[1_1_14rem] rounded-lg border border-hairline bg-control px-3 text-[13px] text-ink max-md:text-[16px] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-[16px]" />
      <button type="submit" disabled={sending || !filled} className={cn(SETUP_ACTION, "h-9 grow sm:grow-0 [@media(pointer:coarse)]:h-11")}>
        {t(sending ? "accounts.sendingCode" : "accounts.submitCode")}
      </button>
    </form>
  );
}
