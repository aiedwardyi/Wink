import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { firstLaunchConnectInstances } from "@/lib/engine-rail";
import { baseInstances } from "@/lib/cross-model-picker";
import { usageAccount } from "@/lib/accounts";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { useEngineInstall } from "@/lib/use-engine-install";
import { EngineSetup, EngineSignIn, engineChecking, installCommandFor, needsCli, needsSignIn, openEngineInstallOrCopy } from "./EngineSetup";
import { ProviderBrandMark } from "./ProviderIcons";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Fold } from "./Fold";
import { trackOnboard } from "@/lib/usage-stats";
import { lazyView } from "@/lib/stale-build";
import { LazyView } from "./LazyView";
import { reducedMotion } from "@/lib/phone-swipe";

const ORDER = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
const ACCOUNTS = { codex: "engineConnect.chatgpt", antigravityAgent: "engineConnect.google", grokAgent: "engineConnect.grok", museAgent: "engineConnect.meta" } as const;
const InstallTiles = lazyView(() => import("./InstallTiles"));
// Wide enough to hold the tiles beside the 460px connect card; narrower windows keep them under the list.
const SIDE_TILES = "(min-width: 1240px)";

function useSideTiles() {
  const [side, setSide] = useState(() => window.matchMedia?.(SIDE_TILES).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(SIDE_TILES);
    const flip = () => setSide(media?.matches ?? false);
    media?.addEventListener?.("change", flip);
    return () => media?.removeEventListener?.("change", flip);
  }, []);
  return side;
}

export function EngineConnect({ instances, onRefresh, recheckOnFocus = true, tiles = false, tilesHost, footer }: {
  instances: InstanceInfo[];
  onRefresh: () => void | Promise<void>;
  recheckOnFocus?: boolean;
  tiles?: boolean;
  // Where the tiles go on a wide window: a card beside this one, so nothing in here moves when they appear.
  tilesHost?: HTMLElement | null;
  // skip: set while no AI is ready; the main button waits and this opens Wink anyway.
  footer?: { back: () => void; open: () => void; label?: MessageKey; skip?: () => void };
}) {
  const { t } = useI18n();
  const canInstall = Boolean(window.ogb?.openEngineInstall);
  const commandsId = useId();
  const commandList = useRef<HTMLDivElement>(null);
  const [commands, setCommands] = useState(!canInstall);
  const [tilesUp, setTilesUp] = useState(false);
  const sideTiles = useSideTiles();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const { attempts, begin, fail } = useEngineInstall(instances, onRefresh, recheckOnFocus);
  const engines = firstLaunchConnectInstances(baseInstances(instances)).map((instance) => instance.pickerSnapshot
    ? { ...instance, snapshot: { ...instance.snapshot, authenticated: instance.pickerSnapshot.state === "available" && instance.pickerSnapshot.authenticated !== false } }
    : instance).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  const hasInstalled = engines.some((instance) => instance.snapshot.state === "available");
  const primary = engines.filter((instance) => hasInstalled ? instance.snapshot.state === "available" : instance.driverKind === "claudeAgent");
  const others = engines.filter((instance) => !primary.includes(instance));
  // Sign-in lives on the rows above, so commands only cover installs.
  const missing = engines.filter(needsCli);
  // Account copies are hidden here, so a base row signs in its Main account.
  const signInAs = (instance: InstanceInfo) => {
    const main = needsSignIn(instance) ? usageAccount(instances, instance.instanceId) : undefined;
    return main && main.instanceId !== instance.instanceId
      ? { ...instance, instanceId: main.instanceId, loginState: main.loginState, loginOpensBrowser: main.loginOpensBrowser, loginError: main.loginError } : instance;
  };

  const install = async (instance: InstanceInfo) => {
    const id = instance.instanceId;
    if (busy[id]) return;
    const command = installCommandFor(instance.install);
    if (!canInstall || !command) { trackOnboard("commands"); setCommands(true); return; }
    trackOnboard("installing", instance.driverKind);
    begin(id);
    setOpened((current) => ({ ...current, [id]: false }));
    setBusy((current) => ({ ...current, [id]: true }));
    try {
      const result = await openEngineInstallOrCopy(id, command);
      if (result === "copied") fail(id);
      if (result === "opened") {
        setOpened((current) => ({ ...current, [id]: true }));
        setCommands(true);
      }
    } catch { fail(id); }
    finally { setBusy((current) => ({ ...current, [id]: false })); }
  };

  const installing = (instance: InstanceInfo) => {
    const attempt = attempts[instance.instanceId];
    return instance.snapshot.state !== "available" && !!attempt && !attempt.failed;
  };

  const row = (instance: InstanceInfo, recommended = false) => {
    const installed = instance.snapshot.state === "available";
    const ready = installed && instance.snapshot.authenticated !== false;
    const checking = engineChecking(instance);
    const featured = recommended && !ready && !checking;
    const attempt = attempts[instance.instanceId];
    const working = installing(instance);
    const failed = !installed && attempt?.failed;
    const paste = working && opened[instance.instanceId];
    const label = checking ? t("engines.checking") : ready ? t("engineConnect.ready", { name: instance.displayName })
      : installed ? t("engineConnect.signIn", { name: instance.displayName })
        : working ? t("engineConnect.openAgain")
          : failed ? t("engineConnect.tryAgain")
            : t("engineConnect.install", { name: instance.displayName });
    const accountKey = ACCOUNTS[instance.driverKind as keyof typeof ACCOUNTS];
    const buttonClassName = "flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink hover:bg-control disabled:cursor-default";
    const mark = <ProviderBrandMark driverKind={instance.driverKind} size={16} />;
    const action = <span className="ml-auto shrink-0 text-[12.5px] font-semibold text-accent">{installed ? t("engines.signIn") : working || failed ? label : t("engines.install")}</span>;
    const content = featured ? <>{mark}{instance.displayName}{action}</> : <>
      {mark}{label}
      <span className="ml-auto flex items-center gap-1.5 text-[11.5px] font-normal text-ink-secondary">{accountKey && t(accountKey)}{ready && <Check size={14} strokeWidth={2.5} className="text-success" />}</span>
    </>;
    // Signing in keeps the engine's name on the row, with that state's one action at the end.
    const named = (end: ReactNode) => <div className="flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink">
      {mark}<span className="min-w-0 truncate">{instance.displayName}</span>
      <span className="ml-auto flex shrink-0 items-center gap-3 text-[12.5px] font-semibold text-accent">{end}</span>
    </div>;
    const help = featured && t(installed ? "chat.signInHelp" : "engineConnect.note", { name: instance.displayName });
    const helpClassName = "break-keep text-center text-[12px] leading-relaxed text-ink-secondary";
    const button = installed && !ready ? <EngineSignIn instance={signInAs(instance)} buttonLabel={content} buttonClassName={buttonClassName} row={named}
      note={help && <p className={`mt-1 ${helpClassName}`}>{help}</p>}
      onUpdated={(next) => { if (next.snapshot.authenticated === true) void onRefresh(); }} />
      // Launchers report spawn, not the window's end, so an open window never locks the button.
      : <button type="button" disabled={Boolean(ready || checking || busy[instance.instanceId])}
      onClick={() => void install(instance)} className={buttonClassName}>{content}</button>;
    return <div key={instance.instanceId} data-engine-connect={instance.instanceId} data-onboarding-ready={ready ? "" : undefined}>
      {button}
      {!installed && help && <p className={`mt-2.5 ${helpClassName}`}>{help}</p>}
      {working && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{t(paste ? "engine.pasteAndEnter" : "engineConnect.finish")}</p>}
      {failed && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{t("engineConnect.didntFinish")}</p>}
    </div>;
  };

  const installingNow = tiles && engines.some(installing);
  // Once shown, the tiles stay until their fade-out ends; with reduced motion there is no fade, so they go at once.
  const tilesShown = installingNow || (tilesUp && !reducedMotion());

  const tilesView = tilesShown && <LazyView><InstallTiles closing={!installingNow} onShown={() => setTilesUp(true)} onClosed={() => setTilesUp(false)} /></LazyView>;
  const aside = sideTiles && tilesHost;

  return <div data-engine-connect-panel className="flex min-h-0 flex-col">
    <div className="-m-1 flex min-h-0 flex-col overflow-y-auto p-1 [scrollbar-width:thin]">
      <div className="flex flex-col gap-2">{primary.map((instance) => row(instance, instance.driverKind === "claudeAgent"))}</div>
      <h2 className="my-5 flex items-center gap-3 text-[12px] text-ink-secondary before:h-px before:flex-1 before:bg-hairline/50 after:h-px after:flex-1 after:bg-hairline/50">{t("engineConnect.others")}</h2>
      <div className="flex flex-col gap-2">{others.map((instance) => row(instance))}</div>
      {missing.length > 0 && <Fold open={commands} onOpened={() => revealOnOpen(commandList.current?.querySelector<HTMLElement>(":scope > *") ?? null)}>
        <div ref={commandList} id={commandsId} data-engine-connect-commands className="mt-4 flex flex-col gap-2.5">
          {missing.filter((instance) => !engineChecking(instance)).map((instance) => <EngineSetup key={instance.instanceId} instance={instance} intent="cloud" />)}
        </div>
      </Fold>}
      {!aside && tilesView}
    </div>
    {aside && tilesView && createPortal(tilesView, aside)}
    {missing.length > 0 && <div className="mt-4 flex shrink-0 flex-wrap items-center justify-center gap-1">
      <button type="button" aria-expanded={commands} aria-controls={commandsId} onClick={() => setCommands((current) => !current)}
        className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("engineConnect.commands")}</button>
    </div>}
    {footer && <div className="mt-4 flex shrink-0 flex-wrap items-center justify-between gap-1">
      <button type="button" onClick={footer.back} className="rounded-xl px-3 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.back")}</button>
      <button type="button" data-engine-connect-primary disabled={Boolean(footer.skip)} onClick={footer.open} className="rounded-xl bg-accent px-4 py-2.5 text-[13px] font-semibold text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40">{t(footer.label ?? "onboarding.openOrbit")}</button>
    </div>}
    {footer?.skip && <div className="flex shrink-0 justify-end">
      <button type="button" onClick={footer.skip} className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("onboarding.skipForNow")}</button>
    </div>}
  </div>;
}
