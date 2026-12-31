import { useEffect, useState, type ReactNode } from "react";
import { Check } from "lucide-react";

import { needsChatSignIn, usageAccount } from "@/lib/accounts";
import { baseInstances } from "@/lib/cross-model-picker";
import { defaultModelSelection } from "@/lib/default-engine";
import { engineSignInFlow, signsInElsewhere } from "@/lib/devices-setup";
import { firstLaunchConnectInstances, supportedForSetup } from "@/lib/engine-rail";
import { useI18n } from "@/lib/i18n";
import type { StartSign } from "@/lib/start-flow";
import { useStoreSelect, type Bot, type InstanceInfo } from "@/state/store";
import { needsPaidPlan } from "../../shared/model-selection";
import { BotAvatar } from "./Avatar";
import { EngineSetup, EngineSignIn, engineChecking, needsCli, useHiddenInstall } from "./EngineSetup";
import { ProviderBrandMark } from "./ProviderIcons";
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
  return needsChatSignIn(engine, pick) ? "offline" : "ready";
}

function Setup({ row, tell }: { row: InstanceInfo; tell: (sign: StartSign) => void }) {
  const installing = useHiddenInstall(row).run?.status === "installing";
  useEffect(() => tell(installing ? "installing" : "install"), [installing]);
  return <EngineSetup instance={row} />;
}

/** Stands as long as the browser is open. */
function Waiting({ hear, children }: { hear: (waits: boolean) => void; children: ReactNode }) {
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
};

/** No AI of this bot answers yet: which one do they use, then its own sign-in. */
export function StartSignIn({ bot, words, glass, on, room, focus, tell, onReady }: Props) {
  const { t } = useI18n();
  const instances = useStoreSelect((state) => state.instances);
  const [picked, setPicked] = useState<string>();
  const [waits, setWaits] = useState(false);
  const rows = firstLaunchConnectInstances(baseInstances(instances)).filter(supportedForSetup).sort((a, b) => ORDER.indexOf(a.driverKind) - ORDER.indexOf(b.driverKind));
  const selection = (row: InstanceInfo): Bot["modelSelection"] => ({ mode: "automatic", instanceId: row.instanceId, model: row.models.default });
  const ready = (row: InstanceInfo) => startEngine(instances, selection(row)) === "ready";
  const row = rows.find((each) => each.instanceId === picked);
  const goesOn = Boolean(row && ready(row));
  // The rows show the base AI, the sign-in is its main account's.
  const main = row && usageAccount(instances, row.instanceId);
  const account = row && main && main !== row ? { ...row, instanceId: main.instanceId, loginState: main.loginState, loginOpensBrowser: main.loginOpensBrowser, loginError: main.loginError } : row;
  const missing = needsCli(row);
  const away = row && signsInElsewhere() && (missing || engineSignInFlow(row.install?.login).computerOnly);
  const sign = !row || goesOn ? "ai" : away ? "atPc" : waits ? "browser" : missing ? undefined : "allow";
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
          <button key={each.instanceId} type="button" disabled={goesOn} aria-pressed={each === row} onClick={() => setPicked(each.instanceId)}>
            <ProviderBrandMark driverKind={each.driverKind} size={30} />
            <span>{AIS.get(each.driverKind)}{ready(each) && <Check size={13} strokeWidth={2.6} aria-label={t("connections.connected")} />}</span>
          </button>
        ))}
      </div>
    </StartStep>
  );
  const name = AIS.get(row.driverKind) ?? row.displayName;
  const cancel = <StartButton quiet onClick={() => setPicked(undefined)}>{words.signIn.cancel}</StartButton>;
  return (
    <StartStep key={row.instanceId} look="slim" on={on} room={room} title={(away ? words.signIn.away : words.signIn.ask).replace("{0}", () => name)} note={away ? words.signIn.awayNote : engineChecking(row) ? t("engines.checking") : needsPaidPlan(row.snapshot) ? t("engineConnect.paid") : undefined} focus={focus}>
      <div className="start-meet" aria-hidden><ProviderBrandMark driverKind={row.driverKind} size={44} /><i /><i /><i /><BotAvatar bot={bot} size={46} state="idle" motion="none" /></div>
      {missing && !away && <Setup row={row} tell={tell} />}
      <div className="start-btns start-allow">
        {account && !missing && !away && <EngineSignIn instance={account} forceSignIn={!engineChecking(row)} buttonLabel={words.signIn.allow} buttonClassName="start-btn" row={(end) => <Waiting hear={setWaits}>{end}</Waiting>} />}
        {cancel}
      </div>
    </StartStep>
  );
}
