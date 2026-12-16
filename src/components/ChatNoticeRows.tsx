import { RefreshCw } from "lucide-react";
import { localizeServerLine } from "@/lib/activity-runs";
import { cn } from "@/lib/cn";
import { chatErrorText } from "@/lib/error-text";
import { useI18n } from "@/lib/i18n";
import { isRinging } from "@/lib/routine-ring";
import { openNotificationTarget, useStore, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { ChatGuide, GUIDE_BUTTON } from "./ChatGuide";
import { EngineSetup, engineOffline, setupErrorAction } from "./EngineSetup";
import { ErrorDetails } from "./ErrorDetails";
import { FolderFix } from "./FolderFix";
import { LinkedText } from "./LinkedText";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { AccountSignInCard, SignedInCard, SignInCard } from "./SignInCard";
import { UsageWaitCard } from "./UsageWaitCard";

export function RoutineRow({ bot, message }: { bot: Bot; message: Message }) {
  const { state, dispatch } = useStore();
  const threadId = message.routineRun?.executionThreadId;
  const localRun = state.routineRuns.find(run => run.id === message.routineRun?.runId);
  return <RoutineRunCard message={message} ringing={Boolean(localRun && isRinging(localRun))}
    onOpen={hasRoutineExecutionTask(bot.tasks, threadId)
      ? () => openNotificationTarget(dispatch, { botId: bot.id, threadId }, state)
      : undefined} />;
}

/** A failed turn: a real error block with a retry, not a truncated pill.
 *
 * A `setup` error — CLI missing, or installed but not signed in — shows what
 * to do instead of a Retry, because retrying hits the same wall every time.
 * Once the engine reports itself fixed the card flips back to Retry, which
 * (with the on-focus re-probe) happens by itself when the user returns from
 * the terminal.
 *
 * Only durable wait projections may promise an automatic continuation. */
export function ErrorRow({
  botName,
  message,
  receivedAt,
  onRetry,
  retryDisabled,
  setupInstance,
  usageProvider,
  usageLimit,
  usageWait,
  signIn,
  accountRefused,
  bound,
  folder,
  botId,
  identities,
}: {
  message: string;
  receivedAt?: number;
  botName?: string;
  onRetry?: () => void;
  retryDisabled?: boolean;
  setupInstance?: InstanceInfo;
  usageProvider?: string;
  usageLimit?: NonNullable<Message["tool"]>["usageLimit"];
  usageWait?: NonNullable<Message["tool"]>["usageWait"];
  signIn?: boolean;
  /** message is the provider's own line about the account: shown as written. */
  accountRefused?: boolean;
  /** setupInstance is the account the turn failed on, not the bot's engine. */
  bound?: boolean;
  folder?: string;
  botId: string;
  identities?: readonly (string | undefined)[];
}) {
  const { t } = useI18n();
  if (folder) return <FolderFix folder={folder} botId={botId} onRetry={onRetry} />;
  const action = setupErrorAction(setupInstance, signIn);
  if (setupInstance && (bound || !engineOffline(setupInstance))) {
    return (
      <div className="flex max-w-[min(42rem,100%)] justify-start" title={message}>
        {bound ? <AccountSignInCard instance={setupInstance} onRetry={onRetry} />
          : action === "cli"
          ? <SignInCard instance={setupInstance} help={t("chat.signInRetryHelp")} onRetry={signIn ? onRetry : undefined} />
          : <SignedInCard instance={setupInstance} onRetry={onRetry} />}
      </div>
    );
  }
  if (usageLimit) return <UsageWaitCard usageProvider={usageProvider} message={message} receivedAt={receivedAt} botId={botId} usageLimit={usageLimit} usageWait={usageWait} onRetry={onRetry} retryDisabled={retryDisabled} identities={identities} />;
  const shown = accountRefused ? { text: message, raw: undefined } : chatErrorText(message, botName ?? t("errors.bot"), t);
  if (!setupInstance && !shown) return null;
  const retryButton = onRetry && (
    <button onClick={onRetry} disabled={retryDisabled} className={cn("mt-1.5", GUIDE_BUTTON)}>
      <RefreshCw size={12} /> {t("composer.retry")}
    </button>
  );
  return (
    <ChatGuide text={setupInstance ? localizeServerLine(message, t) : accountRefused ? <LinkedText text={message} /> : shown?.text ?? message}>
      {!setupInstance && <ErrorDetails raw={shown?.raw} />}
      {action === "cli" && setupInstance ? (
        <>
          <EngineSetup instance={setupInstance} signIn={signIn} className="mt-2 text-ink-secondary" />
          {/* a sign-in made outside Wink shows only at the next engine check */}
          {signIn && retryButton}
        </>
      ) : (
        retryButton
      )}
    </ChatGuide>
  );
}
