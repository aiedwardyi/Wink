import { useEffect, useState, type ReactNode } from "react";
import { Check } from "lucide-react";

import { needsChatSignIn, signInAs, usageAccount } from "@/lib/accounts";
import { baseInstances } from "@/lib/cross-model-picker";
import { defaultModelSelection } from "@/lib/default-engine";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { firstLaunchConnectInstances, supportedForSetup } from "@/lib/engine-rail";
import { cancelFirstInstall } from "@/lib/first-install";
import { useI18n } from "@/lib/i18n";
import { noAiYet } from "@/lib/no-ai-yet";
import type { StartSign } from "@/lib/start-flow";
import { useStoreSelect, type Bot, type InstanceInfo } from "@/state/store";
import { needsPaidPlan } from "../../shared/model-selection";
import { UPDATE_REASONS, UpdateBar } from "./AiUpdates";
import { BotAvatar } from "./Avatar";
import { EngineSetup, EngineSignIn, engineChecking, installCommandFor, needsCli, openEngineInstallOrCopy, useHiddenInstall } from "./EngineSetup";
import { ProviderBrandMark } from "./ProviderIcons";
import { signWords } from "./start-signs";
import { StartButton, StartStep } from "./StartStep";
import type { startWords } from "./start-words";
import type { StartGlass } from "./use-start-glass";

/** By the names people know them by, in the order of the connect page. */
const AIS = new Map([["claudeAgent", "Claude"], ["codex", "ChatGPT"], ["antigravityAgent", "Gemini"], ["grokAgent", "Grok"], ["museAgent", "Muse"]]);
const ORDER = [...AIS.keys()];

export function startEngine(instances: InstanceInfo[], selection: Bot["modelSelection"]) {
  const pick = selection.instanceId ? selection : defaultModelSelection(instances);
  const engine = pick && usageAccount(instances, pick.instanceId);
  if (!engine || !pick) return !instances.length || instances.some((row) => row.snapshot.state === "checking") ? "checking" : "offline";
  if (engine.snapshot.state === "checking" || engine.loginState === "pending") return "checking";
  if (engine.snapshot.state !== "available") return "offline";
  return needsChatSignIn(engine, pick, false, instances.find((row) => row.instanceId === pick.instanceId)) ? "offline" : "ready";
}

function Setup({ row, tell }: { row: InstanceInfo; tell: (sign: StartSign) => void }) {
  const installing = useHiddenInstall(row).run?.status === "installing";
  useEffect(() => tell(installing ? "installing" : "install"), [installing]);
  return <EngineSetup instance={row} />;
}

/** Somebody's first AI: no command to copy, and a stop says what to do next. */
function Install({ row, name, bot, tell, hear, leave }: { row: InstanceInfo; name: string; bot: Bot; tell: Props["tell"]; hear: (installs: boolean) => void; leave: () => void }) {
  const { locale, t } = useI18n();
  const { run, start } = useHiddenInstall(row, false);
  const [note, setNote] = useState<string>();
  const installing = run?.status === "installing";
  useEffect(() => {
    tell(installing ? "installing" : "install");
    hear(installing);
    return () => hear(false);
  }, [installing]);
  const stopped = signWords("y_again", locale, bot.name);
  const openWindow = () => void openEngineInstallOrCopy(row.instanceId, installCommandFor(row.install, row.installHost) ?? "", true)
    .then((how) => setNote(t(how === "copied" ? "engine.pasteAndEnter" : "engineConnect.finish")), () => setNote(stopped));
  const why = run?.reason === "offline" ? t("engineConnect.goOnline") : run?.reason === "space" ? t("engineConnect.freeSpace") : run?.reason === "blocked" ? t(UPDATE_REASONS.blocked) : stopped;
  const says = installing ? `${t("engineConnect.installing", { name })}\n${t("engineConnect.takes")}` : run?.status === "failed" ? why : note;
  return (
    <>
      {says && <p role="status">{says}</p>}
      {installing && <UpdateBar percent={run.percent} full={run.stage === "install"} />}
      <div className="start-btns start-allow">
        {!installing && <StartButton onClick={() => {
          setNote(undefined);
          start(openWindow);
        }}>{t(says ? "engineConnect.tryAgain" : "engines.install")}</StartButton>}
        <StartButton quiet onClick={() => {
          void cancelFirstInstall(row);
          leave();
        }}>{t("engines.cancel")}</StartButton>
      </div>
    </>
  );
}

/** Stands as long as the browser is open. */
export function Waiting({ hear, children }: { hear: (waits: boolean) => void; children: ReactNode }) {
  useEffect(() => {
    hear(true);
    return () => hear(false);
  }, []);
  return <div className="start-btns">{children}</div>;
}

type Props = {
  bot: Bot;
  words: ReturnType<typeof startWords>;
  glass: StartGlass;
  on: boolean;
  room: number;
  focus: boolean;
  tell: (sign: StartSign) => void;
  /** This AI answers now. `failed`: the bot could not move to it. */
  onReady: (selection: Bot["modelSelection"], failed: () => void) => void;
  onCancel: (cancelled: boolean) => void;
};

/** No AI of this bot answers yet: which one do they use, then its own sign-in. */
export function StartSignIn({ bot, words, glass, on, room, focus, tell, onReady, onCancel }: Props) {
  const { t } = useI18n();
  const instances = useStoreSelect((state) => state.instances);
  const [picked, setPicked] = useState<string>();
  const [waits, setWaits] = useState(false);
  const [installs, setInstalls] = useState(false);
  const rows = firstLaunchConnectInstances(baseInstances(instances)).filter(supportedForSetup).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  const selection = (row: InstanceInfo): Bot["modelSelection"] => ({ mode: "automatic", instanceId: row.instanceId, model: row.models.default });
  const ready = (row: InstanceInfo) => startEngine(instances, selection(row)) === "ready";
  const row = rows.find((each) => each.instanceId === picked);
  const goesOn = Boolean(row && ready(row));
  // The rows show the base AI, the sign-in is its main account's.
  const account = row && signInAs(instances, row);
  // Its row can come before its install has ended.
  const missing = needsCli(row) || installs;
  const first = noAiYet(instances);
  const away = row && signsInElsewhere() && (missing || engineSignInFlow(row.install?.login).computerOnly);
  const sign = !row ? "ai" : goesOn ? undefined : away ? "atPc" : waits ? "browser" : missing ? undefined : "allow";
  useEffect(() => {
    if (sign) tell(sign);
  }, [sign]);
  useEffect(() => {
    if (row && goesOn) onReady(selection(row), () => setPicked(undefined));
  }, [picked, goesOn]);

  if (!row || goesOn) return (
    <StartStep glass={glass} on={on} room={room} title={words.steps.ai.title} focus={focus}>
      <div className="start-coins">
        {rows.map((each) => (
          <button key={each.instanceId} type="button" disabled={goesOn} aria-pressed={each === row} onClick={() => { onCancel(false); setPicked(each.instanceId); }}>
            <ProviderBrandMark driverKind={each.driverKind} size={30} />
            <span>{AIS.get(each.driverKind)}{ready(each) && <Check size={13} strokeWidth={2.6} aria-label={t("connections.connected")} />}</span>
          </button>
        ))}
      </div>
    </StartStep>
  );
  const name = AIS.get(row.driverKind) ?? row.displayName;
  const cancel = <StartButton quiet onClick={() => { onCancel(true); setPicked(undefined); }}>{words.signIn.cancel}</StartButton>;
  return (
    <StartStep key={row.instanceId} look="slim" on={on} room={room} title={(away ? words.signIn.away : words.signIn.ask).replace("{0}", () => name)} note={away ? words.signIn.awayNote : engineChecking(row) ? t("engines.checking") : needsPaidPlan(row.snapshot) ? t("engineConnect.paid") : undefined} focus={focus}>
      <div className="start-meet" aria-hidden><ProviderBrandMark driverKind={row.driverKind} size={44} /><i /><i /><i /><BotAvatar bot={bot} size={46} state="idle" motion="none" /></div>
      {missing && !away && (first ? <Install row={row} name={name} bot={bot} tell={tell} hear={setInstalls} leave={() => { onCancel(true); setPicked(undefined); }} /> : <Setup row={row} tell={tell} />)}
      {!(missing && !away && first) && <div className="start-btns start-allow" data-first={first || undefined}>
        {account && !missing && !away && <EngineSignIn instance={account} onStart={() => onCancel(false)} onCancel={() => onCancel(true)} forceSignIn={!engineChecking(row)} buttonLabel={first && account.loginState === "failed" ? t("engineConnect.tryAgain") : words.signIn.allow} buttonClassName="start-btn" row={(end) => <Waiting hear={setWaits}>{end}</Waiting>} />}
        {cancel}
      </div>}
    </StartStep>
  );
}
