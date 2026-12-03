import { useEffect, useRef, useState, type ReactNode } from "react";

import { api, useOptionalStoreDispatch, useStore, type ConfigStatus, type InstanceInfo } from "@/state/store";
import { EngineMark } from "./EngineMark";
import { AccountConnections, AccountHead, ConnectionRow, SignInRow } from "./AccountConnections";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { groupAccounts } from "@/lib/accounts";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { HOST_OS_NAME, engineChecking, engineReady, installCommandFor, installSignsIn, installsInWink, openEngineInstallOrCopy, useFailedInstallsInWink, useInstallsInWink, type EngineInstallResult } from "./EngineSetup";
import { isFriendsCliEngine, orderFriendsEngines } from "@/lib/engine-rail";
import { useI18n } from "@/lib/i18n";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { shownLogin } from "../../shared/usage-identity";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { Fold } from "./Fold";
import { InstallTilesFold } from "./InstallTilesFold";
import { GeminiKeyEntry } from "./GeminiKey";
import { ACCOUNT_ROW, AccountGroup } from "./UsageDesk";

export function isEngineConnected(instance: Pick<InstanceInfo, "snapshot">): boolean {
  return instance.snapshot.state === "available" && instance.snapshot.authenticated === true;
}

export function EngineRow({ instance, accounts, onConnected, onUpdated, keyMode = false, savedKey = false }: { instance: InstanceInfo; accounts?: ReactNode; onConnected?: () => void; onUpdated?: (instance: InstanceInfo) => void; keyMode?: boolean; savedKey?: boolean }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const dispatch = useOptionalStoreDispatch();
  const terminal = isTerminalSkin(useSkin());
  const [current, setCurrent] = useState(instance);
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState(false);
  const [installStatus, setInstallStatus] = useState<EngineInstallResult | null>(null);
  // Only a command Wink could neither run nor copy falls back to the docs; an install that ran and failed keeps its Install.
  const [copyFailed, setCopyFailed] = useState(false);
  const [addingKey, setAddingKey] = useState(false);
  const gemini = current.driverKind === "antigravityAgent";
  // An install inside Wink outlives this row; one that failed keeps its retry even once its CLI is found.
  const inWink = installsInWink();
  const running = useInstallsInWink().has(current.instanceId);
  const failedInWink = useFailedInstallsInWink().has(current.instanceId) && !running && !engineReady(current);
  const notInstalled = current.snapshot.state !== "available" || failedInWink;
  useEffect(() => { setCurrent(instance); }, [instance]);
  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      let changed = false;
      const failed = await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/sign-out`, { method: "POST", body: JSON.stringify({ login: shownLogin(current.snapshot) }) })
        .then(() => false, (error) => { changed = (error as { code?: string }).code === "login-changed"; return true; });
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
      if (!changed) setError(true);
    } catch { setError(true); }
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
  const installCommand = notInstalled ? installCommandFor(current.install, current.installHost) : null;
  const install = async () => {
    if (!installCommand || busy) return;
    setBusy(true);
    setInstalling(true);
    setInstallStatus(null);
    setCopyFailed(false);
    try {
      setInstallStatus(await openEngineInstallOrCopy(current.instanceId, installCommand));
    } catch {
      setInstallStatus("failed");
      setCopyFailed(true);
    }
    finally { setBusy(false); setInstalling(false); }
  };
  const found = accounts && !notInstalled;
  const addKey = (label: "connections.addKey" | "connections.replaceKey") => <button type="button" data-add-key="" aria-expanded={addingKey} onClick={() => setAddingKey(!addingKey)}
    className={cn(ROW_BUTTON, "text-ink")}>{t(label)}</button>;
  const mark = <EngineMark instance={current} size={16} />;
  const name = <span className="min-w-0 break-words text-[14px] font-semibold text-ink">{current.displayName}</span>;
  return (
    <div data-engine-row={found ? undefined : current.instanceId} className="min-w-0">
      {found ? accounts : engineChecking(current) ? <ConnectionRow mark={mark} label={name} actions={<span aria-live="polite">{t("engines.checking")}</span>} />
      : notInstalled ? <>
        <ConnectionRow mark={mark} label={name} actions={
          <div className="flex flex-wrap items-center justify-end gap-x-3">
            <span aria-live="polite">{(busy || running) && inWink ? t("engine.installing")
              : installStatus === "opened" || installStatus === "running" ? t("engine.terminalOpened")
              : installStatus === "copied" ? t("engine.commandCopied")
                : (installStatus === "failed" || failedInWink) && !(copyFailed && current.install?.docsUrl) ? t("engines.installFailed") : t("engines.notInstalled")}</span>
            {installCommand && !(copyFailed && current.install?.docsUrl) ? <button type="button" onClick={() => void install()} disabled={busy || running}
              className={cn(ROW_BUTTON, "text-ink")}>{!window.ogb && current.installHost ? t("engines.copyInstall", { os: HOST_OS_NAME[current.installHost] }) : t("engines.install")}</button>
              : current.install?.docsUrl && <a href={current.install.docsUrl} target="_blank" rel="noreferrer"
              className={cn(ROW_BUTTON, "text-ink")}>{t("engines.install")}</a>}
            {(busy || running) && inWink && <p className="w-full text-right text-[11px] leading-[14px] text-ink-secondary/70">{t("engine.installWait")}</p>}
            {(installStatus === "opened" || installStatus === "running") && (
              <p className="w-full text-right text-[11px] leading-[14px] text-ink-secondary/70">{t(installStatus !== "running" ? "engine.pasteAndEnter" : installSignsIn(current.install) ? "engine.followSignIn" : "engine.installRunning")}</p>
            )}
            {current.install?.needsNode && installCommand?.includes("npm") && !(window.ogb?.openEngineInstall && window.ogb.platform === "win32") && (
              <p className="w-full text-right text-[11px] leading-[14px] text-ink-secondary/70">{t("engine.needsNode")}</p>
            )}
          </div>} />
      </> : isEngineConnected(current) ? <>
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
        {error && <div role="alert" className="mt-2 text-[12px] text-ink-secondary">{t("engines.didntFinish")}</div>}
      </> : (
        <>
          <SignInRow instance={current} mark={mark} name={name} beforeSignIn={keyMode ? () => chatOn("login") : undefined} onUpdated={(next) => {
            setCurrent(next);
            if (next.snapshot.authenticated === true) onConnected?.();
          }} extra={gemini && (savedKey && !keyMode ? <button type="button" onClick={() => void chatOn("key")} className={cn(ROW_BUTTON, "text-ink")}>{t("connections.useSavedKey")}</button>
            : addKey("connections.addKey"))} />
          {gemini && <Fold open={addingKey}><GeminiKeyEntry className="pb-2 pl-6 pt-1" /></Fold>}
          {error && <div role="alert" className="mt-2 text-[12px] text-ink-secondary">{t("engines.didntFinish")}</div>}
        </>
      )}
      {inWink && <InstallTilesFold open={installing || running} />}
    </div>
  );
}

export function EnginesSettings() {
  const { t } = useI18n();
  const { state, refreshInstances } = useStore();
  const groups = groupAccounts(state.instances);
  const reload = refreshInstances;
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
  // A row installing in the open list stays there until the list closes: moving it would cut its clip and drop a sign-in started on it.
  const installing = useInstallsInWink();
  const failed = useFailedInstallsInWink();
  const kept = useRef(new Set<string>());
  if (!showAll) kept.current.clear();
  else for (const row of rows) if (row.snapshot.state === "unavailable" && installing.has(row.instanceId)) kept.current.add(row.instanceId);
  const missing = rows.filter((row) => row.snapshot.state === "unavailable" || kept.current.has(row.instanceId) || failed.has(row.instanceId) && !engineReady(row));
  const installed = rows.filter((row) => !missing.includes(row));
  const hasAccounts = (instance: InstanceInfo) => ["claudeAgent", "codex", "grokAgent"].includes(instance.driverKind);
  const accountRows = (instance: InstanceInfo) => <AccountConnections key={instance.instanceId} accounts={groups.find((group) => group[0] === instance)!} reload={reload} />;
  const engineRow = (instance: InstanceInfo, accounts?: ReactNode) => <EngineRow key={instance.instanceId} instance={instance} accounts={accounts} keyMode={instance.driverKind === "antigravityAgent" && state.config?.gemini?.chatAuth === "key"}
    savedKey={instance.driverKind === "antigravityAgent" && state.config?.gemini?.configured} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* No instances yet means the first scan has not answered, not that nothing is installed. */}
      {state.instances.length === 0
        ? <div aria-hidden="true" className="h-16 animate-pulse rounded-lg bg-raised motion-reduce:animate-none" />
        : rows.length === 0 && <p className="text-[13px] text-ink-secondary">{t("engines.none")}</p>}
      {installed.map((instance) => hasAccounts(instance) && !engineChecking(instance) ? accountRows(instance) : engineRow(instance))}
      {missing.length > 0 && <>
        <button type="button" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}
          className={cn(ROW_BUTTON, "self-start")}>{t("engines.moreEngines")}</button>
        <Fold open={showAll} onOpened={() => revealOnOpen(more.current?.querySelector<HTMLElement>(":scope > *") ?? null)}>
          <div ref={more} className="flex min-w-0 flex-col gap-4">
            {missing.map((instance) => engineRow(instance, hasAccounts(instance) ? accountRows(instance) : undefined))}
          </div>
        </Fold>
      </>}
    </div>
  );
}
