// A focused setup card shared by onboarding, the model picker, and runtime
// errors. The command has one inline copy action and one primary next step;
// unusable model lists stay out of the way until the engine is ready.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Download, ExternalLink, LogIn, TerminalSquare } from "lucide-react";
import { api, ENGINE_INSTALLED, useEngineLoginRefresh, useStore, type EngineInstall, type InstanceInfo } from "@/state/store";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-catalog";
import { accountReady, usageAccount } from "@/lib/accounts";
import { ConnectionError } from "@/lib/error-text";
import { trackFeature, trackOnboard } from "@/lib/usage-stats";
import { InstallTilesFold } from "./InstallTilesFold";
import { ProviderBrandMark } from "./ProviderIcons";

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

// Claude, Codex and Gemini report unknown when their auth check cannot tell, so only a confirmed sign-in is ready.
const CONFIRMED_SIGN_IN = new Set(["claudeAgent", "codex", "antigravityAgent"]);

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

function notifyAfterInstall() {
  for (const listener of afterInstallListeners) listener();
}

function onAfterInstall(listener: () => void) {
  afterInstallListeners.add(listener);
  return () => { afterInstallListeners.delete(listener); };
}

function signInAfterInstall(instanceId: string) {
  signInsAfterInstall.set(instanceId, Date.now() + SIGN_IN_AFTER_INSTALL_MS);
  notifyAfterInstall();
}

function clearSignInAfterInstall(instanceId: string) {
  if (signInsAfterInstall.delete(instanceId)) notifyAfterInstall();
}

function liveSignInsAfterInstall(): string[] {
  const now = Date.now();
  const live: string[] = [];
  for (const [id, until] of signInsAfterInstall) {
    if (until > now) live.push(id);
    else signInsAfterInstall.delete(id);
  }
  return live;
}

function takeSignInAfterInstall(instanceId: string): boolean {
  const until = signInsAfterInstall.get(instanceId);
  signInsAfterInstall.delete(instanceId);
  return until !== undefined && until > Date.now();
}

// Account copies are hidden on base rows, so a base row signs in its Main account, on that account's own status.
export function signInAccountFor(instances: InstanceInfo[], instance: InstanceInfo): InstanceInfo {
  const main = usageAccount(instances, instance.instanceId);
  const account = main && main.instanceId !== instance.instanceId ? { ...main, install: instance.install } : instance;
  return { ...account, accountOf: instance.accountOf ?? instance.instanceId, accountMain: true };
}

// Installs inside Wink that have not ended, per engine. Several surfaces can wait on the same install, and a
// Sign In pressed while it runs is that install's one sign-in, so its end must not start another.
const installsRunning = new Map<string, { count: number; signedIn: boolean }>();
let installingIds: ReadonlySet<string> = new Set();
// Engines whose install ended with a sign-in to do: the name screen keeps its steps in reach.
const signInsToShow = new Set<string>();
// Engines whose last install inside Wink failed, until one ends well: every screen offers the retry, CLI found or not.
const installsFailed = new Set<string>();
let failedIds: ReadonlySet<string> = new Set();

function publishInstalls() {
  const inWink = installsInWink();
  installingIds = new Set(inWink ? installsRunning.keys() : []);
  failedIds = new Set(inWink ? installsFailed : []);
  notifyAfterInstall();
}

/** Base ids of the engines whose install inside Wink has not ended, found by the engine check or not. */
export function useInstallsInWink(): ReadonlySet<string> {
  return useSyncExternalStore(onAfterInstall, () => installingIds, () => installingIds);
}

/** Base ids of the engines whose last install inside Wink failed. */
export function useFailedInstallsInWink(): ReadonlySet<string> {
  return useSyncExternalStore(onAfterInstall, () => failedIds, () => failedIds);
}

export async function openEngineInstallOrCopy(instanceId: string, command: string, installOnly = false): Promise<EngineInstallResult> {
  if (window.ogb?.openEngineInstall) {
    const running = installsRunning.get(instanceId) ?? { count: 0, signedIn: false };
    running.count += 1;
    installsRunning.set(instanceId, running);
    if (installsInWink()) installSignIns.set(instanceId, undefined);
    publishInstalls();
    try {
      const result = await (installOnly ? window.ogb.openEngineInstall(instanceId, true) : window.ogb.openEngineInstall(instanceId));
      if (result === "sign-in") signInsToShow.add(instanceId);
      else { signInsToShow.delete(instanceId); installSignIns.delete(instanceId); }
      if (result === "failed") installsFailed.add(instanceId);
      else if (result === "installed" || result === "sign-in") installsFailed.delete(instanceId);
      // Only an install that ended well, with no sign-in started meanwhile, hands one on; any other end drops a waiting one.
      if (result === "sign-in" && !running.signedIn) signInAfterInstall(instanceId);
      else if (result !== "sign-in") clearSignInAfterInstall(instanceId);
      if (result === "installed" || result === "sign-in") window.dispatchEvent(new Event(ENGINE_INSTALLED));
      return result;
    } catch (error) {
      clearSignInAfterInstall(instanceId);
      installSignIns.delete(instanceId);
      // Older desktop builds expose the preload call without its main handler.
      if (!String(error).includes("No handler registered")) console.error("[engine-install] install failed:", error);
    } finally {
      running.count -= 1;
      if (running.count === 0 && installsRunning.get(instanceId) === running) installsRunning.delete(instanceId);
      publishInstalls();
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
  // Gemini's driver publishes each turn's sign-in answer, so a Gemini sign-in error on an engine that reads signed in by now is ready to retry.
  if (instance && (needsSignIn(instance) || (signIn && !(instance.driverKind === "antigravityAgent" && accountReady(instance))))) return "cli";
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

type SignInCell = {
  id: string; version: number; listeners: Set<() => void>;
  waiting: boolean; failed: MessageKey | false; capture: SignInCapture; busy: boolean; loginCode: string;
  generation: { current: number }; cancelled: { current: boolean }; starting: { current: boolean };
};
type SignInFields = Partial<Pick<SignInCell, "waiting" | "failed" | "capture" | "busy" | "loginCode">>;

function signInCell(instance: InstanceInfo): SignInCell {
  return { id: instance.instanceId, version: 0, listeners: new Set(), waiting: joinable(instance),
    failed: instance.loginState === "failed" && loginFailure(instance), capture: {}, busy: false, loginCode: "",
    generation: { current: 0 }, cancelled: { current: false }, starting: { current: false } };
}

function setCell(cell: SignInCell, fields: SignInFields) {
  // A new paste prompt starts empty.
  const code = fields.capture && fields.capture.inputGeneration !== cell.capture.inputGeneration ? { loginCode: "" } : {};
  Object.assign(cell, fields, code);
  cell.version += 1;
  for (const listener of cell.listeners) listener();
}

// From an install's start, its Main account's sign-in is one state on every screen that shows it, so a screen
// change keeps a typed code, a refusal and a late reply. The first screen to show it lends its own.
const installSignIns = new Map<string, SignInCell | undefined>();

function installSignIn(installKey: string, own: SignInCell): SignInCell {
  if (!installSignIns.has(installKey)) return own;
  const shared = installSignIns.get(installKey);
  if (!shared) installSignIns.set(installKey, own);
  return shared?.id === own.id ? shared : own;
}

export function useEngineSignIn(instance: InstanceInfo, onUpdated?: (instance: InstanceInfo) => void) {
  const [current, setCurrent] = useState(instance);
  // An install is asked for on the engine's base row; its sign-in belongs to the Main account, and only that row starts it.
  const installKey = instance.accountOf ?? instance.instanceId;
  const signsInInstall = instance.accountMain ?? installKey === instance.instanceId;
  const own = useRef<SignInCell | null>(null);
  if (own.current?.id !== instance.instanceId) own.current = signInCell(instance);
  const cell = signsInInstall ? installSignIn(installKey, own.current) : own.current;
  const subscribe = useCallback((listener: () => void) => {
    cell.listeners.add(listener);
    return () => { cell.listeners.delete(listener); };
  }, [cell]);
  useSyncExternalStore(subscribe, () => cell.version, () => cell.version);
  const { waiting, failed, capture, busy, loginCode, generation, cancelled, starting } = cell;
  const setWaiting = (next: boolean) => setCell(cell, { waiting: next });
  const setFailed = (next: MessageKey | false) => setCell(cell, { failed: next });
  const setCapture = (next: SignInCapture) => setCell(cell, { capture: next });
  const setBusy = (next: boolean) => setCell(cell, { busy: next });
  const setLoginCode = (next: string) => setCell(cell, { loginCode: next });
  const { device, computerOnly, deviceFlow } = engineSignInFlow(instance.install?.login);
  const connected = accountReady(current);
  const path = `/api/instances/${encodeURIComponent(instance.instanceId)}/sign-in`;
  // Shared rows never carry a sign-in's link, code or paste prompt: the server hands them only to the tab that started it.
  const loadCapture = () => {
    const request = generation.current;
    void api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in`).then(({ url, code, inputGeneration }: SignInCapture) => {
      if (request === generation.current && !cancelled.current) setCapture({ url, code, inputGeneration });
    }, () => {});
  };

  useEffect(() => {
    if (joinable(instance)) loadCapture();
    // A screen's own sign-in drops replies once it is gone; an install's carries on to the next screen.
    return () => {
      if (installSignIns.get(installKey) === cell) return;
      generation.current += 1;
      starting.current = false;
    };
  }, [cell]);
  useEffect(() => {
    setCurrent(instance);
    if (joinable(instance) && !cancelled.current && !cell.waiting) {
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
    if (cell.waiting || cell.busy) return;
    clearSignInAfterInstall(installKey);
    const runningInstall = installsRunning.get(installKey);
    if (runningInstall) runningInstall.signedIn = true;
    trackOnboard("signin", instance.driverKind);
    trackFeature("engine.signin", { kind: instance.driverKind });
    const request = ++generation.current;
    cancelled.current = false;
    starting.current = true;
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
    } finally {
      if (request === generation.current) starting.current = false;
    }
  };
  const cancel = async () => {
    if (cell.busy) return;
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
    if (cell.busy || !cell.capture.inputGeneration || !cell.loginCode) return;
    const request = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      await api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in/code`, {
        method: "POST", body: JSON.stringify({ code: cell.loginCode, generation: cell.capture.inputGeneration }),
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
    return onAfterInstall(() => setInstallEnded((count) => count + 1));
  }, []);
  // The install's one sign-in, as if Sign In was pressed: waits for the engine's check, and is dropped once it is signed in.
  useEffect(() => {
    if (!signsInInstall || !signInsAfterInstall.has(installKey)) return;
    if (connected) clearSignInAfterInstall(installKey);
    else if (!loading && !computerOnly && !waiting && !busy && current.snapshot.state === "available" && takeSignInAfterInstall(installKey)) void start();
  }, [installEnded, installKey, signsInInstall, current, connected, loading, computerOnly, waiting, busy]);
  return { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, starting, loginCode, setLoginCode, start, cancel, submitCode };
}

/** An engine's name on its own row, with that state's one action at the end. */
export function EngineNameRow({ instance, children }: { instance: InstanceInfo; children: ReactNode }) {
  return <div className="flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink">
    <ProviderBrandMark driverKind={instance.driverKind} size={16} /><span className="min-w-0 truncate">{instance.displayName}</span>
    <span className="ml-auto flex shrink-0 items-center gap-3 text-[12.5px] font-semibold text-accent">{children}</span>
  </div>;
}

let signInSlot: HTMLElement | null = null;
const setSignInSlot = (node: HTMLElement | null) => { signInSlot = node; notifyAfterInstall(); };

/** Where the name screen shows a first install's sign-in. */
export function SignInAfterInstallSlot() {
  return <div ref={setSignInSlot} />;
}

function PendingSignIn({ id, instance, base, slot, tick, onDone }: { id: string; instance: InstanceInfo; base: InstanceInfo; slot: HTMLElement | null; tick: number; onDone: (id: string) => void }) {
  const { t } = useI18n();
  const signIn = useEngineSignIn(instance);
  const { connected, waiting, failed, busy, starting } = signIn;
  useEffect(() => {
    if (connected) signInsToShow.delete(id);
    const until = signInsAfterInstall.get(id);
    if (until !== undefined && until <= Date.now()) signInsAfterInstall.delete(id);
    // Keep mounted until an in-flight start settles so unmount never skips its refusal/DELETE path.
    if (!slot && !waiting && !busy && !starting.current && (connected || !failed) && !signInsAfterInstall.has(id)) {
      onDone(id);
      return;
    }
    if (until !== undefined && !waiting && !busy && !starting.current) {
      const timer = window.setTimeout(() => {
        if ((signInsAfterInstall.get(id) ?? 0) <= Date.now()) {
          signInsAfterInstall.delete(id);
          if (!slot) onDone(id);
        }
      }, Math.max(0, until - Date.now()));
      return () => window.clearTimeout(timer);
    }
  }, [id, instance, slot, connected, waiting, failed, busy, starting, tick, onDone]);
  if (!slot || connected || instance.snapshot.state !== "available") return null;
  return createPortal(<div data-sign-in-after-install={id} className="mt-6">
    <SignInView signIn={signIn} row={(end) => <EngineNameRow instance={base}>{end}</EngineNameRow>}
      buttonClassName="flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink hover:bg-control disabled:cursor-default"
      buttonLabel={<><ProviderBrandMark driverKind={base.driverKind} size={16} />{base.displayName}<span className="ml-auto shrink-0 text-[12.5px] font-semibold text-accent">{t("engines.signIn")}</span></>} />
  </div>, slot);
}

// The name screen opens once any engine is found, so an install that failed meanwhile keeps its retry and clip there.
function InstallAgain({ instance }: { instance: InstanceInfo }) {
  const { t } = useI18n();
  const running = useInstallsInWink().has(instance.instanceId);
  const command = installCommandFor(instance.install, instance.installHost);
  if (!command) return null;
  return <div data-install-again={instance.instanceId} className="mt-6">
    <button type="button" disabled={running} onClick={() => void openEngineInstallOrCopy(instance.instanceId, command)}
      className="flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink hover:bg-control disabled:cursor-default">
      <ProviderBrandMark driverKind={instance.driverKind} size={16} />{running ? t("engineConnect.installing", { name: instance.displayName }) : t("engineConnect.tryAgain")}
      <span className="ml-auto shrink-0 text-[11.5px] font-normal text-ink-secondary">{instance.displayName}</span>
    </button>
    <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{t(running ? "engine.installWait" : "engineConnect.didntFinish")}</p>
    <InstallTilesFold open={running} />
  </div>;
}

// Always-mounted owner for a post-install sign-in when the surface that started the install has unmounted.
export function SignInAfterInstall() {
  const { state } = useStore();
  const slot = useSyncExternalStore(onAfterInstall, () => signInSlot, () => null);
  const failedInstalls = useFailedInstallsInWink();
  const [tracked, setTracked] = useState<string[]>(() => liveSignInsAfterInstall());
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const sync = () => {
      const live = [...liveSignInsAfterInstall(), ...(signInSlot ? signInsToShow : [])];
      setTracked((current) => {
        const next = [...current];
        for (const id of live) if (!next.includes(id)) next.push(id);
        return next.length === current.length ? current : next;
      });
      setTick((count) => count + 1);
    };
    sync();
    return onAfterInstall(sync);
  }, []);
  const drop = useCallback((id: string) => {
    setTracked((current) => current.includes(id) ? current.filter((entry) => entry !== id) : current);
  }, []);
  return <>
    {tracked.map((id) => {
      const base = state.instances.find((instance) => instance.instanceId === id);
      if (!base) return null;
      return <PendingSignIn key={id} id={id} instance={signInAccountFor(state.instances, base)} base={base} slot={slot} tick={tick} onDone={drop} />;
    })}
    {slot && state.instances.filter((instance) => failedInstalls.has(instance.instanceId) && !engineReady(instance))
      .map((instance) => createPortal(<InstallAgain instance={instance} />, slot, instance.instanceId))}
  </>;
}

type SignInLook = { buttonLabel?: ReactNode; buttonClassName?: string; forceSignIn?: boolean; lineInTitle?: boolean; row?: (end: ReactNode) => ReactNode; note?: ReactNode };

export function EngineSignIn({ instance, onUpdated, ...look }: { instance: InstanceInfo; onUpdated?: (instance: InstanceInfo) => void } & SignInLook) {
  return <SignInView signIn={useEngineSignIn(instance, onUpdated)} {...look} />;
}

function SignInView({ signIn, buttonLabel, buttonClassName, forceSignIn = false, lineInTitle = false, row, note }: { signIn: ReturnType<typeof useEngineSignIn> } & SignInLook) {
  const { t } = useI18n();
  const { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode } = signIn;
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
        {!browserLine && <span>{capture.code ? t("engines.enterCode") : t(row && !deviceFlow ? "engines.finishInOpenedBrowser" : "engines.finishInBrowser")}</span>}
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
  // A card whose install is still running stays the install card, clip and all, when the engine's check finds it early.
  const installing = useInstallsInWink().has(instance.accountOf ?? instance.instanceId);
  const signInOnly = !installing && intent === "cloud" && (needsSignIn(instance) || (signIn && !needsCli(instance)));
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
