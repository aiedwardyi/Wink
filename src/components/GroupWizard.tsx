// Draft rows survive failed creates.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { api, useStore, useStoreDispatch, type Bot } from "@/state/store";
import { isImeKey } from "@/lib/composer-enter";
import { useI18n } from "@/lib/i18n";
import { useSubmittedField } from "@/lib/saved-field";
import { pickerInstances } from "@/lib/cross-model-picker";
import { createTeamRoom } from "@/lib/team-rooms";
import { BotPickerList } from "./BotPickerList";
import { AccountPicker } from "./UsageAccounts";
import {
  groupCreatePayload,
  newBotPayload,
  resolveWizardModel,
  suggestEngine,
  wizardEngineOptions,
  wizardModelOptions,
  type EnginePick,
} from "@/lib/group-wizard";
import { trackFeature } from "@/lib/usage-stats";
import { saveField } from "../../shared/saved-field";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";

/** The new bot whose name box has the keyboard, and its caret: set on create, and when the box unmounts holding focus. */
export type NameFocus = RefObject<{ key: number; start: number; end: number } | null>;

export interface NewRow {
  key: number;
  name: string;
  /** Engine override; null follows the live suggestion. */
  instanceId: string | null;
  model: string | null;
  saving: boolean;
  error: string | null;
}

const PREFERS = [["codex"], ["museAgent"]];
let nextRowKey = 1;

export function GroupWizard({
  onClose,
  closing = false,
  returnFocusRef,
}: {
  onClose: () => void;
  closing?: boolean;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore();
  const titleField = useSubmittedField("create:group");
  const name = titleField.draft ?? "";
  const cancel = () => {
    if (!creating) titleField.change(null);
    onClose();
  };
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  const dialogRef = useRef<HTMLDivElement>(null);
  const made = useRef(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [rows, setRows] = useState<NewRow[]>([]);
  const currentRows = useRef(rows);
  currentRows.current = rows;
  const [addedNew, setAddedNew] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const closed = useRef(false);

  useEffect(() => {
    closed.current = closing;
    if (!closing) nameRef.current?.focus();
    return () => void (closed.current = true);
  }, [closing]);

  useEffect(() => {
    if (closing) return;
    const dialog = dialogRef.current!;
    const onKey = (event: KeyboardEvent) => {
      if ([...document.querySelectorAll('[aria-modal="true"]')].some((other) => other !== dialog)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancelRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])');
      const first = controls[0]!;
      const last = controls[controls.length - 1]!;
      const outside = !dialog.contains(document.activeElement);
      if (outside || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      // A made group's chat takes the focus itself.
      if (!made.current) returnFocusRef?.current?.focus();
    };
  }, [closing, returnFocusRef]);

  useEffect(() => {
    void refreshInstances?.("failed");
  }, [refreshInstances]);

  const bots = state.bots.filter((b) => !b.hidden);

  // With no existing bots, start with the first name field.
  useEffect(() => {
    if (bots.length === 0) {
      setRows((prev) => (prev.length === 0 ? [{ key: nextRowKey++, name: "", instanceId: null, model: null, saving: false, error: null }] : prev));
    }
  }, [bots.length]);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const patchRow = (key: number, patch: Partial<NewRow>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const addBot = async (row: NewRow, pick: EnginePick): Promise<string | null> => {
    const name = row.name.trim();
    if (!name || row.saving || name.length > BOT_PROFILE_LIMITS.name) return null;
    const submitted = saveField(() => currentRows.current.find((r) => r.key === row.key)?.name, row.name);
    patchRow(row.key, { saving: true, error: null });
    try {
      const selection = {
        instanceId: pick.instance.instanceId,
        model: resolveWizardModel(pick.instance, row.model),
      };
      const result: { bot: Bot } = await api("/api/bots", {
        method: "POST",
        body: JSON.stringify(newBotPayload(name, selection)),
      });
      dispatch({ type: "botAdded", bot: result.bot, activate: false, focusComposer: false });
      setPicked((prev) => new Set(prev).add(result.bot.id));
      setAddedNew((n) => n + 1);
      if (!submitted.current()) {
        patchRow(row.key, { saving: false });
        return null;
      }
      setRows((prev) => prev.filter((r) => r.key !== row.key));
      return result.bot.id;
    } catch (cause) {
      patchRow(row.key, { saving: false, error: cause instanceof Error ? cause.message : String(cause) });
      return null;
    }
  };

  const saving = rows.some((row) => row.saving);
  const createGroup = async () => {
    if (creating || saving) return;
    if (rows.some((row) => row.name.trim().length > BOT_PROFILE_LIMITS.name)) return;
    const picks = rows.map((row, rowIndex) => (row.name.trim() ? rowPick(row, state.instances, preferKindsAt(addedNew + rowIndex)) : undefined));
    if (picks.includes(null)) {
      setCreateError(t("groupWizard.noEngine"));
      return;
    }
    const done = titleField.begin();
    if (!done) return;
    const saved = titleField.receipt();
    const settled = () => {
      saved();
      done();
    };
    const created = () => {
      settled();
      made.current = true;
      onClose();
    };
    setCreating(true);
    setCreateError(null);
    // A typed bot that was never confirmed joins as if Add bot was pressed.
    const added = await Promise.all(rows.map((row, rowIndex) => {
      const pick = picks[rowIndex];
      return pick ? addBot(row, pick) : undefined;
    }));
    if (closed.current) return settled();
    if (added.includes(null)) {
      done();
      setCreating(false);
      return;
    }
    const memberIds = [...picked, ...added.filter((id): id is string => !!id)];
    const title = name.trim() || t("groupWizard.namePrefill");
    const failed = () => {
      done();
      setCreating(false);
      setCreateError(t("groupWizard.createFailed"));
    };
    // No bots: a people group, hosted from the start.
    if (!memberIds.length) {
      createTeamRoom(title).then(({ group }) => {
        trackFeature("room.create", { n: 0 });
        dispatch({ type: "groupPatched", group });
        if (closed.current) return settled();
        dispatch({ type: "select", id: group.id });
        created();
      }, failed);
      return;
    }
    dispatch({
      type: "createGroup",
      ...groupCreatePayload(title, memberIds),
      onSuccess: created,
      onError: failed,
    });
  };

  return createPortal(
    <div
      data-one-press=""
      data-closing={closing || undefined}
      inert={closing}
      className="animate-fade-in fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
    >
      <div
        ref={dialogRef}
        role={closing ? undefined : "dialog"}
        aria-modal={!closing || undefined}
        aria-labelledby="group-wizard-title"
        tabIndex={-1}
        className="animate-pop-in flex max-h-full w-full max-w-[380px] flex-col rounded-[24px] border border-hairline/50 bg-panel p-4 shadow-2xl shadow-black/50 outline-none"
      >
        <div id="group-wizard-title" className="mb-3 text-[15px] font-semibold text-ink">{t("groupWizard.title")}</div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <input
            ref={nameRef}
            autoFocus
            maxLength={100}
            value={name}
            onChange={(e) => titleField.change(e.target.value)}
            onKeyDown={(e) => {
              // An IME confirm-Enter is not a submit, and a phone's Go before any pick moves on to the bots.
              if (e.key !== "Enter" || isImeKey(e.nativeEvent)) return;
              if (picked.size) return void createGroup();
              const fields = [...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>("input, button")];
              fields[fields.indexOf(e.currentTarget) + 1]?.focus();
            }}
            placeholder={t("groupWizard.nameTitle")}
            aria-label={t("groupWizard.nameTitle")}
            className="mb-3 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />

          <BotPickerList bots={bots} picked={picked} onToggle={toggle} emptyHint="" ordered className="box-content -mb-2 pb-2" />

          {rows.map((row, rowIndex) => (
            <NewBotRow
              key={row.key}
              row={row}
              preferIndex={addedNew + rowIndex}
              instances={state.instances}
              onPatch={(patch) => patchRow(row.key, patch)}
              onAdd={(pick) => void addBot(row, pick)}
              taken={bots.map((bot) => bot.name)}
              keptOnCancel
            />
          ))}

          <button
            onClick={() => setRows((prev) => [...prev, { key: nextRowKey++, name: "", instanceId: null, model: null, saving: false, error: null }])}
            className="mt-2 text-[13px] font-medium text-accent hover:brightness-110"
          >
            {rows.length === 0 && addedNew === 0 ? t("groupWizard.newBot") : t("groupWizard.addAnother")}
          </button>

          <p className="mt-3 text-[12.5px] text-ink-secondary">{t("room.hint.everyone")}</p>

          {createError && <div role="alert" className="mt-2 text-[12.5px] text-danger">{createError}</div>}
        </div>

        <div className="mt-3 flex shrink-0 justify-end gap-2">
          <button onClick={cancel} className="rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised/50">
            {t("groupWizard.cancel")}
          </button>
          <button
            onClick={() => void createGroup()}
            disabled={creating || saving}
            className="rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40"
          >
            {t("groupWizard.create")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function NewBotRow({
  row,
  preferIndex,
  instances,
  onPatch,
  onAdd,
  taken = [],
  keptOnCancel = false,
  focus,
}: {
  row: NewRow;
  preferIndex: number;
  instances: ReturnType<typeof useStore>["state"]["instances"];
  onPatch: (patch: Partial<NewRow>) => void;
  onAdd: (pick: EnginePick) => void;
  /** Names of the bots you already have. */
  taken?: readonly string[];
  keptOnCancel?: boolean;
  /** Takes focus only when this names the row, so a remount never pulls the keyboard from elsewhere. */
  focus?: NameFocus;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const nameRef = useRef<HTMLInputElement>(null);
  const [nameInvalid, setNameInvalid] = useState(false);
  const preferKinds = preferKindsAt(preferIndex);
  const pick = rowPick(row, instances, preferKinds);
  const preferKind = preferKinds[0]!;
  const showSubstituted = !!pick?.substituted && instances.some((i) => i.driverKind === preferKind);
  const engineOptions = wizardEngineOptions(instances, pick?.instance ?? null);
  const model = pick ? resolveWizardModel(pick.instance, row.model) : null;
  const nameErrorId = `group-wizard-name-error-${row.key}`;
  const typed = row.name.trim();
  const tooLong = typed.length > BOT_PROFILE_LIMITS.name;
  const repeated = typed !== "" && taken.some((other) => other.trim().toLowerCase() === typed.toLowerCase());
  useLayoutEffect(() => {
    const input = nameRef.current;
    if (!focus || !input) return;
    const held = focus.current;
    if (held?.key === row.key) {
      focus.current = null;
      input.focus();
      input.setSelectionRange(held.start, held.end);
    }
    // runs before the box leaves the page, so it still knows if it had focus
    return () => {
      if (document.activeElement === input) focus.current = { key: row.key, start: input.selectionStart ?? 0, end: input.selectionEnd ?? 0 };
    };
  }, []);
  const submit = () => {
    if (!row.name.trim()) {
      setNameInvalid(true);
      nameRef.current?.focus();
      return;
    }
    if (pick && !row.saving && !tooLong) onAdd(pick);
  };

  return (
    <div className="mt-2 rounded-lg bg-raised/50 p-2.5">
      <label htmlFor={`group-wizard-name-${row.key}`} className="mb-1 block text-[12.5px] text-ink-secondary">
        {t("createBot.title")}
      </label>
      <input
        ref={nameRef}
        id={`group-wizard-name-${row.key}`}
        autoFocus={!focus}
        value={row.name}
        onChange={(e) => {
          setNameInvalid(false);
          onPatch({ name: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !isImeKey(e.nativeEvent)) submit();
        }}
        placeholder={t("groupWizard.botNamePlaceholder")}
        required
        aria-invalid={nameInvalid || undefined}
        aria-describedby={nameInvalid ? nameErrorId : undefined}
        className="w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
      />
      {repeated && <p data-name-taken className="mt-1 text-[12px] text-ink-secondary">{t("groupWizard.nameTaken", { name: typed })}</p>}
      {tooLong && <p data-name-too-long role="alert" className="mt-1 text-[12px] text-danger">{t("groupWizard.nameTooLong", { max: BOT_PROFILE_LIMITS.name })}</p>}
      {nameInvalid && (
        <p id={nameErrorId} role="alert" className="mt-1 text-[12px] text-danger">{t("groupWizard.botNameRequired")}</p>
      )}

      {pick ? (
        <div className="mt-1.5">
          <AccountPicker field label={t("model.switchEngine")}
            viewedId={pick.instance.instanceId}
            select={(value) => onPatch({ instanceId: value, model: null })}
            triggerClassName="bg-raised/70"
            accounts={engineOptions.map((instance) => ({ id: instance.instanceId, name: instance.displayName }))} />
          <div className="mt-1.5 flex items-center gap-2 text-[12.5px] text-ink-secondary">
            <AccountPicker field label={t("groupWizard.modelChange")}
              viewedId={model ?? ""}
              select={(value) => onPatch({ model: value, instanceId: pick.instance.instanceId })}
              className="flex-1" triggerClassName="bg-raised/70"
              accounts={wizardModelOptions(pick.instance).map((option) => ({ id: option.id, name: option.label }))} />
            <button
              onClick={submit}
              disabled={row.saving}
              className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40"
            >
              {t("groupWizard.addBot")}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 text-[12.5px] text-ink-secondary">
          <p className="mb-1">{t("groupWizard.noEngine")}</p>
          <button
            onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "connections" })}
            className="font-medium text-accent hover:brightness-110"
          >
            {t("groupWizard.connectAi")}
          </button>
        </div>
      )}
      {pick && showSubstituted && (
        <p className="mt-1 text-[12px] text-ink-secondary">
          {t("groupWizard.usingInstead", {
            preferred: preferredLabel(preferKind),
            used: pick.instance.displayName,
          })}
        </p>
      )}
      {pick && keptOnCancel && <p data-bot-kept className="mt-1 text-[12px] text-ink-secondary">{t("groupWizard.botKept")}</p>}
      {row.error && <div role="alert" className="mt-1.5 text-[12.5px] text-danger">{row.error}</div>}
    </div>
  );
}

const preferKindsAt = (index: number) => PREFERS[Math.min(index, PREFERS.length - 1)]!;

function rowPick(row: NewRow, instances: ReturnType<typeof useStore>["state"]["instances"], preferKinds: string[]): EnginePick | null {
  const instance = pickerInstances(instances).find((x) => x.instanceId === row.instanceId);
  return instance ? { instance, substituted: false } : suggestEngine(instances, preferKinds);
}

/** Friendly engine name for the substitution notice; unknown kinds print raw. */
function preferredLabel(kind: string): string {
  if (kind === "codex") return "Codex";
  if (kind === "museAgent") return "Meta Muse";
  return kind;
}
