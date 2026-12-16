import { useEffect, useId, useRef, useState } from "react";

import { api, useOptionalStoreDispatch, useStore, type ConfigStatus, type InstanceInfo } from "@/state/store";
import { EngineMark } from "./EngineMark";
import { AccountConnections, AccountHead, ConnectionRow, SignInRow } from "./AccountConnections";
import { SETUP_ACTION } from "./SignInStep";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { ProviderUpdateAction } from "./ProviderUpdateAction";
import { groupAccounts } from "@/lib/accounts";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { HOST_OS_NAME, engineChecking, guidedInstall, installCommandFor, installSignsIn, needsCli, openEngineInstallOrCopy, useInstallPasteOwner } from "./EngineSetup";
import { InAppInstall, installsInApp, useInstallsInApp } from "./InstallTilesFold";
import { EngineGuide, ENGINE_GUIDE_BUTTON, macInstallGuide } from "./EngineGuide";
import { isFriendsCliEngine, orderFriendsEngines } from "@/lib/engine-rail";
import { useI18n } from "@/lib/i18n";
import { signOutRefusal } from "@/lib/sign-out-reason";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useEngineInstall } from "@/lib/use-engine-install";
import { shownLogin } from "../../shared/usage-identity";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { Fold } from "./Fold";
import { GeminiKeyEntry } from "./GeminiKey";
import { ACCOUNT_ROW, AccountGroup } from "./UsageDesk";

export function isEngineConnected(instance: Pick<InstanceInfo, "snapshot">): boolean {
  return instance.snapshot.state === "available" && instance.snapshot.authenticated === true;
}

export function EngineRow({
  instance, update, onConnected, onUpdated, onInstallAttempt, onInstalling, onInstallFailed, installPending, primaryInstall,
  retryInstall = false, showInstallGuide = false, keyMode = false, savedKey = false,
}: {
  instance: InstanceInfo;
  update?: React.ReactNode;
  onConnected?: () => void;
  onUpdated?: (instance: InstanceInfo) => void;
  onInstallAttempt?: () => void;
  onInstalling?: () => void;
  onInstallFailed?: () => void;
  installPending?: boolean;
  primaryInstall?: boolean;
  retryInstall?: boolean;
  showInstallGuide?: boolean;
  keyMode?: boolean;
  savedKey?: boolean;
}) {
  const { t } = useI18n();
  const pasteId = useId();
  const pasteOwner = useInstallPasteOwner();
  const phone = useIsPhone();
  const dispatch = useOptionalStoreDispatch();
  const terminal = isTerminalSkin(useSkin());
  const [current, setCurrent] = useState(instance);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<boolean | string>(false);
  const [lastInstall, setInstallStatus] = useState<"running" | "opened" | "copied" | "failed" | null>(null);
  const [addingKey, setAddingKey] = useState(false);
  const gemini = current.driverKind === "antigravityAgent";
  useEffect(() => { setCurrent(instance); }, [instance]);
  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    setError(false);
    let failed = false;
    let code: unknown;
    try {
      let changed = false;
      failed = await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/sign-out`, { method: "POST", body: JSON.stringify({ login: shownLogin(current.snapshot) }) })
        .then(() => false, (failure) => { code = (failure as { code?: string }).code; changed = code === "login-changed"; return true; });
      if (!failed) {
        // A done sign-out was checked signed out on the server, which pushes the full row to every device.
        const next = { ...current, snapshot: { ...current.snapshot, authenticated: false, account: undefined, accountIdentity: undefined } };
        setCurrent(next);
        onUpdated?.(next);
        return;
      }
      // After a failure, so the row shows what the sign-out left behind.
      const { instances } = await api("/api/instances?refresh=1");
      dispatch?.({ type: "instances", instances, preserveRateLimits: true });
      const next = (instances as InstanceInfo[]).find((row) => row.instanceId === instance.instanceId);
      if (next) { setCurrent(next); onUpdated?.(next); }
      // Another client changed this sign-in since the row was drawn: the row redraws, nothing was signed out.
      if (!changed) setError(signOutRefusal(code, current.displayName, t) ?? t("engines.signOutFailed"));
    } catch { setError(failed ? t("engines.signOutFailed") : true); }
    finally { setBusy(false); }
  };
  const canSignOut = Boolean(current.install?.logout) && !keyMode;
  // Sign In moves Gemini chat off the key and back onto the Google login; Use saved key moves it back without a sign-in
  const chatOn = async (chatAuth: "login" | "key") => {
    setError(false);
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ gemini: { chatAuth } }) });
      dispatch?.({ type: "configStatus", config });
      return true;
    } catch {
      setError(true);
      return false;
    }
  };
  const installCommand = needsCli(current) ? installCommandFor(current.install, current.installHost) : null;
  const macInstall = window.ogb?.platform === "darwin" && Boolean(window.ogb.openEngineInstall);
  const installStatus = macInstall && pasteOwner !== pasteId && (lastInstall === "opened" || lastInstall === "copied") ? null : lastInstall;
  const guided = guidedInstall(current);
  const installing = guided && (installPending || installStatus === "running") && !retryInstall;
  const install = async () => {
    if (!installCommand || busy || installing) return;
    onInstallAttempt?.();
    if (guided) onInstalling?.();
    setBusy(true);
    setInstallStatus(null);
    try {
      const status = await openEngineInstallOrCopy(current.instanceId, installCommand, false, pasteId);
      setInstallStatus(status);
      if (guided) {
        if (status === "copied") onInstallFailed?.();
      } else if (macInstall || status !== "copied") onInstalling?.();
    } catch {
      setInstallStatus("failed");
      if (guided) onInstallFailed?.();
    }
    finally { setBusy(false); }
  };
  const inApp = useInstallsInApp();
  if (installsInApp() && (installCommand || inApp.get(current.instanceId) === "running")) {
    return <div data-engine-row={current.instanceId}><InAppInstall instance={current} /></div>;
  }
  if (macInstall && installCommand && !engineChecking(current) && (showInstallGuide || busy || installStatus)) {
    const phase = busy ? "running" : installStatus === "running" && retryInstall ? "retry" : installStatus;
    const guide = macInstallGuide(t, current.displayName, phase, installCommand);
    return <div data-engine-row={current.instanceId} className="min-w-0">
      <EngineGuide driverKind={current.driverKind} {...guide} command={phase === "failed" ? installCommand : guide.command}>
        <div className="flex flex-col items-end gap-1.5">
          <button type="button" disabled={busy} onClick={() => void install()} className={ENGINE_GUIDE_BUTTON}>
            {t(phase === "running" ? "engineConnect.openAgain" : phase ? "engineConnect.tryAgain" : "engines.install")}
          </button>
          {phase === "failed" && current.install?.docsUrl && <a href={current.install.docsUrl} target="_blank" rel="noreferrer"
            className={cn(ROW_BUTTON, "text-ink")}>{t("engine.viewGuide")}</a>}
        </div>
      </EngineGuide>
    </div>;
  }
  const addKey = (label: "connections.addKey" | "connections.replaceKey") => <button type="button" data-add-key="" aria-expanded={addingKey} onClick={() => setAddingKey(!addingKey)}
    className={cn(ROW_BUTTON, "text-ink")}>{t(label)}</button>;
  const mark = <EngineMark instance={current} size={16} />;
  const name = <><span className="min-w-0 break-words text-[14px] font-semibold text-ink">{current.displayName}</span>
    {update}</>;
  if (guided && installCommand && !engineChecking(current)) {
    const retry = retryInstall || installStatus === "failed" || installStatus === "copied";
    const hint = installStatus === "copied" ? "engine.commandCopied" : retry ? "engines.installFailed"
      : installStatus === "opened" ? "engine.pasteAndEnter" : installing ? "engineConnect.finish" : null;
    return <div data-engine-row={current.instanceId} className="min-w-0">
      <ConnectionRow mark={mark} label={name} actions={
        <button type="button" onClick={() => void install()} disabled={busy || installing}
          className={primaryInstall || retry ? SETUP_ACTION : cn(ROW_BUTTON, "h-8 min-w-16 rounded-lg text-ink")}>
          {t(installing ? "engines.installing" : retry ? "engineConnect.tryAgain" : "engines.install")}
        </button>
      }>
        {hint && <>
          <span role="status">{t(hint)}</span>
          {retry && current.install?.docsUrl && <a href={current.install.docsUrl} target="_blank" rel="noreferrer" className="self-start text-accent">
            {t("engine.viewGuide")}
          </a>}
        </>}
      </ConnectionRow>
    </div>;
  }
  return (
    <div data-engine-row={current.instanceId} className="min-w-0">
      {engineChecking(current) ? <ConnectionRow mark={mark} label={name} actions={<span aria-live="polite">{t("engines.checking")}</span>} />
      : needsCli(current) ? (
        <ConnectionRow mark={mark} label={name} actions={
          <div className="flex flex-wrap items-center justify-end gap-x-3">
            <span aria-live="polite">{installStatus === "opened" || installStatus === "running" ? t("engine.terminalOpened")
              : installStatus === "copied" ? t("engine.commandCopied")
                : installStatus === "failed" && !current.install?.docsUrl ? t("engines.installFailed") : t("engines.notInstalled")}</span>
            {installCommand && !(installStatus === "failed" && current.install?.docsUrl) ? <button type="button" onClick={() => void install()} disabled={busy}
              className={cn(ROW_BUTTON, "text-ink")}>{!window.ogb && current.installHost ? t("engines.copyInstall", { os: HOST_OS_NAME[current.installHost] }) : t("engines.install")}</button>
              : current.install?.docsUrl && <a href={current.install.docsUrl} target="_blank" rel="noreferrer"
              className={cn(ROW_BUTTON, "text-ink")}>{t("engines.install")}</a>}
            {(installStatus === "opened" || installStatus === "running") && (
              <p className="w-full text-right text-[11px] leading-[14px] text-ink-secondary/70">{t(installStatus !== "running" ? "engine.pasteAndEnter" : installSignsIn(current.install) ? "engine.followSignIn" : "engine.installRunning")}</p>
            )}
            {current.install?.needsNode && installCommand?.includes("npm") && !(window.ogb?.openEngineInstall && window.ogb.platform === "win32") && (
              <p className="w-full text-right text-[11px] leading-[14px] text-ink-secondary/70">{t("engine.needsNode")}</p>
            )}
          </div>} />
      ) : current.snapshot.state !== "available" ? <ConnectionRow mark={mark} label={name} actions={<span aria-live="polite" title={current.snapshot.reason}>{t("engines.unavailable")}</span>} />
      : isEngineConnected(current) ? <>
        <ConnectionRow mark={mark} label={name} />
        <AccountGroup label={current.displayName} terminal={terminal}>
          <div data-account-row={current.instanceId} data-key-wrap={phone && keyMode ? "" : undefined} className={ACCOUNT_ROW}>
            <AccountHead name={<span className="min-w-0 truncate">{current.displayName}</span>} email={current.snapshot.account}
              control={canSignOut ? <button type="button" onClick={() => void signOut()} disabled={busy} className={ROW_BUTTON}>{t("engines.signOut")}</button>
                : keyMode ? <><span>{t("connections.keySaved")}</span>
                  <button type="button" onClick={() => void chatOn("login")} className={ROW_BUTTON}>{t("connections.useGoogleLogin")}</button>{addKey("connections.replaceKey")}</>
                : <span>{t("connections.connected")}</span>} />
          </div>
        </AccountGroup>
        {keyMode && <Fold open={addingKey}><GeminiKeyEntry className="pb-2 pl-6 pt-1" /></Fold>}
        {error && <div role="alert" className="mt-2 text-[12px] text-ink-secondary">{typeof error === "string" ? error : t("engines.didntFinish")}</div>}
      </> : (
        <>
          <SignInRow instance={current} mark={mark} name={name} beforeSignIn={keyMode ? () => chatOn("login") : undefined} onUpdated={(next) => {
            setCurrent(next);
            if (next.snapshot.authenticated === true) onConnected?.();
          }} extra={gemini && (savedKey && !keyMode ? <button type="button" onClick={() => void chatOn("key")} className={cn(ROW_BUTTON, "text-ink")}>{t("connections.useSavedKey")}</button>
            : addKey("connections.addKey"))} />
          {gemini && <Fold open={addingKey}><GeminiKeyEntry className="pb-2 pl-6 pt-1" /></Fold>}
          {error && <div role="alert" className="mt-2 text-[12px] text-ink-secondary">{typeof error === "string" ? error : t("engines.didntFinish")}</div>}
        </>
      )}
    </div>
  );
}

export function EnginesSettings() {
  const { t } = useI18n();
  const { state, refreshInstances } = useStore();
  const groups = groupAccounts(state.instances);
  const reload = refreshInstances;
  // The install window closes itself when done, which may not hand focus back to Wink; check until the row is installed.
  const { attempts, begin, fail } = useEngineInstall(state.instances, () => refreshInstances("passive"), false);
  const [tried, setTried] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);
  const more = useRef<HTMLDivElement>(null);
  // Same guard as the store's focus probe: a rescan can flash a window that
  // steals focus, so only a real trip away (a terminal sign-in) rescans.
  useEffect(() => {
    const AWAY_MS = 5000;
    let blurredAt = 0;
    let quietUntil = 0;
    const rescan = () => {
      quietUntil = Infinity;
      void refreshInstances(true).finally(() => {
        quietUntil = Date.now() + AWAY_MS;
      });
    };
    const onBlur = () => {
      const now = Date.now();
      blurredAt = now < quietUntil ? 0 : now;
    };
    const onFocus = () => {
      const away = blurredAt > 0 && Date.now() - blurredAt >= AWAY_MS;
      blurredAt = 0;
      if (away) rescan();
    };
    rescan();
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshInstances]);
  const rows = orderFriendsEngines(groups.map((accounts) => accounts[0]!).filter(isFriendsCliEngine));
  const inApp = useInstallsInApp();
  const setup = (row: InstanceInfo) => row.snapshot.state === "unavailable" || inApp.get(row.instanceId) === "running";
  const installed = rows.filter((row) => !setup(row));
  const missing = rows.filter(setup);
  const macInstall = window.ogb?.platform === "darwin" && Boolean(window.ogb.openEngineInstall);
  const guideRow = macInstall && missing.find((row) => needsCli(row) && !tried[row.instanceId] && installCommandFor(row.install, row.installHost));
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* No instances yet means the first scan has not answered, not that nothing is installed. */}
      {state.instances.length === 0
        ? <div aria-hidden="true" className="h-16 animate-pulse rounded-lg bg-raised motion-reduce:animate-none" />
        : rows.length === 0 && <p className="text-[13px] text-ink-secondary">{t("engines.none")}</p>}
      {installed.map((instance) => {
        const accounts = groups.find((group) => group[0] === instance)!;
        const update = <ProviderUpdateAction instance={instance} reload={() => refreshInstances(true)} />;
        return ["claudeAgent", "codex", "grokAgent"].includes(instance.driverKind) && !engineChecking(instance) ? <AccountConnections key={instance.instanceId} accounts={accounts} reload={reload} update={update} />
          : <EngineRow key={instance.instanceId} instance={instance} update={update} keyMode={instance.driverKind === "antigravityAgent" && state.config?.gemini?.chatAuth === "key"}
            savedKey={instance.driverKind === "antigravityAgent" && state.config?.gemini?.configured} />;
      })}
      {missing.length > 0 && <>
        <button type="button" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}
          className={cn(ROW_BUTTON, "self-start")}>{t(showAll ? "engines.fewerEngines" : "engines.moreEngines")}</button>
        <Fold open={showAll} onOpened={() => revealOnOpen(more.current?.querySelector<HTMLElement>(":scope > *") ?? null)}>
          <div ref={more} className="flex min-w-0 flex-col gap-4">
            {missing.map((instance) => <EngineRow key={instance.instanceId} instance={instance} showInstallGuide={instance === guideRow}
              onInstallAttempt={macInstall ? () => setTried((current) => ({ ...current, [instance.instanceId]: true })) : undefined}
              primaryInstall={!installed.length && instance === missing[0]}
              installPending={Boolean(attempts[instance.instanceId])} retryInstall={attempts[instance.instanceId]?.failed}
              onInstalling={() => begin(instance.instanceId)} onInstallFailed={() => fail(instance.instanceId)} />)}
          </div>
        </Fold>
      </>}
    </div>
  );
}
