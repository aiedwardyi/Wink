import { useCallback, useRef, useState, type Dispatch } from "react";

import { shownModelSelection, useOptionalStoreDispatch, visibleMessages, type Action, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { withPickerEffort } from "./cross-model-picker";
import { useI18n } from "./i18n";
import { requestMain } from "./usage-board-client";

type SwitchStage = "saving" | "rerunning" | null;

export function noReplySource(bot: Bot) {
  return [...visibleMessages(bot)].reverse().find((message) => message.role === "user" && message.kind === "text" && !message.queued);
}

function rerunSource(bot: Bot, source: NonNullable<ReturnType<typeof noReplySource>>, selection: ModelSelection, dispatch: Dispatch<Action>, onSwitching?: (stage: SwitchStage) => void, onRerunSettled?: () => void) {
  onSwitching?.("rerunning");
  dispatch({ type: "editMessage", botId: bot.id, messageId: source.id, text: source.text!, expectedSelection: selection, onSettled: (error) => { if (error) onSwitching?.(null); else onRerunSettled?.(); } });
}

/** A limit card's other account of the same engine becomes Main, then the held send goes again on the same model. */
export function switchAccount(bot: Bot, base: string, accountId: string, dispatch: Dispatch<Action>, onSwitching?: (stage: SwitchStage) => void, onRerunSettled?: () => void, reload?: () => unknown, fallback?: () => void) {
  const source = noReplySource(bot);
  onSwitching?.("saving");
  requestMain(base, accountId, () => {
    void reload?.();
    if (source?.text) rerunSource(bot, source, shownModelSelection(bot), dispatch, onSwitching, onRerunSettled);
    else onSwitching?.(null);
  }, () => {
    onSwitching?.(null);
    fallback?.();
  });
}

/** rerunIdle: opened from a limit card, so an idle bot's last send goes again on the pick. */
export function switchFromNoReply(bot: Bot, selection: ModelSelection, opened: string | undefined, instances: InstanceInfo[], hasFollowUp: () => boolean, dispatch: Dispatch<Action>, onSwitching?: (stage: SwitchStage) => void, onRerunSettled?: () => void, rerunIdle = false) {
  const shown = shownModelSelection(bot);
  const current = withPickerEffort(instances.find((instance) => instance.instanceId === shown.instanceId), shown);
  if (current.instanceId === selection.instanceId && current.model === selection.model && current.effort === selection.effort) return;
  const source = noReplySource(bot);
  const finish = () => onSwitching?.(null);
  if (!source?.text || source.id !== opened) {
    finish();
    dispatch({ type: "setModel", botId: bot.id, selection });
    return;
  }
  const rerun = () => rerunSource(bot, source, selection, dispatch, onSwitching, onRerunSettled);
  if (bot.busy) onSwitching?.("saving");
  dispatch({
    type: "setModel", botId: bot.id, selection, holdForSwitch: true,
    onFailure: finish,
    onApplied: (picked) => {
      if (rerunIdle && !bot.busy && !picked.busy && picked.threadId === bot.threadId && !hasFollowUp()) return rerun();
      if (!bot.busy || !picked.busy || picked.threadId !== bot.threadId) return finish();
      dispatch({
        type: "interrupt", botId: bot.id, switchThreadId: bot.threadId,
        onFailure: finish,
        onStopped: ({ stopped, returned }) => {
          // A follow-up may have steered the turn this stop just ended.
          if (!stopped || returned.length || hasFollowUp() || !source?.text) return finish();
          rerun();
        },
      });
    },
  });
}

export function useNoReplySwitch(bot: Bot, lastUserId: string | undefined, turnActive: boolean, reload?: () => unknown) {
  const dispatch = useOptionalStoreDispatch();
  const pickerRef = useRef<((rerunIdle?: boolean) => void) | null>(null);
  const key = `${bot.id}:${bot.threadId}`;
  const [transition, setTransition] = useState<{ key: string; source?: string; stage: SwitchStage; settled?: boolean } | null>(null);
  const started = transition?.key === key && transition.stage === "rerunning" && lastUserId !== undefined && lastUserId !== transition.source && (bot.busy || turnActive || transition.settled);
  if (started) setTransition(null);
  const active = transition?.key === key && !started;
  const onSwitching = useCallback((stage: SwitchStage) => setTransition(stage ? { key, source: lastUserId, stage } : null), [key, lastUserId]);
  const onRerunSettled = useCallback(() => setTransition((current) => current?.key === key && current.source === lastUserId ? { ...current, settled: true } : current), [key, lastUserId]);
  const open = useCallback(() => pickerRef.current?.(), []);
  const openForLimit = useCallback((account?: InstanceInfo) => {
    if (account?.accountOf && dispatch) switchAccount(bot, account.accountOf, account.instanceId, dispatch, onSwitching, onRerunSettled, reload, () => pickerRef.current?.(true));
    else pickerRef.current?.(true);
  }, [bot, dispatch, onSwitching, onRerunSettled, reload]);
  return { pickerRef, onSwitching, onRerunSettled, open, openForLimit, active };
}

export function SwitchModelAction({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return <button type="button" aria-label={t("activity.switchModel")} onClick={onClick} className="pointer-events-auto shrink-0 border-0 bg-transparent p-0 text-ink-secondary hover:text-ink hover:underline hover:underline-offset-[3px]">{t("activity.switch")}</button>;
}
