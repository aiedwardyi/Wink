// A focused setup card shared by onboarding, the model picker, and runtime
// errors. The command has one inline copy action and one primary next step;
// unusable model lists stay out of the way until the engine is ready.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { Check, Copy, Download, ExternalLink, LogIn, TerminalSquare } from "lucide-react";
import { api, useEngineLoginRefresh, useStore, type EngineInstall, type InstanceInfo } from "@/state/store";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { useSavedField } from "@/lib/saved-field";
import { updateInPlace, useAiUpdates } from "@/lib/ai-updates";
import { INSTALL_TIMEOUT_MS } from "@/lib/use-engine-install";
import type { MessageKey } from "@/lib/i18n-catalog";
import { engineRowName } from "@/lib/sign-out-reason";
import { engineBadgeText } from "@/lib/model-chip";
import { accountReady, needsSignIn, usageAccount } from "@/lib/accounts";
import { gitRowId, startFirstInstall, useFirstInstalls } from "@/lib/first-install";
import { ConnectionError, isDriveFull } from "@/lib/error-text";
import { trackButton, trackFeature, trackOnboard } from "@/lib/usage-stats";
import { hasEngineAccess, needsPaidPlan } from "../../shared/model-selection.ts";
import { codexNeedsAstraUpdate } from "../../shared/codex-astra";
import { EngineGuide, ENGINE_GUIDE_BUTTON, macInstallGuide } from "./EngineGuide";
import { ChatGuide, GUIDE_BUTTON } from "./ChatGuide";
import { DriveFull } from "./DriveFull";
import { GitLine, InstallRow } from "./InstallRow";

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

export function needsCli(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state === "unavailable" && instance.snapshot.cliMissing === true;
}

type EngineBadge = "checking" | "not-installed" | "unavailable" | "sign-in" | "ready";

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

/** One AI's hidden install, for a screen that shows a single AI. */
export function useHiddenInstall(instance: InstanceInfo, signsIn = true) {
  const { state, refreshInstances } = useStore();
  const installs = useFirstInstalls((mode) => refreshInstances(mode ?? true));
  const signIn = signsIn && installSignsIn(instance.install) ? usageAccount(state.instances, instance.instanceId)?.instanceId ?? instance.instanceId : undefined;
  return {
    run: installs[instance.driverKind],
    git: gitRowId(installs, state.instances) === instance.instanceId ? installs.git : undefined,
    start: (openWindow: () => void) => void startFirstInstall(instance, signIn, openWindow),
  };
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
      const status = await (installOnly ? window.ogb.openEngineInstall(instanceId, true) : window.ogb.openEngineInstall(instanceId));
      if (status !== "manual") return status;
    } catch (error) {
      // Older desktop builds expose the preload call without its main handler.
      if (!String(error).includes("No handler registered")) {
        if (window.ogb.platform === "darwin" || isDriveFull(error)) throw error;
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
  // Accounts share the one Codex that gets updated.
  const base = instance?.accountOf ? state.instances.find((row) => row.instanceId === instance.accountOf) ?? instance : instance;
  const command = installCommandFor(instance?.install, instance?.installHost);
  const phase = useAiUpdates().updates.find((each) => each.kind === base?.driverKind)?.phase;
  const [status, setStatus] = useState<"updating" | "copied" | "failed" | null>(null);
  const busy = useRef(false);
  const ready = instance !== undefined && astraCliReady(instance);

  async function update() {
    if (!base || !command || busy.current) return;
    busy.current = true;
    setStatus("updating");
    try {
      if (window.ogb) {
        const { update: offer } = await api(`/api/instances/${encodeURIComponent(base.instanceId)}/update?refresh=1`);
        setStatus(offer && (await updateInPlace(base, offer, () => refreshInstances(true))).status !== "failed" ? null : "failed");
      } else {
        await navigator.clipboard.writeText(command);
        setStatus("copied");
      }
    } catch {
      setStatus("failed");
    } finally {
      busy.current = false;
    }
  }

  const updating = status === "updating" || phase === "updating";
  const button = !ready && command;
  const line = ready && instance && engineReady(instance) ? <><Check size={12} className="shrink-0 text-success" />{t("chat.engineReady", { name: instance.displayName })}</>
    : !ready && !updating && (status === "failed" || phase === "failed") ? t("engines.didntFinish") : null;
  return (
    <ChatGuide text={t("chat.codexAstraUpdate")}>
      {(button || line) && (
        <div aria-live="polite" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-secondary">
          {button && (
            <button type="button" className={GUIDE_BUTTON} disabled={updating || status === "copied"} onClick={() => void update()}>
              <Download size={12} />{updating ? t("engines.updating") : t(status === "copied" ? "engine.commandCopied" : "chat.codexAstraUpdateAction")}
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

/** Starts the install; `openWindow` is for a PC where it cannot run hidden. */
type InstallPress = (openWindow: () => void) => void;

function CommandRow({ command, actionLabel, signInInstanceId, installInstanceId, instance, installOnly, signsIn, docsUrl, quiet = false, copyOnly = false, onInstall, opener }: { command: string; actionLabel: string; signInInstanceId?: string; installInstanceId?: string; instance: InstanceInfo; installOnly?: boolean; signsIn?: boolean; docsUrl?: string; quiet?: boolean; copyOnly?: boolean; onInstall?: InstallPress; opener?: RefObject<() => void> }) {
  const { t } = useI18n();
  const pasteId = useId();
  const pasteOwner = useInstallPasteOwner();
  const [status, setStatus] = useState<InstallStatus | "retry" | null>(null);
  const [copyFailed, setCopyFailed] = useState<boolean | "driveFull">(false);
  const [busy, setBusy] = useState(false);
  const oneClickInstall = Boolean(installInstanceId && window.ogb?.openEngineInstall);
  const macInstall = oneClickInstall && window.ogb?.platform === "darwin";
  const canOpen = Boolean(signInInstanceId ? window.ogb?.openEngineSignIn : (installInstanceId && window.ogb?.openEngineInstall) || window.ogb?.openInstallTerminal);
  const automaticSignIn = Boolean(signInInstanceId && !/\bYOUR_[A-Z0-9_]+\b/.test(command));

  useEffect(() => {
    if (!macInstall || status !== "running") return;
    const timer = setTimeout(() => setStatus("retry"), INSTALL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [macInstall, status]);

  const settle = (next: InstallStatus) => {
    setStatus(next);
    if (!macInstall) window.setTimeout(() => setStatus(null), 2200);
  };

  const copy = async () => {
    try {
      const write = async () => { await navigator.clipboard.writeText(command); return "copied" as const; };
      await (macInstall ? withInstallClipboard(pasteId, write) : write());
      setCopyFailed(false);
      settle("copied");
    } catch {
      if (macInstall || (installInstanceId && !canOpen)) setCopyFailed(true);
      // The command remains selectable when clipboard access is blocked.
    }
  };

  const openTerminal = async () => {
    if (busy) return;
    setBusy(true);
    if (macInstall || copyFailed === "driveFull") { setStatus(null); setCopyFailed(false); }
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
        const result = await openEngineInstallOrCopy(installInstanceId, command, installOnly, pasteId);
        settle(result);
        return;
      }
      settle(
        await openInstallTerminalOrCopy(command, () => window.ogb!.openInstallTerminal!(command), (text) =>
          navigator.clipboard.writeText(text),
        ),
      );
    } catch (cause) {
      if (installInstanceId) setCopyFailed(isDriveFull(cause) ? "driveFull" : true);
      // Clipboard blocked too: the command stays selectable, and no false
      // "copied" is shown.
    } finally {
      setBusy(false);
    }
  };

  // Try Again stands outside this card: it opens the window of the AI shown now, not of one pressed before.
  if (opener) opener.current = () => void openTerminal();
  const press = () => oneClickInstall && onInstall ? onInstall(() => void openTerminal()) : void openTerminal();

  if (macInstall) {
    const ownedStatus = status === "running" || status === "retry" || pasteOwner === pasteId ? status : null;
    const phase = busy ? "running" : copyFailed ? "failed" : ownedStatus;
    const guide = macInstallGuide(t, instance.displayName, phase, command);
    return <EngineGuide driverKind={instance.driverKind} {...guide} help={copyFailed === "driveFull" ? <DriveFull /> : guide.help} command={command}>
      <div className="flex flex-col items-end gap-1.5">
        {!copyOnly && <button type="button" disabled={busy} onClick={press} className={ENGINE_GUIDE_BUTTON}>
          {t(phase === "running" ? "engineConnect.openAgain" : phase ? "engineConnect.tryAgain" : "engines.install")}
        </button>}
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
            aria-label={t("engine.copyCommand")}
            title={t("engine.copyCommand")}
            className={cn(CARD_BUTTON, "flex shrink-0 items-center gap-1 px-1.5 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-control hover:text-ink")}
          >
            {status === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            {status === "copied" ? t("engine.copied") : t("native.copy")}
          </button>
        )}
      </div>

      {copyOnly ? null : copyFailed === true && installInstanceId && docsUrl ? (
        <a href={docsUrl} target="_blank" rel="noreferrer"
          className={cn(CARD_BUTTON, "mt-2 flex w-full items-center justify-center gap-2 px-3 py-2 text-[12.5px] font-semibold",
            quiet ? "bg-control text-ink hover:bg-raised-hover" : "whitespace-nowrap bg-accent text-accent-ink hover:brightness-110")}>
          <ExternalLink size={14} />{t("engines.install")}
        </a>
      ) : canOpen ? (
        <>
          <button
            type="button"
            onClick={press}
            disabled={busy}
            className={cn(CARD_BUTTON, "mt-2 flex w-full items-center justify-center gap-2 px-3 py-2 text-[12.5px] font-semibold",
              quiet ? "bg-control text-ink hover:bg-raised-hover" : "whitespace-nowrap bg-accent text-accent-ink hover:brightness-110", "disabled:opacity-50")}
          >
            {status === "opened" || status === "running" ? <Check size={14} /> : oneClickInstall ? <Download size={14} /> : <TerminalSquare size={14} />}
            {status === "opened" || status === "running" ? t("engine.terminalOpened") : actionLabel}
          </button>
          <p aria-live="polite" className="mt-1.5 text-center text-[11px] text-ink-secondary/70">
            {copyFailed === "driveFull" ? <DriveFull /> : status === "copied" ? t("engine.commandCopied")
              : status === "opened" ? t("engine.pasteAndEnter")
                : status === "running" && !signInInstanceId && !signsIn ? t("engine.installRunning")
                  : status === "running" || automaticSignIn ? t("engine.followSignIn") : !oneClickInstall ? t("engine.copiedWhenOpens") : null}
          </p>
        </>
      ) : (
        <button
          type="button"
          onClick={() => void copy()}
          className={cn(CARD_BUTTON, "mt-2 flex w-full items-center justify-center gap-2 bg-control px-3 py-2 text-[12.5px] font-semibold text-ink hover:bg-raised-hover")}
        >
          {status === "copied" ? <Check size={14} className="text-success" /> : <Copy size={14} />}
          {status === "copied" ? t("engine.commandCopied") : t("engine.copyCommand")}
        </button>
      )}
    </div>
  );
}

const DIDNT_FINISH: MessageKey = "engines.didntFinish";

export function loginFailure(instance: Pick<InstanceInfo, "loginError">): MessageKey {
  if (instance.loginError === "device_cap") return "engines.deviceLimit";
  if (instance.loginError === "update_offline") return "engines.updateOffline";
  if (instance.loginError === "update_failed") return "engines.updateFailed";
  if (instance.loginError === "code_refused") return "engines.codeRefused";
  if (instance.loginError === "unreachable") return "engines.unreachable";
  return DIDNT_FINISH;
}

function refusal(error: unknown): MessageKey {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "account-busy" ? "engines.signInBusy" : code === "login-busy" ? "engines.signInOther"
    : code === "helper-open" ? "engines.helperOpen"
    : code === "host-unknown" ? "engines.signInHostUnknown" : DIDNT_FINISH;
}

type SignInCapture = { url?: string; code?: string; inputGeneration?: number; loginGeneration?: number };
const NO_TRY = Infinity;
const ended = ({ loginState }: InstanceInfo) => loginState === "failed" || loginState === "cancelled";

// A phone or another PC's window cannot finish a sign-in whose browser opened on the PC, so it offers Sign In instead.
export const joinable = (instance: InstanceInfo) => instance.loginState === "pending" && !(instance.loginOpensBrowser && signsInElsewhere());

export function useEngineSignIn(instance: InstanceInfo, onUpdated?: (instance: InstanceInfo) => void, { requireFresh = false, rejected = false }: { requireFresh?: boolean; rejected?: boolean } = {}) {
  const [current, setCurrent] = useState(instance);
  const [waiting, setWaiting] = useState(joinable(instance));
  const { t } = useI18n();
  const [failure, setFailed] = useState<MessageKey | false>(instance.loginState === "failed" && loginFailure(instance));
  const [capture, setCapture] = useState<SignInCapture>({});
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  // The number of the try this window follows: a row of an earlier one says nothing. An older server numbers none.
  const own = useRef(0);
  const latest = useRef(instance);
  latest.current = instance;
  const signInResult = useRef<ReturnType<typeof trackButton> | null>(null);
  const { draft, change: setLoginCode, receipt, begin } = useSavedField();
  const loginCode = draft ?? "";
  const { device, computerOnly, deviceFlow } = engineSignInFlow(instance.install?.login);
  const signedIn = (row: InstanceInfo) => !rejected && row.loginState !== "pending" && accountReady(row);
  const connected = signedIn(current);
  const path = `/api/instances/${encodeURIComponent(instance.instanceId)}/sign-in`;
  // Shared rows never carry a sign-in's link, code or paste prompt: the server hands them only to the tab that started it.
  const loadCapture = () => {
    const request = generation.current;
    void api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in`).then(({ url, code, inputGeneration }: SignInCapture) => {
      if (request === generation.current) setCapture({ url, code, inputGeneration });
    }, () => {});
  };

  useEffect(() => { setLoginCode(""); }, [capture.inputGeneration]);

  useEffect(() => {
    setWaiting(joinable(instance));
    setFailed(instance.loginState === "failed" && loginFailure(instance));
    setCapture({});
    setBusy(false);
    own.current = 0;
    if (joinable(instance)) loadCapture();
    return () => { generation.current += 1; signInResult.current = null; };
  }, [instance.instanceId]);
  const earlier = (row: InstanceInfo) => !signedIn(row) && row.loginGeneration !== undefined && row.loginGeneration < own.current;
  const follow = (row: InstanceInfo, waits: boolean) => {
    if (earlier(row)) return;
    if (joinable(row) && (waits || own.current !== NO_TRY)) {
      own.current = row.loginGeneration ?? 0;
      if (!waits) {
        signInResult.current = null;
        setFailed(false);
        setWaiting(true);
        loadCapture();
      }
    }
    const over = waits && own.current !== NO_TRY && ended(row) && (rejected || row.snapshot.state !== "checking");
    if (over) setFailed(row.loginState === "failed" && loginFailure(row));
    if (over || signedIn(row) || (row.loginState === "pending" && !joinable(row))) {
      setWaiting(false);
      setCapture({});
    }
  };
  useEffect(() => {
    setCurrent(instance);
    follow(instance, waiting);
  }, [instance]);

  useEngineLoginRefresh(waiting, (instances) => {
    const found = instances.find((row) => row.instanceId === instance.instanceId);
    if (!found || earlier(found)) return;
    const next = requireFresh && found.snapshot.retainedSignIn ? { ...found, snapshot: { ...found.snapshot, authenticated: undefined } } : found;
    setCurrent(next);
    if (joinable(next)) loadCapture();
    else setCapture({});
    onUpdated?.(next);
    if (signedIn(next)) { setWaiting(false); setFailed(false); }
    else if (!joinable(next) && next.snapshot.state !== "checking") { setWaiting(false); setFailed(next.loginState !== "pending" && next.loginState !== "cancelled" && !(next.loginState === "complete" && (needsPaidPlan(next.snapshot) || next.snapshot.authenticated === undefined)) && loginFailure(next)); }
  });

  const start = async () => {
    if (waiting || busy) return;
    signInResult.current = trackButton("engine-signin", instance.instanceId);
    trackOnboard("signin", instance.driverKind);
    trackFeature("engine.signin", { kind: instance.driverKind });
    const request = ++generation.current;
    const replaces = own.current === NO_TRY || instance.loginState === "pending";
    own.current = instance.loginGeneration === undefined && !replaces && !ended(instance) ? 0 : NO_TRY;
    setWaiting(true);
    setFailed(false);
    setCapture({});
    let started = false;
    try {
      const result = await api(path, { method: "POST", body: JSON.stringify({ device }) });
      started = true;
      if (request !== generation.current) return;
      signInResult.current?.("ok");
      setCapture(result);
      own.current = result.loginGeneration ?? (replaces ? own.current : 0);
      if (result.loginGeneration) follow(latest.current, true);
    } catch (error) {
      if (request !== generation.current) return;
      own.current = 0;
      setWaiting(false);
      signInResult.current?.("error");
      signInResult.current = null;
      setFailed(started ? DIDNT_FINISH : refusal(error));
      // A refused start never cancels: the sign-in running there may be another surface's.
      if (started || error instanceof ConnectionError) void api(path, { method: "DELETE" }).catch(() => {});
    }
  };
  const cancel = async () => {
    if (busy) return;
    const request = ++generation.current;
    own.current = NO_TRY;
    signInResult.current?.("cancelled");
    signInResult.current = null;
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
    const done = begin();
    if (!done) return;
    const submitted = receipt();
    const request = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      await api(`/api/accounts/${encodeURIComponent(instance.instanceId)}/sign-in/code`, {
        method: "POST", body: JSON.stringify({ code: loginCode.trim(), generation: capture.inputGeneration }),
      });
      if (request === generation.current) submitted();
    } catch (error) {
      if (request !== generation.current) return;
      if (!(error instanceof Error && "code" in error && error.code === "sign-in-elsewhere")) setFailed(DIDNT_FINISH);
      else {
        own.current = NO_TRY;
        setWaiting(false);
        setCapture({});
        setLoginCode("");
      }
    }
    finally { done(); if (request === generation.current) setBusy(false); }
  };
  const loading = !waiting && current.snapshot.authenticated === undefined && !current.snapshot.authChecked && !current.loginState;
  const failed = failure && t(failure, { name: engineRowName(instance.displayName) });
  return { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode };
}

export function EngineSignIn({ instance, onStart, onCancel, onUpdated, requireFresh, rejected, buttonLabel, buttonClassName, forceSignIn = false, lineInTitle = false, row, note }: { instance: InstanceInfo; onStart?: () => void; onCancel?: () => void; onUpdated?: (instance: InstanceInfo) => void; requireFresh?: boolean; rejected?: boolean; buttonLabel?: ReactNode; buttonClassName?: string; forceSignIn?: boolean; lineInTitle?: boolean; row?: (end: ReactNode) => ReactNode; note?: ReactNode }) {
  const { t } = useI18n();
  const { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode } = useEngineSignIn(instance, onUpdated, { requireFresh, rejected });
  const connectedLine = <span className="text-[12px] text-ink-secondary">{t("connections.connected")}</span>;
  if (connected) return row ? row(connectedLine) : connectedLine;
  if (!forceSignIn && loading) return null;
  const computerLine = <span data-computer-only="" className="break-keep text-[12px] text-ink-secondary">{t("engines.signInFromComputer")}</span>;
  if (computerOnly) return row ? <>{row(computerLine)}{needsPaidPlan(instance.snapshot) && note}</> : computerLine;
  // The card shows this line under its title while the code row is open.
  const browserLine = lineInTitle && waiting && !capture.code && Boolean(capture.inputGeneration);
  const openLink = capture.url && <a href={capture.url} target="_blank" rel="noreferrer" className={row ? "font-normal text-ink-secondary hover:text-ink hover:underline" : "text-ink underline"}>{deviceFlow ? t("engines.openLink") : t("engines.openAgain")}</a>;
  const cancelButton = <button type="button" onClick={() => { onCancel?.(); void cancel(); }} disabled={busy} className={row ? "hover:underline disabled:opacity-50" : "text-ink underline disabled:opacity-50"}>{t("engines.cancel")}</button>;
  return (
    <div data-one-press="" aria-live="polite" data-sign-in-open={waiting || failed ? "" : undefined} data-sign-in-code={browserLine ? "" : undefined} className={`flex min-w-0 flex-col gap-1.5 break-keep text-[12px] text-ink-secondary ${row ? "items-center" : "items-end"}`}>
      {waiting ? <>
        {row?.(<>{openLink}{cancelButton}</>)}
        {!browserLine && <span>{capture.code ? t("engines.enterCode") : t(row && !deviceFlow ? "engines.finishInOpenedBrowser" : "engines.finishInBrowser")}</span>}
        {capture.code && <code className="select-all break-all font-mono text-[14px] text-ink">{capture.code}</code>}
        {capture.inputGeneration && <form className="flex max-w-full flex-wrap justify-end gap-2" onSubmit={(event) => { event.preventDefault(); void submitCode(); }}>
          <input type="password" value={loginCode} onInput={(event) => setLoginCode(event.currentTarget.value)}
            aria-label={t("accounts.loginCode")} placeholder={t("accounts.loginCode")} autoComplete="off" maxLength={4096}
            className="min-h-11 w-60 min-w-0 max-w-full rounded border border-hairline bg-control px-2 text-[12px] text-ink max-md:text-[16px]" />
          <button type="submit" disabled={busy || !loginCode} className="min-h-11 text-ink underline disabled:opacity-50">{t("accounts.submitCode")}</button>
        </form>}
        {!row && <div className="flex flex-wrap justify-end gap-3">
          {openLink}
          {cancelButton}
        </div>}
      </> : <button type="button" data-sign-in="" disabled={busy} onClick={() => { onStart?.(); void start(); }} className={buttonClassName ?? cn(CARD_BUTTON, "bg-control px-3 py-2 font-medium text-ink hover:bg-raised-hover")}>{buttonLabel ?? t("engines.signIn")}</button>}
      {failed && <span>{failed}</span>}
      {!waiting && note}
    </div>
  );
}

type SetupProps = {
  instance: InstanceInfo;
  className?: string;
  /** `inject` installs the CLI but deliberately skips cloud sign-in. */
  intent?: "cloud" | "inject";
  /** Force the sign-in card when the snapshot has no `authenticated` field. */
  signIn?: boolean;
  /** Set where the screen around it shows the install itself. */
  onInstall?: InstallPress;
  /** Under a row that says why the install failed and has its own Try Again. */
  copyOnly?: boolean;
  /** Holds what opens this card's install window. */
  opener?: RefObject<() => void>;
};

export function EngineSetup(props: SetupProps) {
  return props.onInstall || !window.ogb?.openEngineInstall ? <SetupCard {...props} /> : <InstallingSetup {...props} />;
}

function InstallingSetup(props: SetupProps) {
  const { instance, className, intent } = props;
  const { run, git, start } = useHiddenInstall(instance, intent !== "inject");
  const opener = useRef<() => void>(() => {});
  const shown = run && needsCli(instance);
  return <>
    {shown && <div className={className}><InstallRow instance={instance} run={run} git={git} onTryAgain={() => start(opener.current)} /></div>}
    {/* Stays mounted: when the hidden install cannot start, it opens the window and says so. */}
    <div className={shown && run.status === "installing" ? "hidden" : "contents"}><SetupCard {...props} className={cn(className, shown && "mt-2")} copyOnly={shown} onInstall={start} opener={opener} /></div>
    {git && !engineOffline(instance) && <GitLine name={instance.displayName} git={git} />}
  </>;
}

function UnavailableStatus({ instance, className }: { instance: InstanceInfo; className?: string }) {
  const { t } = useI18n();
  const { refreshInstances } = useStore();
  const [asking, setAsking] = useState(false);
  const retry = async () => {
    if (asking) return;
    setAsking(true);
    try { await refreshInstances("passive"); } finally { setAsking(false); }
  };
  return (
    <span className={cn("inline-flex items-center gap-2", className)} role="status">
      {!asking && engineBadgeText(instance.snapshot, "unavailable", t)}
      <button type="button" aria-disabled={asking || undefined} onClick={() => void retry()} className="font-semibold text-accent underline-offset-2 hover:underline">
        {t(asking ? "engines.checking" : "engineConnect.tryAgain")}
      </button>
    </span>
  );
}

function SetupCard({ instance, className, intent = "cloud", signIn = false, onInstall, copyOnly, opener }: SetupProps) {
  const { t } = useI18n();
  const install = instance.install;
  const installCommand = installCommandFor(install, instance.installHost);
  const signInCommand = install?.signInCommand;
  const signInOnly = intent === "cloud" && (needsSignIn(instance) || (signIn && !engineOffline(instance)));
  if (engineBadge(instance) === "unavailable" && instance.snapshot.cliMissing === false) {
    return <UnavailableStatus instance={instance} className={className} />;
  }
  if (!signInOnly && !needsCli(instance)) return null;
  const command = signInOnly ? signInCommand : installCommand;
  const macInstall = Boolean(command && !signInOnly && window.ogb?.platform === "darwin" && window.ogb.openEngineInstall);
  const oneClick = signInOnly && Boolean(install?.login || instance.driverKind === "antigravityAgent");
  const title = signInOnly
    ? t("engine.signInTo", { name: instance.displayName })
    : t("engine.installName", { name: instance.displayName });
  const planRequired = signInOnly && needsPaidPlan(instance.snapshot);
  const description = planRequired ? t("engineConnect.paid") : oneClick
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
          {planRequired ? description : instance.snapshot.reason ?? t("engine.notAvailable")}
        </p>
      </div>
    );
  }

  return (
    <div data-one-press="" className={cn(!macInstall && "rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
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
        <CommandRow command={command} signInInstanceId={signInOnly ? instance.instanceId : undefined} installInstanceId={signInOnly ? undefined : instance.instanceId} instance={instance} installOnly={intent === "inject"} signsIn={intent !== "inject" && installSignsIn(install)} docsUrl={install.docsUrl} actionLabel={signInOnly ? t("engine.openSignIn") : t(window.ogb?.openEngineInstall ? "engines.install" : "engine.openInstall")} copyOnly={copyOnly} onInstall={onInstall} opener={opener} />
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
