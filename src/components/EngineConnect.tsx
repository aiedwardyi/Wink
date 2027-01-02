import "./EngineConnect.css";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { claudeNeedsNewerMac, firstLaunchConnectInstances, supportedForSetup } from "@/lib/engine-rail";
import { baseInstances } from "@/lib/cross-model-picker";
import { signInAs } from "@/lib/accounts";
import { engineBadgeText } from "@/lib/model-chip";
import { needsPaidPlan } from "../../shared/model-selection";
import { useClaudeInstall } from "@/lib/use-claude-install";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { noteInstallSignIn, useEngineInstall } from "@/lib/use-engine-install";
import { forgetFirstInstall, gitRowId, startFirstInstall, useFirstInstalls } from "@/lib/first-install";
import { EngineSetup, EngineSignIn, engineBadge, engineReady, installCommandFor, installSignsIn, needsCli, openEngineInstallOrCopy, useInstallPasteOwner } from "./EngineSetup";
import { EngineGuide, ENGINE_GUIDE_BUTTON, macInstallGuide } from "./EngineGuide";
import { DriveFull } from "./DriveFull";
import { ProviderBrandMark } from "./ProviderIcons";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Fold } from "./Fold";
import { trackButton, trackFeature, trackOnboard } from "@/lib/usage-stats";
import { lazyView } from "@/lib/stale-build";
import { LazyView } from "./LazyView";
import { GitLine, INSTALL_ROW, InstallRow, InstallRowText } from "./InstallRow";
import { isPhone } from "@/lib/phone-swipe";

const ORDER = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
const ACCOUNTS = new Map<string, MessageKey>([
  ["codex", "engineConnect.chatgpt"], ["antigravityAgent", "engineConnect.google"],
  ["grokAgent", "engineConnect.grok"], ["museAgent", "engineConnect.meta"],
]);
const InstallTiles = lazyView(() => import("./InstallTiles"));
type InstallSignIn = "browser" | "manual";
/** The command and what its installer prints, in the tiles' place. */
function InstallLines({ command, lines, git = [] }: { command: string; lines: string[]; git?: string[] }) {
  const line = (text: string, index: number) => <p key={index} className="animate-fade-in whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollTo?.({ top: box.current.scrollHeight }); }, [lines]);
  return (
    <div ref={box} data-install-lines="" className="mt-4 h-32 overflow-y-auto rounded-lg border border-hairline/60 bg-inset px-3.5 py-3 font-mono text-[12px] leading-[1.7] text-ink-secondary [scrollbar-width:thin]">
      {git.map(line)}
      <p className="text-ink [overflow-wrap:anywhere]"><span className="font-bold text-[var(--setup-a)]">&gt;</span> {command}</p>
      {lines.map(line)}
      <p aria-hidden="true"><span className="animate-caret font-bold text-[var(--setup-c)]">_</span></p>
    </div>
  );
}

export function EngineConnect({ instances, claudeInstall, onRefresh, onVerified, recheckOnFocus = true, tiles = false, footer }: {
  instances: InstanceInfo[];
  claudeInstall?: ReturnType<typeof useClaudeInstall>;
  onRefresh: (mode?: false) => unknown;
  onVerified?: (instance: InstanceInfo) => void;
  recheckOnFocus?: boolean;
  tiles?: boolean;
  // skip: set while no AI is ready; the main button waits and this opens Wink anyway.
  footer?: { back: () => void; open: () => void; label?: MessageKey; skip?: () => void };
}) {
  const { t } = useI18n();
  const canInstall = Boolean(window.ogb?.openEngineInstall);
  const phone = !window.ogb && isPhone();
  const macInstall = canInstall && window.ogb?.platform === "darwin";
  const commandsId = useId();
  const pasteOwner = useInstallPasteOwner();
  const pasteId = (id: string) => `${commandsId}/${id}`;
  const commandList = useRef<HTMLDivElement>(null);
  const [commands, setCommands] = useState(!canInstall && !phone);
  const [pickedCommand, setPickedCommand] = useState<{ id: string; press: number } | null>(null);
  const pendingCommand = useRef<string | null>(null);
  const revealCommand = (id?: string | null) => {
    const list = commandList.current;
    const target = id ? list?.querySelector<HTMLElement>(`[data-engine-command="${id}"]`) : list?.querySelector<HTMLElement>(":scope > *");
    revealOnOpen(target ?? null);
  };
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [pasteStatuses, setPasteStatuses] = useState<Record<string, "opened" | "copied" | undefined>>({});
  const [installSignIn, setInstallSignIn] = useState<Record<string, InstallSignIn | undefined>>({});
  const setInstallStep = (id: string, step: InstallSignIn | undefined) =>
    setInstallSignIn((current) => ({ ...current, [id]: step }));
  const { attempts, begin, fail } = useEngineInstall(instances, onRefresh, recheckOnFocus);
  const installs = useFirstInstalls(onRefresh);
  const { git, ...runs } = installs;
  const [showOthers, setShowOthers] = useState(false);
  const localInstall = useClaudeInstall(instances);
  const { begin: checkAfterInstall, check, needsCheck } = claudeInstall ?? localInstall;
  const engines = firstLaunchConnectInstances(baseInstances(instances)).map(check).map((instance) => instance.pickerSnapshot
    ? { ...instance, snapshot: { ...instance.snapshot, reason: instance.pickerSnapshot.reason, authenticated: engineReady({ ...instance, snapshot: instance.pickerSnapshot }) } }
    : instance).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  const olderMac = claudeNeedsNewerMac();
  const supported = engines.filter(supportedForSetup);
  const detected = supported.filter((instance) => instance.snapshot.state === "available");
  const fallback = olderMac ? "codex" : "claudeAgent";
  const primary = detected.length ? detected : supported.filter((instance) => instance.driverKind === fallback);
  const recommended = olderMac ? primary[0] : primary.find((instance) => instance.driverKind === "claudeAgent");
  const others = engines.filter((instance) => !primary.includes(instance));
  // Sign-in lives on the rows above, so commands only cover installs on a computer.
  const missing = phone ? [] : supported.filter(needsCli);
  const commandRows = missing.filter((instance) => runs[instance.driverKind]?.status !== "installing");
  const [asking, setAsking] = useState(false);
  const ask = async () => {
    if (asking) return;
    setAsking(true);
    try { await onRefresh(); } finally { setAsking(false); }
  };
  const askAgain = (className: string) => <button type="button" aria-disabled={asking || undefined} onClick={() => void ask()} className={cn(className, "underline-offset-2 hover:underline")}>
    {t(asking ? "engines.checking" : "engineConnect.tryAgain")}
  </button>;
  const badges = supported.map(engineBadge);
  // A row that gave up carries its own, and an AI that is ready needs none.
  const askBelow = detected.length > 0 && !badges.includes("checking") && !badges.includes("unavailable") && !supported.some(engineReady);
  const install = async (instance: InstanceInfo) => {
    const id = instance.instanceId;
    if (busy[id]) return;
    const resultOfPress = trackButton("engine-install", id);
    const command = installCommandFor(instance.install, instance.installHost);
    if (!canInstall || !command) {
      trackOnboard("commands");
      setPickedCommand((current) => ({ id, press: (current?.press ?? 0) + 1 }));
      if (commands && !hiddenInstall) revealCommand(id);
      else {
        pendingCommand.current = id;
        setCommands(true);
      }
      return;
    }
    trackOnboard("installing", instance.driverKind);
    trackFeature("engine.connect", { kind: instance.driverKind });
    await start(instance, command, resultOfPress);
  };

  const start = async (instance: InstanceInfo, command: string, resultOfPress?: ReturnType<typeof trackButton>) => {
    checkAfterInstall(instance);
    setShowOthers(false);
    // The window, for a PC where the hidden install cannot start.
    const openWindow = () => void openInstallWindow(instance, command, resultOfPress);
    const signIn = installSignsIn(instance.install) ? (engineReady(instance) ? instance : signInAs(instances, instance)).instanceId : undefined;
    if (await startFirstInstall(instance, signIn, openWindow)) resultOfPress?.("ok");
  };

  const openInstallWindow = async (instance: InstanceInfo, command: string, resultOfPress?: ReturnType<typeof trackButton>) => {
    const id = instance.instanceId;
    begin(id);
    setPasteStatuses((current) => ({ ...current, [id]: undefined }));
    setBusy((current) => ({ ...current, [id]: true }));
    try {
      const result = await openEngineInstallOrCopy(id, command, false, pasteId(id));
      resultOfPress?.(macInstall && result === "copied" ? "error" : "ok");
      if (macInstall && result === "copied") fail(id);
      const browser = result === "running" && installSignsIn(instance.install);
      if (browser) noteInstallSignIn(id);
      setInstallStep(id, browser ? "browser" : "manual");
      if (result !== "running") {
        setPasteStatuses((current) => ({ ...current, [id]: result }));
        if (!macInstall) setCommands(true);
      }
    } catch (cause) { resultOfPress?.("error"); fail(id, cause); }
    finally { setBusy((current) => ({ ...current, [id]: false })); }
  };

  const installing = (instance: InstanceInfo) => {
    if (runs[instance.driverKind]?.status === "installing") return true;
    const attempt = attempts[instance.instanceId];
    return instance.snapshot.state !== "available" && !!attempt && !attempt.failed;
  };
  // One set of tiles, under the first row still installing.
  const tilesRow = engines.find(installing)?.instanceId;
  const gitRow = gitRowId(installs, engines);
  const hiddenInstall = Object.values(runs).some((run) => run.status === "installing");
  // While one installs, the AIs nobody is installing make room for the tiles.
  const folded = hiddenInstall && !showOthers
    ? engines.filter((instance) => !installing(instance) && instance.snapshot.state !== "available" && !runs[instance.driverKind]) : [];
  const shown = engines.filter((instance) => !folded.includes(instance));
  const shownOthers = others.filter((instance) => shown.includes(instance));
  const gitUnderRow = git && engines.some((instance) => instance.instanceId === gitRow && instance.snapshot.state === "available");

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
    if (phone && needsCli(instance)) {
      return <div key={instance.instanceId} data-engine-connect={instance.instanceId} className={rowClassName}>
        {mark}{instance.displayName}
        <span className={secondaryClassName}>{t("engines.signInFromComputer")}</span>
      </div>;
    }
    const installed = instance.snapshot.state === "available";
    const ready = engineReady(instance);
    const badge = engineBadge(instance);
    const checking = badge === "checking";
    const unavailable = badge === "unavailable";
    const featured = instance === recommended && !ready && !checking && !unavailable;
    const run = runs[instance.driverKind];
    const withGit = instance.instanceId === gitRow ? git : undefined;
    const attempt = attempts[instance.instanceId];
    const lastPaste = pasteStatuses[instance.instanceId];
    const pasteStatus = !macInstall || pasteOwner === pasteId(instance.instanceId) ? lastPaste : undefined;
    const supersededPaste = macInstall && lastPaste && !pasteStatus;
    const hidden = run?.status === "installing";
    const hiddenFailed = !installed && run?.status === "failed";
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
    if (macCommand && !hidden && (working || failed)) {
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
    const signIn = installed && !ready && signInAs(instances, instance);
    const cue = signIn && (signInAfterInstall === "manual" || run?.status === "installed") && !signIn.loginState && t("engineConnect.installed");
    const state = cue ? "done" : featured && !installed && !working && !failed ? "idle" : undefined;
    const buttonClassName = state ? cn(INSTALL_ROW, cue ? cn(PRIMARY_BUTTON, "border-transparent") : "hover:bg-control")
      : `${rowClassName} hover:bg-control disabled:cursor-default aria-disabled:cursor-default`;
    const action = <span className="ml-auto shrink-0 text-[12.5px] font-semibold text-accent">{installed ? t("engines.signIn") : working || failed ? label : t("engines.install")}</span>;
    const title = featured || working || failed ? <>{installName}{action}</> : <>
      {label}
      <span className={secondaryClassName}>{accountKey && t(accountKey)}{ready && <Check size={14} strokeWidth={2.5} className="text-success" />}</span>
    </>;
    const text = {
      idle: { line: instance.driverKind === "claudeAgent" ? t("engineConnect.paid") : accountKey ? t(accountKey) : "", end: t("engines.install") },
      done: { line: t("engineConnect.installed"), end: t("engines.signIn") },
    };
    const content = state ? <InstallRowText kind={instance.driverKind} state={state} title={instance.displayName} {...text[state]} /> : <>{mark}{title}</>;
    // Signing in keeps the engine's name on the row, with that state's one action at the end.
    const named = (end: ReactNode) => <div className={rowClassName}>
      {mark}<span className="min-w-0 truncate">{instance.displayName}</span>
      <span className="ml-auto flex shrink-0 items-center gap-3 text-[12.5px] font-semibold text-accent">{end}</span>
    </div>;
    const help = installed && needsPaidPlan(instance.snapshot) ? t("engineConnect.paid")
      : featured && installed && !state && t("chat.signInHelp", { name: instance.displayName });
    const helpClassName = "break-keep text-center text-[12px] leading-relaxed text-ink-secondary";
    const lines = run && [...(run.download ? [t("engineConnect.downloading", { name: instance.displayName, ...run.download })] : []), ...run.lines];
    const button = run && (hidden || hiddenFailed) ? <InstallRow instance={instance} run={run} git={withGit} onTryAgain={() => void install(instance)} />
      : unavailable ? named(<>{!asking && engineBadgeText(instance.snapshot, badge, t)}{askAgain("")}</>)
      : checking ? named(engineBadgeText(instance.snapshot, badge, t))
      : signIn ? <EngineSignIn instance={signIn} buttonLabel={content} buttonClassName={buttonClassName} row={named}
      requireFresh={needsCheck(instance, signIn.instanceId)}
      onStart={cue ? () => { setInstallStep(instance.instanceId, undefined); forgetFirstInstall(instance.driverKind); } : undefined}
      note={help && <p className={`mt-1 ${helpClassName}`}>{help}</p>}
      onUpdated={(next) => {
        if (!engineReady(next)) return;
        forgetFirstInstall(instance.driverKind);
        onVerified?.(next);
      }} />
      // Launchers report spawn, not the window's end, so an open window never locks the button.
      // Busy is never `disabled`: that drops the focus, and setup hands it to a control further down, which scrolls the list.
      : <button type="button" disabled={ready} aria-disabled={busy[instance.instanceId] || undefined}
      onClick={() => void install(instance)} className={buttonClassName}>{content}</button>;
    return <div key={instance.instanceId} data-engine-connect={instance.instanceId} data-onboarding-ready={ready ? "" : undefined}>
      {button}
      {working && !hidden && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">
        {pasteStatus === "copied" ? `${t("engine.commandCopied")} ${t("engine.pasteAndEnter")}`
          : t(pasteStatus === "opened" ? "engine.pasteAndEnter" : "engineConnect.finish")}
      </p>}
      {tiles && <Fold open={instance.instanceId === tilesRow && !(commands && hidden)} soft keep><LazyView><InstallTiles /></LazyView></Fold>}
      <Fold open={commands && (hidden || hiddenFailed || Boolean(withGit && withGit.status !== "installed"))} soft keep><InstallLines command={installCommandFor(instance.install, instance.installHost) ?? ""} lines={lines ?? []} git={withGit?.lines} /></Fold>
      {withGit && installed && <GitLine name={instance.displayName} git={withGit} />}
      {failed && <p role="status" className="mt-1.5 text-center text-[12px] text-ink-secondary">{attempt.driveFull ? <DriveFull /> : t("engineConnect.didntFinish")}</p>}
    </div>;
  };

  return <div data-engine-connect-panel className="flex min-h-0 flex-col" style={{ "--more-rows": shown.length - 1 + (gitUnderRow ? 0.5 : 0) } as CSSProperties}>
    <div className="-m-1 flex min-h-0 flex-col overflow-y-auto p-1 [scrollbar-width:thin]">
      <div className="flex flex-col gap-2">{primary.map((instance) => <Fold key={instance.instanceId} open={!folded.includes(instance)} soft>{row(instance)}</Fold>)}</div>
      <Fold open={!hiddenInstall || showOthers} soft><h2 className="my-5 flex items-center gap-3 text-[12px] text-ink-secondary before:h-px before:flex-1 before:bg-hairline/50 after:h-px after:flex-1 after:bg-hairline/50">{t("engineConnect.others")}</h2></Fold>
      <div className="flex flex-col">{others.map((instance) => <Fold key={instance.instanceId} open={!folded.includes(instance)} soft>
        <div className={cn("transition-[padding]", instance !== shownOthers.at(-1) && "pb-2", hiddenInstall && !showOthers && instance === shownOthers[0] && shown.length > shownOthers.length && "pt-2")}>{row(instance)}</div>
      </Fold>)}</div>
      {missing.length > 0 && <Fold open={commands && !hiddenInstall} onOpened={() => { const id = pendingCommand.current; pendingCommand.current = null; revealCommand(id); }}>
        <div ref={commandList} id={commandsId} data-engine-connect-commands className="mt-4 flex flex-col gap-2.5">
          {commandRows.map((instance) => {
            const marked = pickedCommand?.id === instance.instanceId ? pickedCommand.press : undefined;
            return <div key={instance.instanceId} data-engine-command={instance.instanceId} data-engine-command-marked={marked} className={cn("relative rounded-xl transition-shadow", marked && "ring-2 ring-accent/70")}>
              {marked && <span key={marked} aria-hidden="true" className="arrival-glow pointer-events-none absolute -inset-1 rounded-xl" />}
              <EngineSetup instance={instance} copyOnly={Boolean(runs[instance.driverKind])}
                onInstall={() => void start(instance, installCommandFor(instance.install, instance.installHost)!)} />
            </div>;
          })}
        </div>
      </Fold>}
    </div>
    {(missing.length > 0 || gitUnderRow || askBelow) && <div className="mt-4 flex shrink-0 flex-wrap md:mt-3 short:mt-2 items-center justify-center gap-1">
      {askBelow && askAgain("px-2 py-1 text-[12px] text-ink-secondary hover:text-ink")}
      {(missing.length > 0 || gitUnderRow) && <button type="button" aria-expanded={commands} aria-controls={commandsId} onClick={() => { pendingCommand.current = null; if (commands) setPickedCommand(null); setCommands((current) => !current); }}
        className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t(commands ? "engineConnect.hideCommands" : "engineConnect.commands")}</button>}
      {(folded.length > 0 || (hiddenInstall && showOthers)) && <button type="button" aria-expanded={showOthers} onClick={() => setShowOthers((current) => !current)}
        className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("engineConnect.others")}</button>}
    </div>}
    {footer && <div className="mt-4 flex shrink-0 flex-wrap md:mt-3 short:mt-2 items-center justify-between gap-1">
      <button type="button" onClick={footer.back} className="rounded-lg px-3 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.back")}</button>
      <div className="flex items-center gap-1">
        {footer.skip && <button type="button" onClick={footer.skip} className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("onboarding.skipForNow")}</button>}
        <button type="button" data-engine-connect-primary disabled={Boolean(footer.skip)} onClick={footer.open} className="rounded-lg bg-accent px-4 py-2.5 text-[13px] font-semibold text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40">{t(footer.label ?? "onboarding.openOrbit")}</button>
      </div>
    </div>}
  </div>;
}
