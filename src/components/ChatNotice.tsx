import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { accountReady, needsSignIn, usageAccount } from "@/lib/accounts";
import { pickerRows } from "@/lib/cross-model-picker";
import { isFriendsEngine } from "@/lib/engine-rail";
import { useI18n } from "@/lib/i18n";
import { isShownMessage } from "@/lib/shown-message";
import { api, useStoreDispatch, type AppState, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { needsPaidPlan } from "../../shared/model-selection";
import { engineBadge, engineOffline } from "./EngineSetup";
import { ENGINE_GUIDE_BUTTON } from "./EngineGuide";
import { AccountSignInCard, SignInCard } from "./SignInCard";
import { UsageWaitCard } from "./UsageWaitCard";

declare global {
  interface WindowEventMap {
    "orbit:model-picker": CustomEvent<{ id: string; open: boolean }>;
  }
}

function canChoose(instances: InstanceInfo[], bot: Bot, modelOnly?: boolean) {
  const current = bot.modelSelection;
  return pickerRows(instances, current).some(({ instance, cells }) => {
    const same = instance.instanceId === current.instanceId;
    if (same && !modelOnly) return false;
    const target = usageAccount(instances, instance.instanceId);
    return target && accountReady(target) && engineBadge(instance) === "ready" &&
      cells.some(cell => !cell.offList && cell.options.some(option => !same || option.id !== current.model));
  });
}

function ChooseModel() {
  const { t } = useI18n();
  const picker = useRef<string | null>(null);
  useEffect(() => {
    const onPicker = (event: WindowEventMap["orbit:model-picker"]) => {
      const { open, id } = event.detail;
      if (open && picker.current === "") picker.current = id;
      if (!open && picker.current === id) picker.current = null;
    };
    window.addEventListener("orbit:model-picker", onPicker);
    return () => {
      window.removeEventListener("orbit:model-picker", onPicker);
      // A wait can arrive after opening the picker. Changing models would cancel it.
      if (picker.current) window.dispatchEvent(new Event("orbit:close-model-picker"));
    };
  }, []);
  return <button type="button" className={ENGINE_GUIDE_BUTTON} onClick={() => {
    picker.current = "";
    window.dispatchEvent(new Event("orbit:open-model-picker"));
  }}>{t("model.choose")}</button>;
}

function matchesSource(account: InstanceInfo, source?: string) {
  return !source || source === account.instanceId || source === account.accountOf || source === account.driverKind;
}

type SignIn = { id: string; rejection?: { wasComplete: boolean; sawSignOut: boolean; loginGeneration?: number } };

function noticeHistory() {
  const closed = new Set<string>();
  const signIns = new Map<string, SignIn>();
  const resolved = new Set<string>();
  const watchers = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const notify of watchers) notify();
  };
  const subscribe = (notify: () => void) => {
    watchers.add(notify);
    return () => { watchers.delete(notify); };
  };
  const dismiss = (key: string, id?: string) => () => {
    closed.add(key);
    if (id && !signIns.has(key)) signIns.set(key, { id });
    changed();
  };
  const reopen = (key: string) => () => {
    closed.delete(key);
    changed();
  };
  return { closed, signIns, resolved, dismiss, reopen, changed, subscribe, snapshot: () => version };
}

// Group visits and phone swipes replace the view, but keep the same store.
const histories = new WeakMap<ReturnType<typeof useStoreDispatch>, ReturnType<typeof noticeHistory>>();

export function useChatNoticeHistory(state?: Pick<AppState, "hydrated" | "connected" | "instances">) {
  const dispatch = useStoreDispatch();
  if (!histories.has(dispatch)) histories.set(dispatch, noticeHistory());
  const history = histories.get(dispatch)!;
  const instances = state?.hydrated && state.connected ? state.instances : undefined;
  useLayoutEffect(() => {
    if (!instances) return;
    const { signIns, resolved, closed } = history;
    for (const [key, { id, rejection }] of signIns) {
      const row = instances.find(item => item.instanceId === id);
      if (!row || engineOffline(row)) continue;
      if (rejection) {
        // A stored token can still look ready after a sign-in error.
        if (needsSignIn(row)) rejection.sawSignOut = true;
        if (row.loginState !== "complete") rejection.wasComplete = false;
        const signedIn = row.loginState === "complete" ? !rejection.wasComplete || rejection.sawSignOut || row.loginGeneration !== rejection.loginGeneration : !row.loginState && rejection.sawSignOut;
        if (!signedIn) continue;
      }
      if (!accountReady(row)) continue;
      signIns.delete(key);
      closed.delete(key);
      if (rejection) resolved.add(key);
      history.changed();
    }
  }, [history, instances]);
  return history;
}

export type ChatNoticeRow = "docked" | "dismissed" | "read-only";
type ChatNotice = { bar?: ReactNode; row?: ChatNoticeRow; rejected?: boolean; reopen?: () => void };

function useSignOutSwitch(bot: Bot, instances: InstanceInfo[], account: InstanceInfo | undefined) {
  const path = account && `/api/bots/${bot.id}/tasks/${bot.threadId}/${encodeURIComponent(account.instanceId)}/recover-account`;
  const ready = path && instances.filter(row => row.loginState !== "pending" && accountReady(row)).map(row => row.instanceId).join(",");
  const [declined, setDeclined] = useState<string>();
  useEffect(() => {
    setDeclined(undefined);
    if (!path) return;
    let active = true;
    void api(path, { method: "POST" }).catch(() => null).then(result => {
      if (active && !result?.switched) setDeclined(path);
    });
    return () => { active = false; };
  }, [path, ready]);
  return path && declined !== path;
}

export function useChatNotice({ bot, state, last, question, engine, showSignIn, keyMode, paused, onRetry }: {
  bot: Bot;
  state: Pick<AppState, "instances" | "hydrated" | "connected" | "pendingQueued" | "acceptedSends" | "selectedId">;
  last?: Message;
  question?: Message;
  engine?: InstanceInfo;
  showSignIn: boolean;
  keyMode: boolean;
  paused: boolean;
  onRetry?: () => void;
}): ChatNotice {
  const { t } = useI18n();
  const { instances } = state;
  const tool = last?.role === "bot" && last.kind === "activity" && isShownMessage(last) && last.tool?.name.startsWith("error:") ? last.tool : undefined;
  const turn = last?.turnModel ?? question?.turnModel;
  const sourceId = tool?.engineId ?? turn?.instanceId;
  // These two lines carry their own fix: a sign-in stands beside them, never in their place.
  const own = tool?.folder || tool?.safetyRefusal;
  const login = !own && !tool?.otherPc && (tool?.signIn || tool?.setup || tool?.accountId);
  const identify = (account: InstanceInfo, ...parts: unknown[]) => JSON.stringify([bot.id, bot.threadId, account.instanceId, ...parts]);
  const refusal = login && tool?.signIn && !keyMode && (engine?.driverKind === "museAgent" || engine?.driverKind === "antigravityAgent") &&
    (!tool.accountId || tool.accountId === engine.instanceId) && matchesSource(engine, sourceId)
    ? identify(engine, "sign-in", last?.id) : undefined;
  const history = useChatNoticeHistory(state);
  useSyncExternalStore(history.subscribe, history.snapshot, history.snapshot);
  const rejected = Boolean(refusal && !history.resolved.has(refusal));
  useLayoutEffect(() => {
    if (!refusal || !engine || !state.hydrated || !state.connected || engineOffline(engine) ||
        history.resolved.has(refusal) || history.signIns.has(refusal)) return;
    const rejection = { wasComplete: engine.loginState === "complete", sawSignOut: needsSignIn(engine), loginGeneration: engine.loginGeneration };
    history.signIns.set(refusal, { id: engine.instanceId, rejection });
  }, [history, refusal, engine, state.hydrated, state.connected]);
  const live = state.hydrated && state.connected && !paused && !bot.pendingModelSelection &&
    !state.pendingQueued[bot.threadId]?.length && !state.acceptedSends[bot.threadId]?.length && !question?.queued;
  const switching = useSignOutSwitch(bot, instances, live && instances.length > 1 && !keyMode && !tool?.otherPc &&
    engine && (engine.accountMain || engine.driverKind === "museAgent") && !engine.drain && engine.loginState !== "pending" &&
    (engine.accountState === "stopped" || (showSignIn && (needsPaidPlan(engine.snapshot) ||
      (engine.snapshot.authenticated === false && (!engine.accountOf || engine.accountOf === engine.instanceId)))))
    ? engine : undefined);
  if (switching) return { row: login ? "docked" : undefined };
  const row = tool?.safetyRefusal && (!live || tool.otherPc) ? "read-only" : undefined;
  if (own && (!live || !showSignIn || keyMode || !engine || engine.drain || accountReady(engine))) return { row };
  if (!login && !showSignIn && !tool?.usageLimit) return {};
  if (keyMode && (login || showSignIn)) return {};
  if (!live) return { row: tool?.signIn || tool?.usageLimit || tool?.accountId ? "read-only" : undefined, rejected };
  const target = login && tool?.accountId ? instances.find(row => row.instanceId === tool.accountId) : engine;
  if (!engine) return {};
  // A spare that is offline or being removed can't be signed in: the account the bot runs on still can.
  const failedLogin = login && target && (target === engine || !(engineOffline(target) || target.drain)) && matchesSource(target, sourceId) &&
    (engine.accountOf ?? engine.instanceId) === (target.accountOf ?? target.instanceId);
  const account = failedLogin ? target : engine;
  if ((engineOffline(account) && !showSignIn) || account.drain) return {};
  const retry = question?.text ? onRetry : undefined;
  if (!keyMode && (rejected || !accountReady(account)) && (failedLogin ? tool?.signIn || tool?.accountId || needsSignIn(account) : showSignIn)) {
    const key = refusal ?? identify(account, "sign-in", failedLogin ? last?.id : undefined);
    if (history.closed.has(key)) return { row, rejected, reopen: history.reopen(key) };
    const onDismiss = history.dismiss(key, account.instanceId);
    const bar = failedLogin && tool?.accountId && !rejected
      ? <AccountSignInCard key={key} instance={account} onDismiss={onDismiss} />
      : <SignInCard key={key} instance={account} rejected={rejected} onDismiss={onDismiss} onRetry={failedLogin && tool?.signIn ? retry : undefined}
          help={failedLogin ? t("chat.signInRetryHelp") : t("chat.signInHelp", { name: bot.name })} />;
    return { bar, row: failedLogin ? "docked" : row };
  }
  if (tool?.otherPc) return { row: "read-only" };
  const wait = tool?.usageWait;
  if (!tool?.usageLimit || !sourceId || !matchesSource(account, sourceId) || login) return {};
  if (wait && (wait.state !== "manual" || wait.account || wait.scanning || wait.cancelable === false)) return {};
  if (turn && turn.model !== bot.modelSelection.model) return {};
  const key = identify(account, "limit", last?.id, sourceId, tool.usageLimit.ownerDeviceId, tool.usageLimit.resetsAt, tool.usageLimit.model, wait?.id, wait?.ownerDeviceId);
  if (history.closed.has(key)) return { row: "dismissed", reopen: history.reopen(key) };
  const choose = !wait && state.selectedId === bot.id && canChoose(instances, bot, tool.usageLimit.model || tool.usageLimit.planModel);
  return {
    row: "docked",
    bar: <UsageWaitCard key={key} botId={bot.id} driverKind={account.driverKind} message={tool.name.slice(6).trim()} receivedAt={last?.at}
      usageLimit={tool.usageLimit} usageWait={wait} identities={instances.map(instance => instance.snapshot.account)}
      onDismiss={history.dismiss(key)} onRetry={retry} chooser={choose && <ChooseModel />} />,
  };
}

export function chatErrorActions(tool: NonNullable<Message["tool"]>, instances: InstanceInfo[], engine: InstanceInfo | undefined, keyMode: boolean, sourceId?: string, retry?: () => void, rejected = false) {
  const bound = Boolean(tool.accountId);
  const original = tool.engineId ?? sourceId;
  const setup = tool.signIn ? !keyMode && engine && matchesSource(engine, original) : tool.setup;
  const target = bound ? instances.find(instance => instance.instanceId === tool.accountId) : setup ? engine : undefined;
  const login = bound || tool.signIn || needsSignIn(target);
  const recovered = target && login && !rejected && accountReady(target);
  const driverKind = original && instances.find(instance => instance.instanceId === original)?.driverKind;
  const known = !tool.usageWait?.account || isFriendsEngine({ driverKind: original }) || original === "geminiAgent" || original === "grok";
  return {
    bound,
    driverKind: driverKind ?? (known ? original : undefined),
    setupInstance: login && !recovered && (bound || !engineOffline(target)) ? undefined : target,
    signIn: recovered ? false : tool.signIn,
    onRetry: tool.otherPc || (bound && !recovered) ? undefined : retry,
  };
}
