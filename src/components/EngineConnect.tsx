import { useId, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { claudeNeedsNewerMac, firstLaunchConnectInstances, supportedForSetup } from "@/lib/engine-rail";
import { baseInstances } from "@/lib/cross-model-picker";
import { usageAccount } from "@/lib/accounts";
import { useClaudeInstall } from "@/lib/use-claude-install";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { noteInstallSignIn, useEngineInstall } from "@/lib/use-engine-install";
import { EngineSetup, EngineSignIn, engineBadge, engineReady, installCommandFor, installSignsIn, needsCli, openEngineInstallOrCopy, useInstallPasteOwner } from "./EngineSetup";
import { EngineGuide, ENGINE_GUIDE_BUTTON, macInstallGuide } from "./EngineGuide";
import { DriveFull } from "./DriveFull";
import { ProviderBrandMark } from "./ProviderIcons";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Fold } from "./Fold";
import { trackButton, trackFeature, trackOnboard } from "@/lib/usage-stats";
import { lazyView } from "@/lib/stale-build";
import { LazyView } from "./LazyView";

const ORDER = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
const ACCOUNTS = new Map<string, MessageKey>([
  ["codex", "engineConnect.chatgpt"], ["antigravityAgent", "engineConnect.google"],
  ["grokAgent", "engineConnect.grok"], ["museAgent", "engineConnect.meta"],
]);
const InstallTiles = lazyView(() => import("./InstallTiles"));
type InstallSignIn = "browser" | "manual";

export function EngineConnect({ instances, claudeInstall, onRefresh, onVerified, recheckOnFocus = true, tiles = false, footer }: {
  instances: InstanceInfo[];
  claudeInstall?: ReturnType<typeof useClaudeInstall>;
  onRefresh: () => unknown;
  onVerified?: (instance: InstanceInfo) => void;
  recheckOnFocus?: boolean;
  tiles?: boolean;
  // skip: set while no AI is ready; the main button waits and this opens Wink anyway.
  footer?: { back: () => void; open: () => void; label?: MessageKey; skip?: () => void };
}) {
  const { t } = useI18n();
  const canInstall = Boolean(window.ogb?.openEngineInstall);
  const macInstall = canInstall && window.ogb?.platform === "darwin";
  const commandsId = useId();
  const pasteOwner = useInstallPasteOwner();
  const pasteId = (id: string) => `${commandsId}/${id}`;
  const commandList = useRef<HTMLDivElement>(null);
  const [commands, setCommands] = useState(!canInstall);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [pasteStatuses, setPasteStatuses] = useState<Record<string, "opened" | "copied" | undefined>>({});
  const [installSignIn, setInstallSignIn] = useState<Record<string, InstallSignIn | undefined>>({});
  const setInstallStep = (id: string, step: InstallSignIn | undefined) =>
    setInstallSignIn((current) => ({ ...current, [id]: step }));
  const { attempts, begin, fail } = useEngineInstall(instances, onRefresh, recheckOnFocus);
  const localInstall = useClaudeInstall(instances);
  const { begin: checkAfterInstall, check, needsCheck } = claudeInstall ?? localInstall;
  const engines = firstLaunchConnectInstances(baseInstances(instances)).map(check).map((instance) => instance.pickerSnapshot
    ? { ...instance, snapshot: { ...instance.snapshot, authenticated: engineReady({ ...instance, snapshot: instance.pickerSnapshot }) } }
    : instance).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  const olderMac = claudeNeedsNewerMac();
  const supported = engines.filter(supportedForSetup);
  const detected = supported.filter((instance) => instance.snapshot.state === "available");
  const fallback = olderMac ? "codex" : "claudeAgent";
  const primary = detected.length ? detected : supported.filter((instance) => instance.driverKind === fallback);
  const recommended = olderMac ? primary[0] : primary.find((instance) => instance.driverKind === "claudeAgent");
  const others = engines.filter((instance) => !primary.includes(instance));
  // Sign-in lives on the rows above, so commands only cover installs.
  const missing = supported.filter(needsCli);
  const guideRow = macInstall && missing.find((instance) =>
    (!olderMac || instance === recommended) && !attempts[instance.instanceId]
    && installCommandFor(instance.install, instance.installHost));
  // Account copies are hidden here, so a base row signs in its Main account.
  const signInAs = (instance: InstanceInfo) => {
    const main = !engineReady(instance) ? usageAccount(instances, instance.instanceId) : undefined;
    return main && main.instanceId !== instance.instanceId
      ? { ...instance, instanceId: main.instanceId, loginState: main.loginState, loginOpensBrowser: main.loginOpensBrowser, loginError: main.loginError } : instance;
  };

  const install = async (instance: InstanceInfo) => {
    const id = instance.instanceId;
    if (busy[id]) return;
    const resultOfPress = trackButton("engine-install", id);
    const command = installCommandFor(instance.install, instance.installHost);
    if (!canInstall || !command) { trackOnboard("commands"); setCommands(true); return; }
    trackOnboard("installing", instance.driverKind);
    trackFeature("engine.connect", { kind: instance.driverKind });
    begin(id);
    checkAfterInstall(instance);
    setPasteStatuses((current) => ({ ...current, [id]: undefined }));
    setBusy((current) => ({ ...current, [id]: true }));
    try {
      const result = await openEngineInstallOrCopy(id, command, false, pasteId(id));
      resultOfPress(macInstall && result === "copied" ? "error" : "ok");
      if (macInstall && result === "copied") fail(id);
      const browser = result === "running" && installSignsIn(instance.install);
      if (browser) noteInstallSignIn(id);
      setInstallStep(id, browser ? "browser" : "manual");
      if (result !== "running") {
        setPasteStatuses((current) => ({ ...current, [id]: result }));
        if (!macInstall) setCommands(true);
      }
    } catch (cause) { resultOfPress("error"); fail(id, cause); }
    finally { setBusy((current) => ({ ...current, [id]: false })); }
  };

  const installing = (instance: InstanceInfo) => {
    const attempt = attempts[instance.instanceId];
    return instance.snapshot.state !== "available" && !!attempt && !attempt.failed;
  };
  // One set of tiles, under the first row still installing.
  const tilesRow = engines.find(installing)?.instanceId;

  const rowClassName = "flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink";
  const secondaryClassName = "ml-auto flex items-center gap-1.5 text-[11.5px] font-normal text-ink-secondary";
  const row = (instance: InstanceInfo) => {
    const mark = <ProviderBrandMark driverKind={instance.driverKind} size={16} />;
    if (!supportedForSetup(instance)) {
      return <div key={instance.instanceId} data-engine-connect={instance.instanceId} className={rowClassName}>
        {mark}{instance.displayName}
        <span className={secondaryClassName}>{t("engineConnect.needsNewerMac")}</span>
      </div>;
    }
    const installed = instance.snapshot.state === "available";
    const ready = engineReady(instance);
    const badge = engineBadge(instance);
    const checking = badge === "checking";
    const unavailable = badge === "unavailable";
    const featured = instance === recommended && !ready && !checking && !unavailable;
    const attempt = attempts[instance.instanceId];
    const lastPaste = pasteStatuses[instance.instanceId];
    const pasteStatus = !macInstall || pasteOwner === pasteId(instance.instanceId) ? lastPaste : undefined;
    const supersededPaste = macInstall && lastPaste && !pasteStatus;
    const working = !supersededPaste && installing(instance);
    const failed = !supersededPaste && !installed && attempt?.failed;
    const signInAfterInstall = installSignIn[instance.instanceId];
    const label = ready ? t("engineConnect.ready", { name: instance.displayName })
      : installed ? signInAfterInstall === "browser" ? t("engines.finishInBrowser") : t("engineConnect.signIn", { name: instance.displayName })
        : working ? t("engineConnect.openAgain")
          : failed ? t("engineConnect.tryAgain")
            : t("engineConnect.install", { name: instance.displayName });
    const accountKey = ACCOUNTS.get(instance.driverKind);
    const installName = featured && !installed && accountKey ? `${instance.displayName} · ${t(accountKey)}` : instance.displayName;
    const macCommand = macInstall && needsCli(instance) && installCommandFor(instance.install, instance.installHost);
    if (macCommand && (instance === guideRow || working || failed)) {
      const failure = attempt?.until ? "retry" : "failed";
      const phase = pasteStatus ?? (working ? "running" : failed ? failure : null);
      const guide = macInstallGuide(t, phase ? instance.displayName : installName, phase, macCommand);
      return <div key={instance.instanceId} data-engine-connect={instance.instanceId}>
        <EngineGuide driverKind={instance.driverKind} {...guide} help={attempt?.driveFull ? <DriveFull /> : guide.help}>
          <button type="button" aria-disabled={busy[instance.instanceId] || undefined} onClick={() => void install(instance)} className={ENGINE_GUIDE_BUTTON}>
            {phase === "running" ? t("engineConnect.openAgain") : phase ? t("engineConnect.tryAgain") : t("engines.install")}
          </button>
        </EngineGuide>
        {tiles && <Fold open={instance.instanceId === tilesRow} soft keep><LazyView><InstallTiles /></LazyView></Fold>}
      </div>;
    }
    const signIn = installed && !ready && signInAs(instance);
    const cue = signIn && signInAfterInstall === "manual" && !signIn.loginState && t("engineConnect.installed");
    const buttonClassName = cue ? cn(rowClassName, PRIMARY_BUTTON, "border-transparent py-1.5 text-left leading-tight [overflow-wrap:anywhere] [&_span]:text-inherit")
      : `${rowClassName} hover:bg-control disabled:cursor-default aria-disabled:cursor-default`;
    const action = <span className="ml-auto shrink-0 text-[12.5px] font-semibold text-accent">{installed ? t("engines.signIn") : working || failed ? label : t("engines.install")}</span>;
    const title = featured || working || failed ? <>{installName}{action}</> : <>
      {label}
      <span className={secondaryClassName}>{accountKey && t(accountKey)}{ready && <Check size={14} strokeWidth={2.5} className="text-success" />}</span>
    </>;
    const content = cue ? <>
      <span className="-m-1 shrink-0 rounded-md bg-panel p-1">{mark}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2.5">{title}</span>
        <span className="block text-[12px] font-normal">{cue}</span>
      </span>
    </> : <>{mark}{title}</>;
    // Signing in keeps the engine's name on the row, with that state's one action at the end.
    const named = (end: ReactNode) => <div className={rowClassName}>
      {mark}<span className="min-w-0 truncate">{instance.displayName}</span>
      <span className="ml-auto flex shrink-0 items-center gap-3 text-[12.5px] font-semibold text-accent">{end}</span>
    </div>;
    const help = featured && !cue && !macCommand && (installed || instance.driverKind === "claudeAgent")
      && t(installed ? "chat.signInHelp" : "engineConnect.note", { name: instance.displayName });
    const helpClassName = "break-keep text-center text-[12px] leading-relaxed text-ink-secondary";
    const button = checking || unavailable ? named(t(checking ? "engines.checking" : "engines.unavailable"))
      : signIn ? <EngineSignIn instance={signIn} buttonLabel={content} buttonClassName={buttonClassName} row={named}
      requireFresh={needsCheck(instance, signIn.instanceId)}
      onStart={cue ? () => setInstallStep(instance.instanceId, undefined) : undefined}
      note={help && <p className={`mt-1 ${helpClassName}`}>{help}</p>}
      onUpdated={(next) => {
        if (!engineReady(next)) return;
        onVerified?.(next);
      }} />
      // Launchers report spawn, not the window's end, so an open window never locks the button.
      // Busy is never `disabled`: that drops the focus, and setup hands it to a control further down, which scrolls the list.
      : <button type="button" disabled={ready} aria-disabled={busy[instance.instanceId] || undefined}
      onClick={() => void install(instance)} className={buttonClassName}>{content}</button>;
    return <div key={instance.instanceId} data-engine-connect={instance.instanceId} data-onboarding-ready={ready ? "" : undefined}>
      {button}
      {!installed && help && <p className={`mt-2.5 ${helpClassName}`}>{help}</p>}
      {working && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">
        {pasteStatus === "copied" ? `${t("engine.commandCopied")} ${t("engine.pasteAndEnter")}`
          : t(pasteStatus === "opened" ? "engine.pasteAndEnter" : "engineConnect.finish")}
      </p>}
      {tiles && <Fold open={instance.instanceId === tilesRow} soft keep><LazyView><InstallTiles /></LazyView></Fold>}
      {failed && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{attempt.driveFull ? <DriveFull /> : t("engineConnect.didntFinish")}</p>}
    </div>;
  };

  return <div data-engine-connect-panel className="flex min-h-0 flex-col">
    <div className="-m-1 flex min-h-0 flex-col overflow-y-auto p-1 [scrollbar-width:thin]">
      <div className="flex flex-col gap-2">{primary.map(row)}</div>
      <h2 className="my-5 flex items-center gap-3 text-[12px] text-ink-secondary before:h-px before:flex-1 before:bg-hairline/50 after:h-px after:flex-1 after:bg-hairline/50">{t("engineConnect.others")}</h2>
      <div className="flex flex-col gap-2">{others.map(row)}</div>
      {missing.length > 0 && <Fold open={commands} onOpened={() => revealOnOpen(commandList.current?.querySelector<HTMLElement>(":scope > *") ?? null)}>
        <div ref={commandList} id={commandsId} data-engine-connect-commands className="mt-4 flex flex-col gap-2.5">
          {missing.map((instance) => <EngineSetup key={instance.instanceId} instance={instance} intent="cloud" showMacInstallNote={false}
            onInstall={window.ogb?.platform === "win32" ? () => setInstallStep(instance.instanceId, "manual") : () => checkAfterInstall(instance)} />)}
        </div>
      </Fold>}
    </div>
    {missing.length > 0 && <div className="mt-4 flex shrink-0 flex-wrap items-center justify-center gap-1">
      <button type="button" aria-expanded={commands} aria-controls={commandsId} onClick={() => setCommands((current) => !current)}
        className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("engineConnect.commands")}</button>
    </div>}
    {footer && <div className="mt-4 flex shrink-0 flex-wrap items-center justify-between gap-1">
      <button type="button" onClick={footer.back} className="rounded-xl px-3 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.back")}</button>
      <div className="flex items-center gap-1">
        {footer.skip && <button type="button" onClick={footer.skip} className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("onboarding.skipForNow")}</button>}
        <button type="button" data-engine-connect-primary disabled={Boolean(footer.skip)} onClick={footer.open} className="rounded-xl bg-accent px-4 py-2.5 text-[13px] font-semibold text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40">{t(footer.label ?? "onboarding.openOrbit")}</button>
      </div>
    </div>}
  </div>;
}
