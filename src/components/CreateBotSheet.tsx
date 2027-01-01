import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";

import { nextWinkAvatar } from "../../shared/bot-avatar";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { unusedName } from "../../shared/unused-name";
import { api, useStore, useStoreRead, type Bot } from "@/state/store";
import { isImeKey } from "@/lib/composer-enter";
import { defaultModelSelection } from "@/lib/default-engine";
import { providerModelChoices } from "@/lib/custom-models";
import type { ProviderKind } from "../../shared/local-models";
import { botDraftId, restoreComposerDraft } from "@/lib/drafts";
import { isEmptyEngineLaunch } from "@/lib/engine-rail";
import { folderProblem } from "@/lib/folder-error";
import { readyFirstChat } from "@/lib/first-chat";
import { noAiYet } from "@/lib/no-ai-yet";
import { BotAvatar } from "./Avatar";
import { FirstDial } from "./ModelPicker";
import { useSubmittedField } from "@/lib/saved-field";
import { useReturnFocus } from "@/lib/return-focus";
import { useI18n } from "@/lib/i18n";
import { Presence } from "@/lib/use-presence";
import { trackFeature } from "@/lib/usage-stats";
import { RecentlyDeletedPanel, type TrashedBot } from "./SidebarConversations";
import { AccountPicker } from "./UsageAccounts";

/** A bot made sooner opens its chat without a flash on the button. */
const SLOW_MS = 300;

export function CreateBotSheet({
  required,
  closing = false,
  providerKind,
  initialSection,
  onCreated,
  onClose,
}: {
  required: boolean;
  closing?: boolean;
  providerKind?: ProviderKind;
  initialSection?: string;
  onCreated?: (bot: Bot) => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const { state, dispatch, chatChoice } = useStore();
  const readStore = useStoreRead();
  const botName = useSubmittedField(`create:${initialSection ?? ""}:name`);
  const name = botName.draft ?? "";
  const [providerModel, setProviderModel] = useState("");
  const folderName = useSubmittedField(`create:${initialSection ?? ""}:folder`);
  const folder = folderName.draft ?? "";
  const [saving, setSaving] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trash, setTrash] = useState<TrashedBot[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const typedRef = useRef<HTMLTextAreaElement>(null);
  const typed = useRef("");
  const made = useRef<Bot | null>(null);
  const firstChat = useRef<(() => Promise<void>) | null>(null);
  const canPick = Boolean(window.ogb?.pickFolder);
  const noEngines = isEmptyEngineLaunch(state.instances) && !noAiYet(state.instances) && botName.draft === null && folderName.draft === null;
  const choices = providerKind ? providerModelChoices(state.instances).filter((choice) => choice.kind === providerKind) : [];
  const choiceKey = (choice: (typeof choices)[number]) => JSON.stringify([choice.selection.instanceId, choice.selection.model]);
  const providerSelection = choices.find((choice) => choiceKey(choice) === providerModel)?.selection;
  const needsChoice = !!providerKind && !providerSelection;
  const choiceLabel = providerKind === "local" ? t("model.useLocalCount", { count: choices.length }) : t("model.useConfiguredCodex");
  useEffect(() => {
    if (!providerSelection) setProviderModel("");
  }, [providerSelection]);

  const refreshTrash = () => {
    void api("/api/bot-trash")
      .then((body: { bots?: TrashedBot[] }) => setTrash(body?.bots ?? []))
      .catch(() => {});
  };
  useEffect(() => {
    if (required) refreshTrash();
  }, [required]);

  useEffect(() => {
    if (!required || closing) return;
    const left = new AbortController();
    firstChat.current = readyFirstChat(left.signal);
    return () => left.abort();
  }, [required, closing]);

  useLayoutEffect(() => {
    if (!saving || closing) return;
    const long = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(long);
  }, [saving, closing]);

  const close = () => {
    if (!required && !saving) {
      botName.change(null);
      folderName.change(null);
      dispatch({ type: "closeCreateBot" });
      onClose?.();
    }
  };

  useReturnFocus(dialogRef, !closing);
  useEffect(() => {
    if (!closing) (saving ? typedRef : inputRef).current?.focus();
  }, [closing, saving]);

  // Sent as it was shown: while it saves, the new bot itself already holds the name.
  const suggested = useRef("");
  if (!saving) suggested.current = unusedName(t("createBot.namePlaceholder"), state.bots.map((bot) => bot.name));
  const normalized = name.trim() || suggested.current;
  const handOver = useEffectEvent(() => {
    const bot = made.current ?? (required ? readStore().bots.find((each) => each.name === normalized) : undefined);
    if (!saving || !bot || onCreated) return;
    if (typed.current) restoreComposerDraft(botDraftId(bot.id, bot.threadId), { text: typed.current, attachments: [] });
    typed.current = "";
    dispatch({ type: "focusComposer", botId: bot.id });
  });
  // In the commit that shows the chat: a key pressed before a later effect would still go to this sheet. With less motion it is gone at once.
  useLayoutEffect(() => {
    if (!closing) return () => handOver();
  }, [closing]);

  useEffect(() => {
    if (closing) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !required) {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = [...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )];
      if (!controls.length) return event.preventDefault();
      const first = controls[0]!;
      const last = controls[controls.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", onKey);
    return () => dialog.removeEventListener("keydown", onKey);
  }, [closing, required, saving]);

  const pick = async () => {
    const edited = folderName.capture();
    let chosen: string | null | undefined;
    try {
      chosen = await window.ogb?.pickFolder?.(folder.trim() || undefined);
    } catch {
      return;
    }
    if (chosen && edited.current()) folderName.change(chosen);
  };

  const submit = async () => {
    if (saving || needsChoice) return;
    const done = botName.begin();
    if (!done) return;
    const asked = chatChoice.current;
    const nameSaved = botName.receipt();
    const folderSaved = folderName.receipt();
    setSaving(true);
    setError(null);
    try {
      const trimmedFolder = folder.trim();
      // The available-engine snapshot is already on hand: send the resolved
      // default explicitly so the server skips full provider discovery
      // (checkedModelSelection does no catalog/health I/O). With no usable
      // engine the field stays out and the server path is unchanged.
      const selection = providerKind ? providerSelection : defaultModelSelection(state.instances);
      const payload = {
        name: normalized,
        cwd: trimmedFolder || undefined,
        section: initialSection?.trim() || undefined,
        modelSelection: selection ?? undefined,
        requireAvailableModel: providerKind ? true : undefined,
      };
      // The event about the new bot can open its chat before this request is answered.
      await firstChat.current?.();
      const result: { bot: Bot } = await api("/api/bots", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      made.current = result.bot;
      nameSaved();
      folderSaved();
      trackFeature("bot.create");
      if (typed.current && !onCreated) restoreComposerDraft(botDraftId(result.bot.id, result.bot.threadId), { text: typed.current, attachments: [] });
      dispatch({ type: "botAdded", bot: result.bot, focusComposer: !onCreated, activate: !onCreated && asked === chatChoice.current });
      onCreated?.(result.bot);
    } catch (cause) {
      setError(folderProblem(cause, t));
      setSaving(false);
      setSlow(false);
    } finally {
      done();
    }
  };

  return (
    <div
      data-one-press=""
      data-closing={closing || undefined}
      inert={closing}
      className="animate-fade-in fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close();
      }}
    >
      <div
        ref={dialogRef}
        role={closing ? undefined : "dialog"}
        aria-modal={!closing || undefined}
        aria-labelledby="create-bot-title"
        className="animate-pop-in max-h-[min(680px,calc(100dvh-2rem))] w-full max-w-[560px] overflow-y-auto rounded-[24px] border border-hairline/50 bg-panel p-5 shadow-2xl shadow-black/50 sm:p-7"
      >
        {/* Stacked below sm so the title shares the form's left edge. */}
        <div className="flex items-center gap-4 max-sm:flex-col max-sm:items-start max-sm:gap-3">
          <div className="relative shrink-0">
            <div className="absolute inset-1 rounded-full bg-accent/20 blur-xl" />
            <BotAvatar bot={{ color: "white", mascotStyle: nextWinkAvatar(state.bots) }} size={54} />
          </div>
          <h1 id="create-bot-title" className="text-[20px] font-semibold tracking-[-0.02em] text-ink">
            {t("createBot.title")}
          </h1>
        </div>

        {noEngines ? (
          <div className="mt-6 text-[13px] text-ink-secondary">
            <p className="mb-1">{t("groupWizard.noEngine")}</p>
            <button
              type="button"
              autoFocus
              onClick={() => {
                close();
                dispatch({ type: "toggleAppSettings", open: true, section: "connections" });
              }}
              className="font-medium text-accent hover:brightness-110"
            >
              {t("groupWizard.connectAi")}
            </button>
          </div>
        ) : (
          <form
            className="mt-6"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <label htmlFor="create-bot-name" className="mb-1.5 block text-[13px] text-ink-secondary">{t("createBot.nameLabel")}</label>
            <input
              ref={inputRef}
              id="create-bot-name"
              value={name}
              readOnly={saving}
              maxLength={BOT_PROFILE_LIMITS.name}
              onChange={(event) => botName.change(event.target.value)}
              onKeyDown={(event) => {
                // An IME confirm-Enter must not submit the half-composed edit.
                if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              placeholder={suggested.current}
              className="w-full rounded-xl border border-hairline/50 bg-inset px-4 py-2.5 text-[15px] text-ink placeholder:text-ink-secondary focus:border-accent/70 focus:outline-none"
            />
            {providerKind && (choices.length === 0 ? (
              <p role="alert" className="mt-4 text-[13px] text-ink-secondary">{t(providerKind === "local" ? "createBot.localUnavailable" : "createBot.providerUnavailable")}</p>
            ) : <div className="mt-4">
              <div className="mb-1.5 text-[13px] text-ink-secondary">{choiceLabel}</div>
              <AccountPicker field="combobox" label={choiceLabel} viewedId={providerModel} select={setProviderModel}
                accounts={[{ id: "", name: t("model.choose") }, ...choices.map((choice) => ({ id: choiceKey(choice), name: choice.label }))]}
                triggerClassName="rounded-xl border border-hairline/50 bg-inset px-4 py-2.5 text-[13px] leading-[19px] text-ink [@media(pointer:coarse)]:h-auto" />
            </div>)}
            <div className="mt-4">
              <label htmlFor="create-bot-folder" className="mb-1.5 block text-[13px] text-ink-secondary">
                {t("bot.workingFolder")}
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="create-bot-folder"
                  value={folder}
                  readOnly={saving}
                  onChange={(event) => folderName.change(event.target.value)}
                  placeholder={t(canPick ? "createBot.folderPlaceholder" : "createBot.folderTypePlaceholder")}
                  className="min-w-0 flex-1 rounded-xl border border-hairline/50 bg-inset px-4 py-2.5 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-[15px] placeholder:text-ink-secondary focus:border-accent/70 focus:outline-none"
                />
                {canPick && (
                  <button
                    type="button"
                    onClick={() => void pick()}
                    disabled={saving}
                    className="flex shrink-0 items-center gap-1.5 rounded-xl bg-control px-4 py-2.5 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
                  >
                    <FolderOpen size={14} /> {t("bot.workingFolderChoose")}
                  </button>
                )}
                {folder.trim() && (
                  <button
                    type="button"
                    onClick={() => folderName.change("")}
                    disabled={saving}
                    className="shrink-0 rounded-xl px-2 py-2.5 text-[13px] text-ink-secondary hover:text-ink disabled:opacity-50"
                  >
                    {t("bot.workingFolderClear")}
                  </button>
                )}
              </div>
            </div>
            {error && <div role="alert" className="mt-2 text-[12.5px] text-danger">{error}</div>}
            <div className="mt-5 flex items-center justify-end gap-2.5">
              {!required && (
                <button
                  type="button"
                  onClick={close}
                  disabled={saving}
                  className="rounded-xl px-4 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50 max-sm:flex-1"
                >
                  {t("createBot.cancel")}
                </button>
              )}
              <span role="status" className="sr-only">{saving && t("createBot.adding")}</span>
              {/* The name is sent: what is typed from here on is the first line of the chat. */}
              {saving && <textarea ref={typedRef} tabIndex={-1} aria-label={t("createBot.adding")} defaultValue={typed.current} onChange={(event) => { typed.current = event.target.value; }} className="sr-only" />}
              <button
                type="submit"
                aria-busy={saving || undefined}
                aria-disabled={slow || undefined}
                disabled={needsChoice}
                className="flex min-w-[140px] items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-[14px] font-semibold text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:opacity-40 max-sm:min-w-0 max-sm:flex-1"
              >
                {slow && <Loader2 size={15} className="animate-spin" />}
                {slow ? t("createBot.adding") : t("createBot.start")}
              </button>
            </div>
            {required && trash.length > 0 && (
              <button
                type="button"
                onClick={() => setTrashOpen(true)}
                className="mt-3 w-full rounded-xl px-4 py-2 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
              >
                {t("chrome.recentlyDeleted")} ({trash.length})
              </button>
            )}
          </form>
        )}
      </div>
      {required && <FirstDial instances={state.instances} config={state.config} />}
      <Presence open={trashOpen}>
        {(panelClosing) => (
          <RecentlyDeletedPanel bots={trash} closing={panelClosing} onClose={() => setTrashOpen(false)} onChanged={refreshTrash} onRestored={() => {}} />
        )}
      </Presence>
    </div>
  );
}
