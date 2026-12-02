// A focused setup card shared by onboarding, the model picker, and runtime
// errors. The command has one inline copy action and one primary next step;
// unusable model lists stay out of the way until the engine is ready.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Download, ExternalLink, LogIn, TerminalSquare } from "lucide-react";
import { api, ENGINE_INSTALLED, useEngineLoginRefresh, type EngineInstall, type InstanceInfo } from "@/state/store";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-catalog";
import { accountReady } from "@/lib/accounts";
import { ConnectionError } from "@/lib/error-text";
import { trackFeature, trackOnboard } from "@/lib/usage-stats";
import { InstallTilesFold } from "./InstallTilesFold";

type Platform = "darwin" | "win32" | "linux";

function hostPlatform(): Platform {
  const platform = window.ogb?.platform;
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  const userAgent = navigator.userAgent;
  if (userAgent.includes("Mac")) return "darwin";
  if (userAgent.includes("Win")) return "win32";
  return "linux";
}

/** The install command for this machine, or null when the engine has none
 * here (a GUI download, or a POSIX-only installer viewed on Windows). */
export function installCommandFor(install: EngineInstall | undefined, host?: Platform): string | null {
  return install?.command?.[host ?? hostPlatform()] ?? null;
}

export const HOST_OS_NAME: Record<Platform, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

/** Installed but missing the cloud account session. */
export function needsSignIn(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state === "available" && instance.snapshot.authenticated === false;
}

// Claude and Codex report unknown when their auth check times out, so only a confirmed sign-in is ready.
const CONFIRMED_SIGN_IN = new Set(["claudeAgent", "codex"]);

export function engineReady(instance: Pick<InstanceInfo, "driverKind" | "snapshot" | "access">): boolean {
  const { state, authenticated } = instance.snapshot;
  return state === "available" && (instance.access === "custom"
    || (CONFIRMED_SIGN_IN.has(instance.driverKind) ? authenticated === true : authenticated !== false));
}

/** The first engine check has not answered yet. */
export function engineChecking(instance: Pick<InstanceInfo, "snapshot"> | undefined): boolean {
  return instance?.snapshot.state === "checking";
}

/** The agent CLI itself is absent. Local-model injection needs the CLI but
 * does not need its cloud account to be signed in. */
export function needsCli(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state !== "available";
}

/** Open a terminal with the install command, falling back to the clipboard.
 *
 * The `engine:open-terminal` invoke rejects when the packaged main has no
 * handler for it (or the handler throws) — without this the Install button
 * silently does nothing: no terminal, no copy, no feedback. A `false`
 * resolve trusts main's clipboard contract (it copies before reporting
 * failure); only a rejection re-copies here, since main may never have run.
 * A throwing `copy` propagates so the caller shows no false "copied". */
export async function openInstallTerminalOrCopy(
  command: string,
  opener: (() => Promise<boolean>) | undefined,
  copy: (text: string) => Promise<void>,
): Promise<"opened" | "copied"> {
  if (!opener) {
    await copy(command);
    return "copied";
  }
  let opened: boolean;
  try {
    opened = await opener();
  } catch {
    await copy(command);
    return "copied";
  }
  return opened ? "opened" : "copied";
}

export function installSignsIn(install: EngineInstall | undefined): boolean {
  return Boolean(install?.signInCommand && !/\bYOUR_[A-Z0-9_]+\b/.test(install.signInCommand));
}

export type EngineInstallResult = "running" | "opened" | "copied" | "installed" | "sign-in" | "failed";

/** A Mac installs inside Wink, with no window: its tile shows the progress and the answer comes when it ends. */
export function installsInWink(): boolean {
  return Boolean(window.ogb?.openEngineInstall) && window.ogb?.platform === "darwin";
}

// When an install inside Wink ends, the engine's own Sign In starts once, on whichever row shows it first.
const SIGN_IN_AFTER_INSTALL_MS = 2 * 60_000;
const signInsAfterInstall = new Map<string, number>();
const afterInstallListeners = new Set<() => void>();

function signInAfterInstall(instanceId: string) {
  signInsAfterInstall.set(instanceId, Date.now() + SIGN_IN_AFTER_INSTALL_MS);
  for (const listener of afterInstallListeners) listener();
}

function takeSignInAfterInstall(instanceId: string): boolean {
  const until = signInsAfterInstall.get(instanceId);
  signInsAfterInstall.delete(instanceId);
  return until !== undefined && until > Date.now();
}

export async function openEngineInstallOrCopy(instanceId: string, command: string, installOnly = false): Promise<EngineInstallResult> {
  if (window.ogb?.openEngineInstall) {
    try {
      const result = await (installOnly ? window.ogb.openEngineInstall(instanceId, true) : window.ogb.openEngineInstall(instanceId));
      if (result === "sign-in") signInAfterInstall(instanceId);
      if (result === "installed" || result === "sign-in") window.dispatchEvent(new Event(ENGINE_INSTALLED));
      return result;
    } catch (error) {
      // Older desktop builds expose the preload call without its main handler.
      if (!String(error).includes("No handler registered")) console.error("[engine-install] install failed:", error);
    }
  }
  return openInstallTerminalOrCopy(command, () => window.ogb!.openInstallTerminal!(command), (text) =>
    navigator.clipboard.writeText(text),
  );
}

/** What a failed turn should offer: install/sign-in or Retry. */
export function setupErrorAction(
  instance: InstanceInfo | undefined,
  signIn?: boolean,
): "cli" | "retry" {
  if (instance && needsCli(instance)) return "cli";
  if (instance && (needsSignIn(instance) || signIn)) return "cli";
  return "retry";
}

export function CommandRow({ command, actionLabel, signInInstanceId, installInstanceId, installOnly, signsIn, docsUrl, quiet = false }: { command: string; actionLabel: string; signInInstanceId?: string; installInstanceId?: string; installOnly?: boolean; signsIn?: boolean; docsUrl?: string; quiet?: boolean }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<EngineInstallResult | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const oneClickInstall = Boolean(installInstanceId && window.ogb?.openEngineInstall);
  const canOpen = Boolean(signInInstanceId ? window.ogb?.openEngineSignIn : (installInstanceId && window.ogb?.openEngineInstall) || window.ogb?.openInstallTerminal);
  const automaticSignIn = Boolean(signInInstanceId && !/\bYOUR_[A-Z0-9_]+\b/.test(command));

  const inWink = Boolean(installInstanceId) && installsInWink();
  const settle = (next: EngineInstallResult) => {
    setStatus(next);
    if (next !== "failed") window.setTimeout(() => setStatus(null), 2200);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopyFailed(false);
      settle("copied");
    } catch {
      if (installInstanceId && !canOpen) setCopyFailed(true);
      // The command remains selectable when clipboard access is blocked.
    }
  };

  const openTerminal = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (signInInstanceId) {
        try {
          settle(await window.ogb!.openEngineSignIn!(signInInstanceId));
        } catch {
          await copy();
        }
        return;
      }
      if (installInstanceId) {
        setStatus(null);
        settle(await openEngineInstallOrCopy(installInstanceId, command, installOnly));
        return;
      }
      settle(
        await openInstallTerminalOrCopy(command, () => window.ogb!.openInstallTerminal!(command), (text) =>
          navigator.clipboard.writeText(text),
        ),
      );
    } catch {
      if (installInstanceId) setCopyFailed(true);
      // Clipboard blocked too: the command stays selectable, and no false
      // "copied" is shown.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3">
      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-hairline/50 bg-app px-2.5 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary" title={command}>
          {command}
        </code>
        {canOpen && (
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={t("engine.copyCommand")}
            title={t("engine.copyCommand")}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-control hover:text-ink"
          >
            {status === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            {status === "copied" ? t("engine.copied") : t("native.copy")}
          </button>
        )}
      </div>

      {copyFailed && installInstanceId && docsUrl ? (
        <a href={docsUrl} target="_blank" rel="noreferrer"
          className={cn("mt-2 flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-semibold",
            quiet ? "bg-control text-ink hover:bg-raised-hover" : "whitespace-nowrap bg-accent text-accent-ink hover:brightness-110")}>
          <ExternalLink size={14} />{t("engines.install")}
        </a>
      ) : canOpen ? (
        <>
          <button
            type="button"
            onClick={() => void openTerminal()}
            disabled={busy}
            className={cn("mt-2 flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-semibold",
              quiet ? "bg-control text-ink hover:bg-raised-hover" : "whitespace-nowrap bg-accent text-accent-ink hover:brightness-110", "disabled:opacity-50")}
          >
            {status === "opened" || status === "running" ? <Check size={14} /> : inWink ? <Download size={14} /> : <TerminalSquare size={14} />}
            {status === "opened" || status === "running" ? t("engine.terminalOpened") : inWink ? busy ? t("engine.installing") : t("engines.install") : actionLabel}
          </button>
          <p aria-live="polite" className="mt-1.5 text-center text-[11px] text-ink-secondary/70">
            {inWink && busy ? t("engine.installWait")
              : status === "failed" ? t("engines.installFailed")
              : status === "installed" || status === "sign-in" ? null
              : status === "copied" ? t("engine.commandCopied")
              : status === "opened" ? t("engine.pasteAndEnter")
                : status === "running" && !signInInstanceId && !signsIn ? t("engine.installRunning")
                  : status === "running" || automaticSignIn ? t("engine.followSignIn") : !oneClickInstall ? t("engine.copiedWhenOpens") : null}
          </p>
          {inWink && <InstallTilesFold open={busy} />}
        </>
      ) : (
        <button
          type="button"
          onClick={() => void copy()}
          className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-control px-3 py-2 text-[12.5px] font-semibold text-ink hover:bg-raised-hover"
        >
          {status === "copied" ? <Check size={14} className="text-success" /> : <Copy size={14} />}
          {status === "copied" ? t("engine.commandCopied") : t("engine.copyCommand")}
        </button>
      )}
    </div>
  );
}

const DIDNT_FINISH: MessageKey = "engines.didntFinish";

function loginFailure(instance: InstanceInfo): MessageKey {
  return instance.loginError === "update_offline" ? "engines.updateOffline" : instance.loginError === "update_failed" ? "engines.updateFailed" : DIDNT_FINISH;
}

function refusal(error: unknown): MessageKey {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "account-busy" ? "engines.signInBusy" : code === "login-busy" ? "engines.signInOther"
    : code === "host-unknown" ? "engines.signInHostUnknown" : DIDNT_FINISH;
}

type SignInCapture = { url?: string; code?: string; inputGeneration?: number };

// A phone or another PC's window cannot finish a sign-in whose browser opened on the PC, so it offers Sign In instead.
const joinable = (instance: InstanceInfo) => instance.loginState === "pending" && !(instance.loginOpensBrowser && signsInElsewhere());

export function useEngineSignIn(instance: InstanceInfo, onUpdated?: (instance: InstanceInfo) => void) {
  const [current, setCurrent] = useState(instance);
  const [waiting, setWaiting] = useState(joinable(instance));
  const [failed, setFailed] = useState<MessageKey | false>(instance.loginState === "failed" && loginFailure(instance));
  const [capture, setCapture] = useState<SignInCapture>({});
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const cancelled = useRef(false);
  const [loginCode, setLoginCode] = useState("");
  const { device, computerOnly, deviceFlow } = engineSignInFlow(instance.install?.login);
  const connected = accountReady(current);
  // An install is asked for on the engine's base row; its sign-in belongs to the Main account, a copy when Main is one.
  const installKey = instance.accountMain && instance.accountOf ? instance.accountOf : instance.instanceId;
  const path = `/api/instances/${encodeURIComponent(instance.instanceId)}/sign-in`;
  // Shared rows never carry a sign-in's link, code or paste prompt: the server hands them only to the tab that started it.
  const loadCapture = () => {
    const request = generation.current;
    void api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in`).then(({ url, code, inputGeneration }: SignInCapture) => {
      if (request === generation.current && !cancelled.current) setCapture({ url, code, inputGeneration });
    }, () => {});
  };

  useEffect(() => { setLoginCode(""); }, [capture.inputGeneration]);

  useEffect(() => {
    setWaiting(joinable(instance));
    setFailed(instance.loginState === "failed" && loginFailure(instance));
    setCapture({});
    setBusy(false);
    cancelled.current = false;
    if (joinable(instance)) loadCapture();
    return () => { generation.current += 1; };
  }, [instance.instanceId]);
  useEffect(() => {
    setCurrent(instance);
    if (joinable(instance) && !cancelled.current && !waiting) {
      setWaiting(true);
      loadCapture();
    }
    if (accountReady(instance) || (instance.loginState === "pending" && !joinable(instance))) {
      setWaiting(false);
      setCapture({});
    }
  }, [instance]);

  useEngineLoginRefresh(waiting, (instances) => {
    if (cancelled.current) return;
    const next = instances.find((row) => row.instanceId === instance.instanceId);
    if (!next) return;
    setCurrent(next);
    if (joinable(next)) loadCapture();
    else setCapture({});
    onUpdated?.(next);
    if (accountReady(next)) { setWaiting(false); setFailed(false); }
    else if (!joinable(next)) { setWaiting(false); setFailed(next.loginState !== "pending" && next.loginState !== "cancelled" && loginFailure(next)); }
  });

  const start = async () => {
    if (waiting || busy) return;
    signInsAfterInstall.delete(installKey);
    trackOnboard("signin", instance.driverKind);
    trackFeature("engine.signin", { kind: instance.driverKind });
    const request = ++generation.current;
    cancelled.current = false;
    setWaiting(true);
    setFailed(false);
    setCapture({});
    let started = false;
    try {
      const result = await api(path, { method: "POST", body: JSON.stringify({ device }) });
      started = true;
      if (request !== generation.current) return;
      setCapture(result);
    } catch (error) {
      if (request !== generation.current) return;
      setWaiting(false);
      setFailed(started ? DIDNT_FINISH : refusal(error));
      // A refused start never cancels: the sign-in running there may be another surface's.
      if (started || error instanceof ConnectionError) void api(path, { method: "DELETE" }).catch(() => {});
    }
  };
  const cancel = async () => {
    if (busy) return;
    const request = ++generation.current;
    cancelled.current = true;
    setWaiting(false);
    setFailed(false);
    setCapture({});
    setBusy(true);
    try {
      await api(path, { method: "DELETE" });
      if (request !== generation.current) return;
      setWaiting(false);
      setCapture({});
    } catch (error) {
      // Another device's or tab's sign-in: this one can't answer it, but its own Sign In replaces it.
      if (request === generation.current && !(error instanceof Error && "code" in error && error.code === "sign-in-elsewhere")) setFailed(DIDNT_FINISH);
    }
    finally { if (request === generation.current) setBusy(false); }
  };
  const submitCode = async () => {
    if (busy || !capture.inputGeneration || !loginCode) return;
    const request = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      await api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in/code`, {
        method: "POST", body: JSON.stringify({ code: loginCode, generation: capture.inputGeneration }),
      });
      if (request === generation.current) setLoginCode("");
    } catch (error) {
      if (request !== generation.current) return;
      if (!(error instanceof Error && "code" in error && error.code === "sign-in-elsewhere")) setFailed(DIDNT_FINISH);
      else {
        cancelled.current = true;
        setWaiting(false);
        setCapture({});
        setLoginCode("");
      }
    }
    finally { if (request === generation.current) setBusy(false); }
  };
  const loading = !waiting && current.snapshot.authenticated === undefined && !current.snapshot.authChecked && !current.loginState;
  const [installEnded, setInstallEnded] = useState(0);
  useEffect(() => {
    const listener = () => setInstallEnded((count) => count + 1);
    afterInstallListeners.add(listener);
    return () => { afterInstallListeners.delete(listener); };
  }, []);
  // The install's one sign-in, as if Sign In was pressed: waits for the engine's check, and is dropped once it is signed in.
  useEffect(() => {
    if (!signInsAfterInstall.has(installKey)) return;
    if (connected) signInsAfterInstall.delete(installKey);
    else if (!loading && !computerOnly && !waiting && !busy && current.snapshot.state === "available" && takeSignInAfterInstall(installKey)) void start();
  }, [installEnded, installKey, current, connected, loading, computerOnly, waiting, busy]);
  return { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode };
}

export function EngineSignIn({ instance, onUpdated, buttonLabel, buttonClassName, forceSignIn = false, lineInTitle = false, row, note }: { instance: InstanceInfo; onUpdated?: (instance: InstanceInfo) => void; buttonLabel?: ReactNode; buttonClassName?: string; forceSignIn?: boolean; lineInTitle?: boolean; row?: (end: ReactNode) => ReactNode; note?: ReactNode }) {
  const { t } = useI18n();
  const { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode } = useEngineSignIn(instance, onUpdated);
  const connectedLine = <span className="text-[12px] text-ink-secondary">{t("connections.connected")}</span>;
  if (connected) return row ? row(connectedLine) : connectedLine;
  if (!forceSignIn && loading) return null;
  const computerLine = <span data-computer-only="" className="break-keep text-[12px] text-ink-secondary">{t("engines.signInFromComputer")}</span>;
  if (computerOnly) return row ? row(computerLine) : computerLine;
  // The card shows this line under its title while the code row is open.
  const browserLine = lineInTitle && waiting && !capture.code && Boolean(capture.inputGeneration);
  const openLink = capture.url && <a href={capture.url} target="_blank" rel="noreferrer" className={row ? "font-normal text-ink-secondary hover:text-ink hover:underline" : "text-ink underline"}>{deviceFlow ? t("engines.openLink") : t("engines.openAgain")}</a>;
  const cancelButton = <button type="button" onClick={() => void cancel()} disabled={busy} className={row ? "hover:underline disabled:opacity-50" : "text-ink underline disabled:opacity-50"}>{t("engines.cancel")}</button>;
  return (
    <div aria-live="polite" data-sign-in-open={waiting || failed ? "" : undefined} data-sign-in-code={browserLine ? "" : undefined} className={`flex min-w-0 flex-col gap-1.5 break-keep text-[12px] text-ink-secondary ${row ? "items-center" : "items-end"}`}>
      {waiting ? <>
        {row?.(<>{openLink}{cancelButton}</>)}
        {!browserLine && (!row || capture.code) && <span>{capture.code ? t("engines.enterCode") : t("engines.finishInBrowser")}</span>}
        {capture.code && <code className="select-all break-all font-mono text-[14px] text-ink">{capture.code}</code>}
        {capture.inputGeneration && <form className="flex max-w-full flex-wrap justify-end gap-2" onSubmit={(event) => { event.preventDefault(); void submitCode(); }}>
          <input type="password" value={loginCode} onInput={(event) => setLoginCode(event.currentTarget.value)}
            aria-label={t("accounts.loginCode")} placeholder={t("accounts.loginCode")} autoComplete="off" maxLength={4096}
            className="min-h-11 w-60 min-w-0 max-w-full rounded border border-hairline bg-control px-2 text-ink" />
          <button type="submit" disabled={busy || !loginCode} className="min-h-11 text-ink underline disabled:opacity-50">{t("accounts.submitCode")}</button>
        </form>}
        {!row && <div className="flex flex-wrap justify-end gap-3">
          {openLink}
          {cancelButton}
        </div>}
      </> : <button type="button" data-sign-in="" disabled={busy} onClick={() => void start()} className={buttonClassName ?? "rounded-lg bg-control px-3 py-2 font-medium text-ink hover:bg-raised-hover"}>{buttonLabel ?? t("engines.signIn")}</button>}
      {failed && <span>{t(failed)}</span>}
      {!waiting && note}
    </div>
  );
}

export function EngineSetup({
  instance,
  className,
  intent = "cloud",
  signIn = false,
}: {
  instance: InstanceInfo;
  className?: string;
  /** `inject` installs the CLI but deliberately skips cloud sign-in. */
  intent?: "cloud" | "inject";
  /** Force the sign-in card when the snapshot has no `authenticated` field. */
  signIn?: boolean;
}) {
  const { t } = useI18n();
  const install = instance.install;
  const installCommand = installCommandFor(install, instance.installHost);
  const signInCommand = install?.signInCommand;
  const signInOnly = intent === "cloud" && (needsSignIn(instance) || (signIn && !needsCli(instance)));
  const command = signInOnly ? signInCommand : installCommand;
  const oneClick = signInOnly && Boolean(install?.login || instance.driverKind === "antigravityAgent");
  const title = signInOnly
    ? t("engine.signInTo", { name: instance.displayName })
    : t("engine.installName", { name: instance.displayName });
  const description = oneClick
    ? t("engines.notSignedIn")
    : signInOnly
      ? t("engine.signInBody")
      : intent === "inject"
        ? t("engine.injectBody")
        : signInCommand ? t("engine.installBodySignIn") : t("engine.installBody");

  // Some engines are configured elsewhere (for example, a cloud computer
  // token) and intentionally have no install descriptor.
  if (!install) {
    return (
      <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
        <div className="text-[13px] font-semibold text-ink">{t("engine.notReady", { name: instance.displayName })}</div>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
          {instance.snapshot.reason ?? t("engine.notAvailable")}
        </p>
      </div>
    );
  }

  return (
    <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-inset text-ink-secondary">
          {signInOnly ? <LogIn size={14} /> : <Download size={14} />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-ink">{title}</div>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{description}</p>
        </div>
      </div>

      {oneClick ? (
        <div className="mt-3 flex justify-end"><EngineSignIn instance={instance} forceSignIn={signIn} /></div>
      ) : command ? (
        <CommandRow command={command} signInInstanceId={signInOnly ? instance.instanceId : undefined} installInstanceId={signInOnly ? undefined : instance.instanceId} installOnly={intent === "inject"} signsIn={intent !== "inject" && installSignsIn(install)} docsUrl={install.docsUrl} actionLabel={signInOnly ? t("engine.openSignIn") : t("engine.openInstall")} />
      ) : (
        <p className="mt-3 rounded-lg bg-inset px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
          {t("engine.noInstaller")}
        </p>
      )}

      {!signInOnly && install.needsNode && (installCommand?.includes("npm") ?? true) && !(window.ogb?.openEngineInstall && window.ogb.platform === "win32") && (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-secondary/70">
          {t("engine.needsNode")}
        </p>
      )}

      {install.docsUrl && (
        <a
          href={install.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-2.5 inline-flex items-center gap-1.5 text-[12px] font-medium text-accent hover:underline"
        >
          <ExternalLink size={12} /> {t("engine.viewGuide")}
        </a>
      )}
    </div>
  );
}
