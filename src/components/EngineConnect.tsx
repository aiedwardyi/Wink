import { useId, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { firstLaunchConnectInstances } from "@/lib/engine-rail";
import { baseInstances } from "@/lib/cross-model-picker";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { noteInstallSignIn, useEngineInstall } from "@/lib/use-engine-install";
import { EngineNameRow, EngineSetup, EngineSignIn, engineChecking, engineReady, installCommandFor, installSignsIn, installsInWink, needsCli, openEngineInstallOrCopy, signInAccountFor, useFailedInstallsInWink, useInstallsInWink } from "./EngineSetup";
import { ProviderBrandMark } from "./ProviderIcons";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Fold } from "./Fold";
import { trackFeature, trackOnboard } from "@/lib/usage-stats";
import { InstallTilesFold } from "./InstallTilesFold";

const ORDER = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
const ACCOUNTS = { codex: "engineConnect.chatgpt", antigravityAgent: "engineConnect.google", grokAgent: "engineConnect.grok", museAgent: "engineConnect.meta" } as const;

export function EngineConnect({ instances, onRefresh, recheckOnFocus = true, tiles = false, footer }: {
  instances: InstanceInfo[];
  onRefresh: () => void | Promise<void>;
  recheckOnFocus?: boolean;
  tiles?: boolean;
  // skip: set while no AI is ready; the main button waits and this opens Wink anyway.
  footer?: { back: () => void; open: () => void; label?: MessageKey; skip?: () => void };
}) {
  const { t } = useI18n();
  const canInstall = Boolean(window.ogb?.openEngineInstall);
  // A Mac installs inside Wink: no window opens, and the row says so while it runs.
  const inWink = installsInWink();
  const commandsId = useId();
  const commandList = useRef<HTMLDivElement>(null);
  const [commands, setCommands] = useState(!canInstall);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  // The install window goes on to sign in, so a row it installed waits on that browser sign-in.
  const [signing, setSigning] = useState<Record<string, boolean>>({});
  const { attempts, begin, fail } = useEngineInstall(instances, onRefresh, recheckOnFocus);
  const engines = firstLaunchConnectInstances(baseInstances(instances)).map((instance) => instance.pickerSnapshot
    ? { ...instance, snapshot: { ...instance.snapshot, authenticated: engineReady({ ...instance, snapshot: instance.pickerSnapshot }) } }
    : instance).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  // A row keeps its place until its install ends, so the clip under it plays on when the engine is found early.
  const installingIds = useInstallsInWink();
  const failedIds = useFailedInstallsInWink();
  const landed = (instance: InstanceInfo) => instance.snapshot.state === "available" && !installingIds.has(instance.instanceId);
  const hasInstalled = engines.some(landed);
  const primary = engines.filter((instance) => hasInstalled ? landed(instance) : instance.driverKind === "claudeAgent");
  const others = engines.filter((instance) => !primary.includes(instance));
  // Sign-in lives on the rows above, so commands only cover installs.
  const missing = engines.filter((instance) => needsCli(instance) || installingIds.has(instance.instanceId));

  const install = async (instance: InstanceInfo) => {
    const id = instance.instanceId;
    if (busy[id]) return;
    const command = installCommandFor(instance.install, instance.installHost);
    if (!canInstall || !command) { trackOnboard("commands"); setCommands(true); return; }
    trackOnboard("installing", instance.driverKind);
    trackFeature("engine.connect", { kind: instance.driverKind });
    begin(id);
    setOpened((current) => ({ ...current, [id]: false }));
    setBusy((current) => ({ ...current, [id]: true }));
    try {
      const result = await openEngineInstallOrCopy(id, command);
      if (result === "copied" || result === "failed") fail(id);
      // Ended inside Wink: check now, so the row turns to its sign-in without waiting for the next poll.
      if (result === "installed" || result === "sign-in") void Promise.resolve().then(onRefresh).catch(() => {});
      if (result === "running" && installSignsIn(instance.install)) noteInstallSignIn(id);
      setSigning((current) => ({ ...current, [id]: result === "running" && installSignsIn(instance.install) }));
      if (result === "opened") {
        setOpened((current) => ({ ...current, [id]: true }));
        setCommands(true);
      }
    } catch { fail(id); }
    finally { setBusy((current) => ({ ...current, [id]: false })); }
  };

  // An install inside Wink outlives this screen: one reopened mid-install shows it, and one that failed offers its retry.
  const installing = (instance: InstanceInfo) => {
    if (inWink) return installingIds.has(instance.instanceId);
    const attempt = attempts[instance.instanceId];
    return instance.snapshot.state !== "available" && !!attempt && !attempt.failed;
  };
  // One set of tiles, under the first row still installing.
  const tilesRow = engines.find((instance) => installing(instance) || inWink && busy[instance.instanceId])?.instanceId;

  const row = (instance: InstanceInfo, recommended = false) => {
    const installed = instance.snapshot.state === "available";
    const ready = engineReady(instance);
    const checking = engineChecking(instance);
    const featured = recommended && !ready && !checking;
    const attempt = attempts[instance.instanceId];
    const working = installing(instance);
    // An install that could not start, with its command only copied, fails here alone: the shared set holds installs that ran.
    const failed = inWink ? !working && !ready && (failedIds.has(instance.instanceId) || !installed && Boolean(attempt?.failed)) : !installed && attempt?.failed;
    const signsIn = installed && !failed;
    const paste = working && opened[instance.instanceId];
    const label = checking ? t("engines.checking") : ready ? t("engineConnect.ready", { name: instance.displayName })
      : signsIn ? signing[instance.instanceId] ? t("engines.finishInBrowser") : t("engineConnect.signIn", { name: instance.displayName })
        : working ? inWink ? t("engineConnect.installing", { name: instance.displayName }) : t("engineConnect.openAgain")
          : failed ? t("engineConnect.tryAgain")
            : t("engineConnect.install", { name: instance.displayName });
    const accountKey = ACCOUNTS[instance.driverKind as keyof typeof ACCOUNTS];
    const buttonClassName = "flex w-full items-center gap-2.5 rounded-lg border border-hairline/60 px-3.5 py-2.5 text-[13px] font-medium text-ink hover:bg-control disabled:cursor-default";
    const mark = <ProviderBrandMark driverKind={instance.driverKind} size={16} />;
    const action = <span className="ml-auto shrink-0 text-[12.5px] font-semibold text-accent">{signsIn ? t("engines.signIn") : working && inWink ? t("engine.installing") : working || failed ? label : t("engines.install")}</span>;
    const content = featured || working || failed ? <>{mark}{instance.displayName}{action}</> : <>
      {mark}{label}
      <span className="ml-auto flex items-center gap-1.5 text-[11.5px] font-normal text-ink-secondary">{accountKey && t(accountKey)}{ready && <Check size={14} strokeWidth={2.5} className="text-success" />}</span>
    </>;
    // Signing in keeps the engine's name on the row, with that state's one action at the end.
    const named = (end: ReactNode) => <EngineNameRow instance={instance}>{end}</EngineNameRow>;
    const account = signInAccountFor(instances, instance);
    const help = featured && t(signsIn ? "chat.signInHelp" : inWink ? "engineConnect.noteHere" : "engineConnect.note", { name: instance.displayName });
    const helpClassName = "break-keep text-center text-[12px] leading-relaxed text-ink-secondary";
    const button = signsIn && !ready ? <EngineSignIn instance={account} forceSignIn={account.instanceId !== instance.instanceId} buttonLabel={content} buttonClassName={buttonClassName} row={named}
      note={help && <p className={`mt-1 ${helpClassName}`}>{help}</p>}
      onUpdated={(next) => { if (next.snapshot.authenticated === true) void onRefresh(); }} />
      // Launchers report spawn, not the window's end, so an open window never locks the button.
      : <button type="button" disabled={Boolean(ready || checking || busy[instance.instanceId] || inWink && working)}
      onClick={() => void install(instance)} className={buttonClassName}>{content}</button>;
    return <div key={instance.instanceId} data-engine-connect={instance.instanceId} data-onboarding-ready={ready ? "" : undefined}>
      {button}
      {!signsIn && help && <p className={`mt-2.5 ${helpClassName}`}>{help}</p>}
      {working && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{t(paste ? "engine.pasteAndEnter" : inWink ? "engine.installWait" : "engineConnect.finish")}</p>}
      {tiles && <InstallTilesFold open={instance.instanceId === tilesRow} />}
      {failed && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{t("engineConnect.didntFinish")}</p>}
    </div>;
  };

  return <div data-engine-connect-panel className="flex min-h-0 flex-col">
    <div className="-m-1 flex min-h-0 flex-col overflow-y-auto p-1 [scrollbar-width:thin]">
      {/* One keyed list, so a row that moves up keeps a sign-in already started on it. */}
      <div className="flex flex-col [&>[data-engine-connect]+[data-engine-connect]]:mt-2">
        {[...primary.map((instance) => row(instance, instance.driverKind === "claudeAgent")),
          <h2 key="others" className="my-5 flex items-center gap-3 text-[12px] text-ink-secondary before:h-px before:flex-1 before:bg-hairline/50 after:h-px after:flex-1 after:bg-hairline/50">{t("engineConnect.others")}</h2>,
          ...others.map((instance) => row(instance))]}
      </div>
      {missing.length > 0 && <Fold open={commands} onOpened={() => revealOnOpen(commandList.current?.querySelector<HTMLElement>(":scope > *") ?? null)}>
        <div ref={commandList} id={commandsId} data-engine-connect-commands className="mt-4 flex flex-col gap-2.5">
          {missing.filter((instance) => !engineChecking(instance)).map((instance) => <EngineSetup key={instance.instanceId} instance={instance} intent="cloud" />)}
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
