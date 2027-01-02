import type { ReactNode } from "react";
import { Check, X } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { cn } from "@/lib/cn";
import { cancelFirstInstall, cancelling, startGitInstall } from "@/lib/first-install";
import { useI18n } from "@/lib/i18n";
import type { FirstInstall } from "../../shared/provider-update";
import { UPDATE_REASONS, UpdateBar } from "./AiUpdates";
import { OrbitMark } from "./OrbitRing";
import { ProviderBrandMark } from "./ProviderIcons";

type InstallState = "idle" | "working" | "done" | "failed";
export const INSTALL_ROW = "relative flex w-full items-center gap-3 overflow-hidden rounded-lg border border-hairline/60 px-3 py-2 text-left text-[13px] font-medium text-ink";

function InstallFace({ kind, state }: { kind: string; state: InstallState }) {
  const icon = <span className={cn("flex size-8 items-center justify-center rounded-full", state === "done" ? "bg-panel" : "bg-control")}><ProviderBrandMark driverKind={kind} size={18} /></span>;
  const badge = "absolute -bottom-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full ring-2";
  return (
    <span aria-hidden="true" className="relative flex shrink-0 rounded-full">
      {state === "working" ? <OrbitMark>{icon}</OrbitMark> : icon}
      {state === "done" && <span className={cn(badge, "bg-success text-panel ring-accent")}><Check size={9} strokeWidth={3.5} /></span>}
      {state === "failed" && <span className={cn(badge, "bg-danger text-panel ring-panel")}><X size={9} strokeWidth={3.5} /></span>}
    </span>
  );
}

export function InstallRowText({ kind, state, title, line, end }: { kind: string; state: InstallState; title: string; line: string; end?: string }) {
  return <>
    <InstallFace kind={kind} state={state} />
    <span key={state} role={state === "working" ? "status" : undefined} className="min-w-0 flex-1 animate-fade-in">
      <span className="block truncate leading-[18px]">{title}</span>
      <span className={cn("block text-[12px] font-normal leading-[16px]", state !== "working" && "truncate", state === "done" ? "opacity-90" : state === "failed" ? "text-danger" : "text-ink-secondary")}>{line}</span>
    </span>
    {end && <span className={cn("shrink-0 text-[12.5px] font-semibold tabular-nums", state === "idle" && "text-accent", state === "failed" && "rounded-md bg-accent px-2.5 py-1.5 text-accent-ink")}>{end}</span>}
  </>;
}

const Below = ({ children }: { children: ReactNode }) => <p role="status" className="mt-2 animate-fade-in text-center text-[12px] text-ink-secondary">{children}</p>;

/** An AI being installed, or why it wasn't: the same row in the first setup, Settings and the model picker. */
export function InstallRow({ instance, run, git, onTryAgain }: { instance: InstanceInfo; run: FirstInstall; git?: FirstInstall; onTryAgain: () => void }) {
  const { t } = useI18n();
  const { driverKind, displayName: name } = instance;
  if (run.status === "installing") return (
    <div data-one-press="" className={INSTALL_ROW}>
      <InstallRowText kind={driverKind} state="working" title={t("engineConnect.installing", { name })}
        line={t(git?.status === "installing" ? "engineConnect.takesWithGit" : "engineConnect.takes", { name })} end={run.percent === undefined ? undefined : `${run.percent}%`} />
      <button type="button" disabled={cancelling(driverKind)} onClick={() => void cancelFirstInstall(instance)}
        className="shrink-0 text-[12.5px] font-semibold text-accent hover:underline disabled:opacity-50">{t("engines.cancel")}</button>
      <span className="absolute inset-x-0 bottom-0 [&>div]:mt-0 [&>div]:h-[3px] [&>div]:rounded-none"><UpdateBar percent={run.percent} full={run.stage === "install"} /></span>
    </div>
  );
  const next = run.reason === "offline" ? "engineConnect.goOnline" : run.reason === "space" ? "engineConnect.freeSpace" : undefined;
  return <>
    <button type="button" data-one-press="" onClick={onTryAgain} className={cn(INSTALL_ROW, "border-danger/45 bg-danger/8 hover:bg-danger/12")}>
      <InstallRowText kind={driverKind} state="failed" title={name} line={t(run.reason ? UPDATE_REASONS[run.reason] : "engineConnect.notFinished")} end={t("engineConnect.tryAgain")} />
    </button>
    {next && <Below>{t(next)}</Below>}
  </>;
}

/** Git, once the AI it came with is there: still installing, or not installed. */
export function GitLine({ name, git }: { name: string; git: FirstInstall }) {
  const { t } = useI18n();
  if (git.status === "installing") return <Below>{t("engineConnect.gitGoesOn")}</Below>;
  if (git.status !== "failed") return null;
  return <Below>{git.reason && `${t(UPDATE_REASONS[git.reason])} `}{t("engineConnect.gitFailed", { name })}{" "}
    <button type="button" onClick={() => void startGitInstall()} className="font-semibold text-accent underline-offset-2 hover:underline">{t("engineConnect.tryAgain")}</button></Below>;
}
