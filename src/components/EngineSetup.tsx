// A focused setup card shared by onboarding, the model picker, and runtime
// errors. The command has one inline copy action and one primary next step;
// unusable model lists stay out of the way until the engine is ready.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, Copy, Download, ExternalLink, LogIn, TerminalSquare } from "lucide-react";
import { api, useEngineLoginRefresh, useStore, type EngineInstall, type InstanceInfo } from "@/state/store";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { INSTALL_TIMEOUT_MS, useEngineInstall } from "@/lib/use-engine-install";
import type { MessageKey } from "@/lib/i18n-catalog";
import { clientId } from "@/lib/api-request";
import { accountReady } from "@/lib/accounts";
import { ConnectionError } from "@/lib/error-text";
import { trackFeature, trackOnboard } from "@/lib/usage-stats";
import { hasEngineAccess, needsPaidPlan } from "../../shared/model-selection.ts";
import { codexNeedsAstraUpdate } from "../../shared/codex-astra";
import { SignInActions, SignInStep, SETUP_ACTION } from "./SignInStep";
import { EngineGuide, ENGINE_GUIDE_BUTTON, macInstallGuide } from "./EngineGuide";
import { InAppInstall, installsInApp, installInApp, useInstallsInApp } from "./InstallTilesFold";
import { ChatGuide, GUIDE_BUTTON } from "./ChatGuide";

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

/** Installed but missing a cloud account session that can answer. */
export function needsSignIn(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state === "available" && (instance.snapshot.authenticated === false || needsPaidPlan(instance.snapshot) || (instance.snapshot.authenticated === undefined && instance.loginState === "pending"));
}

export function engineReady(instance: Pick<InstanceInfo, "driverKind" | "snapshot" | "access" | "loginState">): boolean {
  const { state, authenticated } = instance.snapshot;
  return state === "available" && instance.loginState !== "pending" && !needsPaidPlan(instance.snapshot) && hasEngineAccess({ ...instance, authenticated });
}

/** The first engine check has not answered yet. */
export function engineChecking(instance: Pick<InstanceInfo, "snapshot"> | undefined): boolean {
  return instance?.snapshot.state === "checking";
}

/** Not usable yet: still checking, not answering, or not installed. */
export function engineOffline(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state !== "available";
}

/** Older snapshots can lack the flag and still need setup. */
export function needsCli(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.cliMissing ?? (instance?.snapshot.state === "unavailable" && Boolean(instance.install));
}

export type EngineBadge = "checking" | "not-installed" | "unavailable" | "sign-in" | "ready";

export function engineBadge(instance: InstanceInfo): EngineBadge {
  if (engineChecking(instance)) return "checking";
  if (needsCli(instance)) return "not-installed";
  if (engineOffline(instance)) return "unavailable";
  return needsSignIn(instance) ? "sign-in" : "ready";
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

/** Whether the install window goes on to sign in; on Windows an engine with an in-app sign-in leaves that to Wink. */
export function installSignsIn(install: EngineInstall | undefined): boolean {
  if (install?.login && window.ogb?.platform === "win32") return false;
  return Boolean(install?.signInCommand && !/\bYOUR_[A-Z0-9_]+\b/.test(install.signInCommand));
}

export function guidedInstall(instance: InstanceInfo) {
  return Boolean(window.ogb?.platform === "win32" && window.ogb.openEngineInstall && instance.install?.login);
}

type InstallStatus = "running" | "opened" | "copied";

let pasteOwner: string | undefined;
let clipboardQueue = Promise.resolve();
const pasteListeners = new Set<() => void>();
const subscribeToPaste = (listener: () => void) => {
  pasteListeners.add(listener);
  return () => { pasteListeners.delete(listener); };
};
const getPasteOwner = () => pasteOwner;
function setPasteOwner(owner: string | undefined) {
  if (pasteOwner === owner) return;
  pasteOwner = owner;
  for (const listener of pasteListeners) listener();
}

export function useInstallPasteOwner() {
  return useSyncExternalStore(subscribeToPaste, getPasteOwner, () => undefined);
}

// Install fallbacks can write in the main process before Terminal activation
// settles. Serialize them with manual copies so guidance follows write order.
function withInstallClipboard<T extends InstallStatus>(owner: string, action: () => Promise<T>): Promise<T> {
  const result = clipboardQueue.then(async () => {
    const previous = pasteOwner;
    setPasteOwner(undefined);
    const status = await action();
    setPasteOwner(status === "running" ? previous : owner);
    return status;
  });
  clipboardQueue = result.then(() => {}, () => {});
  return result;
}

export function openEngineInstallOrCopy(instanceId: string, command: string, installOnly = false, owner?: string): Promise<InstallStatus> {
  const open = () => openEngineInstall(instanceId, command, installOnly);
  return owner && window.ogb?.platform === "darwin" ? withInstallClipboard(owner, open) : open();
}

async function openEngineInstall(instanceId: string, command: string, installOnly: boolean): Promise<InstallStatus> {
  if (window.ogb?.openEngineInstall) {
    try {
      const status = await (installOnly ? window.ogb.openEngineInstall(instanceId, true) : window.ogb.openEngineInstall(instanceId, undefined, clientId()));
      if (status === "failed") throw new Error("Install failed");
      if (status === "installed") return "running";
      if (status !== "manual") return status;
    } catch (error) {
      // Older desktop builds expose the preload call without its main handler.
      if (!String(error).includes("No handler registered")) {
        if (window.ogb.platform === "darwin") throw error;
        console.error("[engine-install] install failed:", error);
      }
    }
  }
  return openInstallTerminalOrCopy(command, () => window.ogb!.openInstallTerminal!(command), (text) =>
    navigator.clipboard.writeText(text),
  );
}

const astraCliReady = (row: InstanceInfo) => row.snapshot.state === "available" &&
  Boolean(row.snapshot.version) && !codexNeedsAstraUpdate(row.snapshot.version);

export function CodexAstraUpdateNotice({ instanceId }: { instanceId?: string }) {
  const { state, refreshInstances } = useStore();
  const { t } = useI18n();
  const instance = state.instances.find((row) => row.instanceId === instanceId);
  const command = installCommandFor(instance?.install, instance?.installHost);
  const pasteId = useId();
  const pasteOwner = useInstallPasteOwner();
  const [lastStatus, setStatus] = useState<InstallStatus | null>(null);
  const busy = useRef(false);
  const phase = useInstallsInApp().get(instance?.accountOf ?? instanceId ?? "");
  const ready = instance !== undefined && astraCliReady(instance);
  const { attempts, begin, fail } = useEngineInstall(state.instances, () => refreshInstances(true), lastStatus !== null, astraCliReady);

  async function update() {
    if (!instance || !command || busy.current) return;
    if (installsInApp()) return installInApp(instance.accountOf ?? instance.instanceId, true);
    busy.current = true;
    try {
      begin(instance.instanceId);
      setStatus(await openEngineInstallOrCopy(instance.accountOf ?? instance.instanceId, command, true, pasteId));
    } catch {
      fail(instance.instanceId);
    } finally {
      busy.current = false;
    }
  }

  const failed = phase === "failed" || instance && attempts[instance.instanceId]?.failed;
  const mac = window.ogb?.platform === "darwin";
  const status = failed || (mac && lastStatus !== "running" && pasteOwner !== pasteId) ? null : lastStatus;
  const pasteHelp = mac && instance && command && (status === "opened" || status === "copied")
    ? macInstallGuide(t, instance.displayName, status, command).help : undefined;
  const button = !ready && command;
  const line = ready && instance && engineReady(instance) ? <><Check size={12} className="shrink-0 text-success" />{t("chat.engineReady", { name: instance.displayName })}</>
    : failed ? t("engines.didntFinish") : null;
  return (
    <ChatGuide text={t("chat.codexAstraUpdate")}>
      {(button || line) && (
        <div aria-live="polite" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-secondary">
          {button && (
            <button type="button" className={GUIDE_BUTTON} title={pasteHelp} disabled={phase === "running" || Boolean(status)} onClick={() => void update()}>
              <Download size={12} />{phase === "running" ? t("engines.installing") : status === "copied" ? t("engine.commandCopied") : status ? t("engine.terminalOpened") : t("chat.codexAstraUpdateAction")}
            </button>
          )}
          {line && <span className="flex items-center gap-1.5">{line}</span>}
        </div>
      )}
    </ChatGuide>
  );
}

/** What a failed turn should offer: install/sign-in or Retry. */
export function setupErrorAction(
  instance: InstanceInfo | undefined,
  signIn?: boolean,
): "cli" | "retry" {
  if (instance && engineOffline(instance)) return needsCli(instance) ? "cli" : "retry";
  // Gemini's driver publishes each turn's sign-in answer, so a Gemini sign-in error on an engine that reads signed in by now is ready to retry.
  if (instance && (needsSignIn(instance) || (signIn && !(instance.driverKind === "antigravityAgent" && accountReady(instance))))) return "cli";
  return "retry";
}

function CommandRow({ command, actionLabel, signInInstanceId, installInstanceId, instance, installOnly, signsIn, docsUrl, copyOnly, quiet = false, showMacInstallNote = true }: { command: string; actionLabel: string; signInInstanceId?: string; installInstanceId?: string; instance: InstanceInfo; installOnly?: boolean; signsIn?: boolean; docsUrl?: string; copyOnly?: boolean; quiet?: boolean; showMacInstallNote?: boolean }) {
  const { t } = useI18n();
  const pasteId = useId();
  const pasteOwner = useInstallPasteOwner();
  const [status, setStatus] = useState<InstallStatus | "retry" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const oneClickInstall = Boolean(installInstanceId && window.ogb?.openEngineInstall);
  const macInstall = oneClickInstall && window.ogb?.platform === "darwin";
  const guided = installInstanceId && !installOnly && guidedInstall(instance);
  const installing = Boolean(guided && status === "running");
  const canOpen = Boolean(signInInstanceId ? window.ogb?.openEngineSignIn : (installInstanceId && window.ogb?.openEngineInstall) || window.ogb?.openInstallTerminal);
  const automaticSignIn = Boolean(signInInstanceId && !/\bYOUR_[A-Z0-9_]+\b/.test(command));

  useEffect(() => {
    if (!status || status === "retry") return;
    const running = status === "running" && (macInstall || installing);
    if (macInstall && !running) return;
    const timer = setTimeout(() => setStatus(running ? "retry" : null), running ? INSTALL_TIMEOUT_MS : 2200);
    return () => clearTimeout(timer);
  }, [macInstall, installing, status]);

  const copy = async () => {
    try {
      const write = async () => { await navigator.clipboard.writeText(command); return "copied" as const; };
      await (macInstall ? withInstallClipboard(pasteId, write) : write());
      setCopyFailed(false);
      setStatus("copied");
    } catch {
      if (macInstall || (installInstanceId && !canOpen)) setCopyFailed(true);
      // The command remains selectable when clipboard access is blocked.
    }
  };

  const openTerminal = async () => {
    if (busy || installing) return;
    setBusy(true);
    if (macInstall) { setStatus(null); setCopyFailed(false); }
    try {
      if (signInInstanceId) {
        try {
          setStatus(await window.ogb!.openEngineSignIn!(signInInstanceId));
        } catch {
          await copy();
        }
        return;
      }
      if (installInstanceId) {
        setStatus(await openEngineInstallOrCopy(installInstanceId, command, installOnly, pasteId));
        return;
      }
      setStatus(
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

  if (macInstall) {
    const ownedStatus = status === "running" || status === "retry" || pasteOwner === pasteId ? status : null;
    const phase = busy ? "running" : copyFailed ? "failed" : ownedStatus;
    const guide = macInstallGuide(t, instance.displayName, phase, command);
    return <EngineGuide driverKind={instance.driverKind} {...guide} help={phase || showMacInstallNote ? guide.help : undefined} command={command}>
      <div className="flex flex-col items-end gap-1.5">
        <button type="button" disabled={busy} onClick={() => void openTerminal()} className={ENGINE_GUIDE_BUTTON}>
          {t(phase === "running" ? "engineConnect.openAgain" : phase ? "engineConnect.tryAgain" : "engines.install")}
        </button>
        <button type="button" disabled={phase === "running"} onClick={() => void copy()} aria-label={t("engine.copyCommand")}
          className="flex items-center gap-1 text-[11.5px] font-medium text-ink-secondary hover:text-ink">
          <Copy size={12} />{t("native.copy")}
        </button>
      </div>
    </EngineGuide>;
  }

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
            disabled={installing || Boolean(guided && busy)}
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
      ) : copyOnly ? null : canOpen ? (
        <>
          <button
            type="button"
            onClick={() => void openTerminal()}
            disabled={busy || installing}
            className={cn("mt-2 flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-semibold",
              quiet ? "bg-control text-ink hover:bg-raised-hover" : "whitespace-nowrap bg-accent text-accent-ink hover:brightness-110", "disabled:opacity-50")}
          >
            {installing ? t("engines.installing") : status === "retry" ? t("engineConnect.tryAgain")
              : status === "opened" || status === "running" ? <><Check size={14} />{t("engine.terminalOpened")}</>
                : <><TerminalSquare size={14} />{actionLabel}</>}
          </button>
          <p aria-live="polite" className="mt-1.5 text-center text-[11px] text-ink-secondary/70">
            {status === "copied" ? t("engine.commandCopied")
              : status === "opened" ? t("engine.pasteAndEnter")
                : status === "running" && !signInInstanceId && !signsIn ? t("engine.installRunning")
                  : status === "running" || automaticSignIn ? t("engine.followSignIn") : !oneClickInstall ? t("engine.copiedWhenOpens") : null}
          </p>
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
  if (instance.loginError === "device_cap") return "engines.deviceLimit";
  if (instance.loginError === "update_offline") return "engines.updateOffline";
  if (instance.loginError === "update_failed") return "engines.updateFailed";
  return DIDNT_FINISH;
}

function refusal(error: unknown): MessageKey {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "account-busy" ? "engines.signInBusy" : code === "login-busy" ? "engines.signInOther"
    : code === "host-unknown" ? "engines.signInHostUnknown" : DIDNT_FINISH;
}

type SignInCapture = { url?: string; code?: string; inputGeneration?: number; phase?: "starting" | "verifying" };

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
  const submitting = useRef(false);
  const reading = useRef<number | null>(null);
  const { device, computerOnly, deviceFlow } = engineSignInFlow(instance.install?.login);
  const planRequired = needsPaidPlan(current.snapshot);
  const connected = current.loginState !== "pending" && accountReady(current) && !planRequired;
  const path = `/api/instances/${encodeURIComponent(instance.instanceId)}/sign-in`;
  // Shared rows never carry a sign-in's link, code or paste prompt: the server hands them only to the tab that started it.
  const loadCapture = () => {
    const request = generation.current;
    if (submitting.current || reading.current === request) return;
    reading.current = request;
    void api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in`).then(({ url, code, inputGeneration }: SignInCapture) => {
      if (request !== generation.current || cancelled.current) return;
      setCapture((previous) => previous.phase === "verifying" && !code && !inputGeneration ? previous : { url, code, inputGeneration });
    }, () => {}).finally(() => {
      if (reading.current === request) reading.current = null;
    });
  };

  useEffect(() => {
    setWaiting(joinable(instance));
    setFailed(instance.loginState === "failed" && loginFailure(instance));
    setCapture({});
    setBusy(false);
    cancelled.current = false;
    submitting.current = false;
    if (joinable(instance)) loadCapture();
    return () => { generation.current += 1; };
  }, [instance.instanceId]);
  useEffect(() => {
    setCurrent(instance);
    if (joinable(instance) && !cancelled.current && !waiting) {
      setWaiting(true);
      loadCapture();
    }
    if (waiting && (instance.loginState === "pending" ? !joinable(instance) : accountReady(instance))) {
      generation.current += 1;
      submitting.current = false;
      setWaiting(false);
      setCapture({});
    }
  }, [instance]);

  useEngineLoginRefresh(waiting && capture.phase !== "starting", (instances) => {
    if (cancelled.current) return;
    const next = instances.find((row) => row.instanceId === instance.instanceId);
    if (!next) return;
    setCurrent(next);
    if (joinable(next) && !accountReady(next)) loadCapture();
    else {
      generation.current += 1;
      submitting.current = false;
      setCapture({});
    }
    onUpdated?.(next);
    if (next.loginState !== "pending" && accountReady(next)) { setWaiting(false); setFailed(false); }
    else if (!joinable(next) && next.snapshot.state !== "checking") { setWaiting(false); setFailed(next.loginState !== "pending" && next.loginState !== "cancelled" && loginFailure(next)); }
  });

  const start = async () => {
    if (waiting || busy) return;
    trackOnboard("signin", instance.driverKind);
    trackFeature("engine.signin", { kind: instance.driverKind });
    const request = ++generation.current;
    cancelled.current = false;
    setWaiting(true);
    setFailed(false);
    setCapture({ phase: "starting" });
    let started = false;
    try {
      const result = await api(path, { method: "POST", body: JSON.stringify({ device }) });
      started = true;
      if (request !== generation.current) return;
      setCapture(result);
    } catch (error) {
      if (request !== generation.current) return;
      setWaiting(false);
      setCapture({});
      setFailed(started ? DIDNT_FINISH : refusal(error));
      // A refused start never cancels: the sign-in running there may be another surface's.
      if (started || error instanceof ConnectionError) void api(path, { method: "DELETE" }).catch(() => {});
    }
  };
  const cancel = async () => {
    if (busy) return;
    const request = ++generation.current;
    cancelled.current = true;
    submitting.current = false;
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
  const submitCode = async (code: string) => {
    if (!waiting || submitting.current || !capture.inputGeneration || capture.code || !code) return false;
    // Retire reads issued before this submission, including a slow start response.
    const request = ++generation.current;
    submitting.current = true;
    setFailed(false);
    try {
      await api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in/code`, {
        method: "POST", body: JSON.stringify({ code, generation: capture.inputGeneration }),
      });
      if (request !== generation.current) return false;
      setCapture({ phase: "verifying" });
      return true;
    } catch (error) {
      if (request !== generation.current) return false;
      if (error instanceof Error && "code" in error && error.code === "sign-in-elsewhere") {
        cancelled.current = true;
        setWaiting(false);
        setCapture({});
      } else if (error instanceof Error && "status" in error && error.status === 409) {
        // The CLI has stopped accepting this prompt. Wait for the account check.
        setCapture({ phase: "verifying" });
      } else setFailed("accounts.codeFailed");
      return false;
    } finally {
      if (request === generation.current) submitting.current = false;
    }
  };
  const loading = !waiting && current.snapshot.authenticated === undefined && !current.snapshot.authChecked && !current.loginState;
  const instruction: MessageKey = capture.phase === "starting" ? "engines.checking" : capture.phase === "verifying" ? "accounts.verifying"
    : capture.code ? "engines.enterCode" : "engines.finishInBrowser";
  return { connected, planRequired, loading, computerOnly, deviceFlow, waiting, failed, capture, instruction, busy, start, cancel, submitCode };
}

export function EngineSignIn({ instance, onUpdated, buttonLabel, buttonClassName, forceSignIn = false, lineInTitle = false, row, note }: { instance: InstanceInfo; onUpdated?: (instance: InstanceInfo) => void; buttonLabel?: ReactNode; buttonClassName?: string; forceSignIn?: boolean; lineInTitle?: boolean; row?: (end: ReactNode) => ReactNode; note?: ReactNode }) {
  const { t } = useI18n();
  const signIn = useEngineSignIn(instance, onUpdated);
  const { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, start } = signIn;
  const connectedLine = <span className="text-[12px] text-ink-secondary">{t("connections.connected")}</span>;
  if (connected) return row ? row(connectedLine) : connectedLine;
  if (!forceSignIn && loading) return null;
  const computerLine = <span data-computer-only="" className="break-keep text-[12px] text-ink-secondary">{t("engines.signInFromComputer")}</span>;
  if (computerOnly) return row ? row(computerLine) : computerLine;
  // The card shows this line under its title while the code row is open.
  const browserLine = lineInTitle && waiting && !capture.code && Boolean(capture.inputGeneration);
  const actions = <SignInActions signIn={signIn} />;
  const opened = row && !deviceFlow && signIn.instruction === "engines.finishInBrowser";
  return (
    <div aria-live="polite" data-sign-in-open={waiting || failed ? "" : undefined} data-sign-in-code={browserLine ? "" : undefined} className={`flex min-w-0 flex-col gap-1.5 break-keep text-[12px] text-ink-secondary ${row ? "items-center" : "items-end"}`}>
      {waiting ? <>
        {row?.(actions)}
        {!browserLine && <span className={row ? "self-start font-medium text-ink" : undefined}>{t(opened ? "engines.finishInOpenedBrowser" : signIn.instruction)}</span>}
        <SignInStep key={instance.instanceId} signIn={signIn} />
        {!row && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}
      </> : <button type="button" data-sign-in="" disabled={busy} onClick={() => void start()} className={buttonClassName ?? SETUP_ACTION}>{buttonLabel ?? t("engines.signIn")}</button>}
      {failed && <span role="alert" className="text-danger">{t(failed)}</span>}
      {!waiting && (row && signIn.planRequired ? <span role="status">{t("engines.claudePaidPlan")}</span> : note)}
    </div>
  );
}

export function EngineSetup({
  instance,
  className,
  intent = "cloud",
  signIn = false,
  showMacInstallNote = true,
  copyOnly = false,
}: {
  instance: InstanceInfo;
  className?: string;
  /** `inject` installs the CLI but deliberately skips cloud sign-in. */
  intent?: "cloud" | "inject";
  /** Force the sign-in card when the snapshot has no `authenticated` field. */
  signIn?: boolean;
  showMacInstallNote?: boolean;
  copyOnly?: boolean;
}) {
  const { t } = useI18n();
  const install = instance.install;
  const installCommand = installCommandFor(install, instance.installHost);
  const signInCommand = install?.signInCommand;
  const signInOnly = intent === "cloud" && (needsSignIn(instance) || (signIn && !needsCli(instance)));
  const command = signInOnly ? signInCommand : installCommand;
  const macInstall = Boolean(command && !signInOnly && window.ogb?.platform === "darwin" && window.ogb.openEngineInstall);
  const phase = useInstallsInApp().get(instance.accountOf ?? instance.instanceId);
  if (installsInApp() && installCommand && (!signInOnly || phase === "running")) {
    return <div className={className}><InAppInstall instance={instance} command={installCommand} installOnly={intent === "inject"} tiles={showMacInstallNote} /></div>;
  }
  const oneClick = signInOnly && Boolean(install?.login || instance.driverKind === "antigravityAgent");
  const title = signInOnly
    ? t("engine.signInTo", { name: instance.displayName })
    : t("engine.installName", { name: instance.displayName });
  const description = oneClick
    ? t(needsPaidPlan(instance.snapshot) ? "engines.claudePaidPlan" : "engines.notSignedIn")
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
    <div className={cn(!macInstall && "rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      {!macInstall && <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-inset text-ink-secondary">
          {signInOnly ? <LogIn size={14} /> : <Download size={14} />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-ink">{title}</div>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{description}</p>
        </div>
      </div>}

      {oneClick ? (
        <div className="mt-3 flex justify-end"><EngineSignIn instance={instance} forceSignIn={signIn} /></div>
      ) : command ? (
        <CommandRow command={command} copyOnly={copyOnly} signInInstanceId={signInOnly ? instance.instanceId : undefined} installInstanceId={signInOnly ? undefined : instance.instanceId} instance={instance} installOnly={intent === "inject"} signsIn={intent !== "inject" && installSignsIn(install)} docsUrl={install.docsUrl} actionLabel={signInOnly ? t("engine.openSignIn") : t("engine.openInstall")} showMacInstallNote={showMacInstallNote} />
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
