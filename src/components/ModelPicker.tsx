import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Atom, BookOpen, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Hexagon, Leaf, MoonStar, Mountain, Orbit, Sparkle, Sparkles, Sun, X } from "lucide-react";
import { shownModelSelection, useStore, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { isImeKey } from "@/lib/composer-enter";
import { accountReady, needsSignIn, usageAccount } from "@/lib/accounts";
import { safetyEngines, type RefusedReply, type SafetyEngine } from "../../shared/chat-error";
import { isHandPickedEngineKind, modelRequirements, sameModelSelection } from "../../shared/model-selection";
import { modelLimitReached, modelWindows } from "../../shared/usage-limits.ts";
import { observeUsageBoard, usageBoardState } from "@/lib/usage-board-client";
import { useVisibleClock } from "@/lib/use-visible-clock";
import { meterTarget } from "./ChatPlanMeters";
import { PaymentStatus } from "./UsageDesk";
import { filterCustomModels } from "@/lib/custom-models";
import { defaultModelSelection } from "@/lib/default-engine";
import { besideLab, chipEffortLabel, chipEffortShortLabel, chipPhoneName,displayedChipEffort, engineBadgeText, modelChipText, modelChipTitle, modelEffortLabel, modelFamilyAccent } from "@/lib/model-chip";
import { movePicker, pickerColumn, pickerDraft, pickerEfforts, pickerModels, pickerRows, selectPickerEffort, selectPickerModel, withPickerEffort, type PickerRow } from "@/lib/cross-model-picker";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import { formatCost, pickerPrice, runsFree } from "@/lib/model-index";
import { dialRunCost, dialWheel } from "@/lib/model-dial";
import { usePresence } from "@/lib/use-presence";
import { useBackLayer } from "@/lib/use-back-layer";
import { noReplySource, switchFromNoReply } from "@/lib/no-reply-switch";
import type { AcceptedSend } from "@/lib/send-accept";
import { ProviderBrandMark } from "./ProviderIcons";
import { EngineSetup, engineBadge, engineOffline } from "./EngineSetup";
import { ENGINE_GUIDE_BUTTON } from "./EngineGuide";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { modelDialEnabled } from "@/lib/feature-flags";
import { loadModelPickerView, saveModelPickerView, useModelPickerView, type ModelPickerView } from "@/lib/model-picker-view";
import { showTouchPickerLegend } from "@/lib/friends-chrome";
import { isLightPickerLook, pickerLookSkin, savePickerLook, shownPickerLook, usePickedLook, type PickerLook } from "@/lib/picker-look";
import { noAiYet } from "@/lib/no-ai-yet";
import { pressStart, useStartLight } from "@/lib/start-flow";
import { reducedMotion } from "@/lib/phone-swipe";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { QuickMaxFlourish, QuickModelPicker, selectionFlowTier } from "./QuickModelPicker";
import { ModelDial, useDialFontWarm, useDialWarm, useModelDialFits, type ModelDialHandle } from "./ModelDial";
import { ModelChart } from "./ModelChart";
import { PickerStyleButton, PickerStyleStrip } from "./PickerStyleStrip";
import "./ModelPicker.css";
import { trackButton, switchVia, trackScreen } from "@/lib/usage-stats";
import { switchHeld } from "../../server/pending-model.ts";
import { SHORTCUTS, optionTypes, shortcutCode, shortcutKeys, shortcutLabel } from "@/lib/shortcuts";

const EFFORT_EDGE_CLEARANCE = 130 / 2 + 38; // Half the horizontal step plus chevron clearance.
const SCREENS = { dial: "model-dial", chart: "model-chart", quick: "model-quick", list: "model-picker" } as const;

type ModelPickerProps = {
  bot: Bot;
  continueRefusal?: RefusedReply;
  className?: string;
  contained?: boolean;
  label?: ReactNode;
  defaultOpen?: boolean;
  switchControl?: Ref<(() => void) | null>;
  onSwitching?: (stage: "saving" | "rerunning" | null) => void;
  onRerunSettled?: () => void;
  dial?: boolean;
};

type PickerStore = {
  state: Pick<ReturnType<typeof useStore>["state"], "instances" | "selectedId"> & Partial<Pick<ReturnType<typeof useStore>["state"], "pendingQueued" | "config">>;
  dispatch: ReturnType<typeof useStore>["dispatch"];
  refreshInstances: (mode?: "failed") => Promise<unknown>;
};

const FAMILIES = new Map([["codex", "gpt"], ["grokAgent", "grok"], ["antigravityAgent", "gemini"], ["geminiAgent", "gemini"], ["claudeAgent", "claude"], ["museAgent", "metamuse"], ["glimmerAgent", "glimmer"]]);
const familyOf = (driverKind = "") => FAMILIES.get(driverKind) ?? "grok";
const surfaceOf = (look: PickerLook) => look === "light" ? "silk" : look === "dark" ? undefined : look;

/** A graphics card only warms for a face it really paints. */
function WarmDial({ look, family, rows, selection, canCommit, painted }: {
  look: PickerLook; family: string; rows: PickerRow[]; selection: ModelSelection; canCommit: (selection: ModelSelection) => boolean; painted: boolean;
}) {
  const skin = useSkin();
  const bindingsId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const dialRef = useRef<ModelDialHandle>(null);
  return createPortal(
    <div className="model-cross-backdrop" data-look={look} data-skin={pickerLookSkin(skin, look)} data-light={isLightPickerLook(look) || undefined} data-picker-family={family} data-dial-warm="" aria-hidden inert style={{ pointerEvents: "none", ...(painted ? { opacity: 0.004 } : { visibility: "hidden" }) }}>
      <div className="model-cross-dialog">
        <ModelDial surface={surfaceOf(look)} rows={rows} current={selection} draft={selection} canCommit={canCommit} onDraft={() => {}} onSave={() => false} handle={dialRef} stageRef={stageRef} bindingsId={bindingsId} />
      </div>
    </div>,
    document.body,
  );
}

/** Stands in a new person's first sheet: their start page is one press from the dial, and their first chat has no moment to build it. */
export function FirstDial({ instances, config }: Pick<PickerStore["state"], "instances" | "config">) {
  const look = shownPickerLook(usePickedLook(), useSkin());
  const dial = modelDialEnabled(config);
  const fits = useModelDialFits(dial);
  const selection = useMemo(() => defaultModelSelection(instances), [instances]);
  const rows = useMemo(() => selection ? pickerRows(instances, selection) : [], [instances, selection]);
  const [free, setFree] = useState(false);
  useEffect(() => {
    const idle = window.requestIdleCallback?.(() => setFree(true));
    return () => { if (idle) window.cancelIdleCallback(idle); };
  }, []);
  const warm = useDialWarm(free && dial && fits && rows.length > 0, false, surfaceOf(look), true);
  return warm && selection && <WarmDial look={look} family={familyOf(rows.find((row) => row.instance.instanceId === selection.instanceId)?.instance.driverKind)} rows={rows} selection={selection} canCommit={() => true} painted />;
}

function EngineBadge({ instances, instance, model, custom }: {
  instances: InstanceInfo[]; instance: InstanceInfo; model?: string; custom?: boolean;
}) {
  const { t } = useI18n();
  const { board, status } = useSyncExternalStore(observeUsageBoard, usageBoardState, usageBoardState);
  // Tick with the usage bar, but also honor a reset earlier in the minute we open.
  useVisibleClock();
  const main = usageAccount(instances, instance.instanceId);
  const account = meterTarget(board, instances, instance.instanceId, status)?.account;
  const badge = engineBadge(instance);
  if (!custom && badge === "ready" && instance.driverKind === "codex" && account?.signIn === "payment-due") {
    return <span className="rounded-full bg-warning/10 px-2 py-0.5 text-warning"><PaymentStatus account={account} t={t} /></span>;
  }
  if (model === undefined) return null;
  const windows = account ? modelWindows(account, model) : modelWindows(main?.rateLimits, model);
  const kind = badge === "ready" && !custom && modelLimitReached(windows, model, Date.now()) ? "limit" : badge;
  const color = kind === "checking" ? "bg-control text-ink-secondary" : kind === "limit" ? "bg-danger/10 text-danger"
    : kind === "unavailable" || kind === "not-installed" || (kind === "sign-in" && !custom) ? "bg-warning/10 text-warning" : "bg-success/10 text-success";
  return <span className={cn("rounded-full px-2 py-0.5", color)}>{engineBadgeText(instance.snapshot, kind, t)}</span>;
}

export function ModelPicker({ safetyRefusal, ...props }: ModelPickerProps & { safetyRefusal?: SafetyEngine }) {
  const store = useStore(["instances", "selectedId", "pendingQueued", "config", "acceptedSends"]);
  if (safetyRefusal) {
    const { bot, continueRefusal } = props;
    const { instances, acceptedSends, pendingQueued } = store.state;
    const current = instances.find(instance => instance.instanceId === bot.modelSelection.instanceId);
    if (!continueRefusal || !current || safetyEngines[current.driverKind] !== safetyRefusal || bot.busy || bot.pendingModelSelection ||
        acceptedSends[continueRefusal.threadId]?.length || pendingQueued[continueRefusal.threadId]?.length) return null;
  }
  return <ModelPickerControl {...props} store={store} accepted={store.state.acceptedSends[props.bot.threadId]} dial={modelDialEnabled(store.state.config)} />;
}

export function ModelPickerControl({
  bot, className, contained = false, label, defaultOpen = false, store, accepted, switchControl, onSwitching, onRerunSettled, dial: configuredDial = false, continueRefusal,
}: ModelPickerProps & { store: PickerStore; accepted?: readonly AcceptedSend[] }) {
  const { t } = useI18n();
  const skin = useSkin();
  const picked = usePickedLook();
  const look = shownPickerLook(picked, skin);
  const light = isLightPickerLook(look);
  const { state, dispatch, refreshInstances } = store;
  // Use the server default for the first open, but wait for config before warming the dial.
  const dial = configuredDial || state.config === null;
  const shortcutEnabled = !contained && !continueRefusal && state.selectedId === bot.id;
  const saved = shownModelSelection(bot);
  const noAi = noAiYet(state.instances);
  const selection = useMemo(() => {
    if (saved.mode !== "automatic" || saved.model || saved.instanceId) return saved;
    const required = modelRequirements(bot);
    const candidates = state.instances.filter(instance => !isHandPickedEngineKind(instance.driverKind) && required.every(tool => usageAccount(state.instances, instance.instanceId)?.capabilities?.[tool]));
    return defaultModelSelection(candidates, { freshAuto: true }) ?? (noAi ? saved : defaultModelSelection(candidates, { freshAuto: true, unready: true }) ?? saved);
  }, [saved, bot, state.instances, noAi]);
  const active = state.instances.find((instance) => instance.instanceId === selection.instanceId);
  const [open, setOpen] = useState(defaultOpen);
  const presence = usePresence(open);
  const [draftSelection, setDraft] = useState(selection);
  const preview = useMemo(() => withPickerEffort(state.instances.find((instance) => instance.instanceId === draftSelection.instanceId), draftSelection), [state.instances, draftSelection]);
  const [customOpen, setCustomOpen] = useState(false);
  const [styleOpen, setStyleOpen] = useState(false);
  // A look pick recolors everything under the strip, so it leaves at once instead of fading out in the new look.
  const strip = usePresence(open && styleOpen && picked);
  const stripShown = strip.mounted && strip.value === picked;
  useBackLayer(open && customOpen, () => setCustomOpen(false));
  const [query, setQuery] = useState("");
  const dialFits = useModelDialFits(dial);
  const savedView = useModelPickerView();
  // What's New's Quick tile opens Quick, the start page the dial, for that open, and leaves the saved style as it was.
  const [triedView, setTriedView] = useState<ModelPickerView | null>(null);
  const view = triedView ?? savedView;
  // Quick needs no room for the dial, so a landscape phone still gets it.
  const drawn = (next: ModelPickerView): ModelPickerView => !dial || (!dialFits && next !== "quick") ? "list" : next;
  const shown = drawn(view);
  const dialView = shown === "dial";
  const chartView = shown === "chart";
  const quickView = shown === "quick";
  const styles: ModelPickerView[] = !dial ? ["list"] : dialFits ? ["dial", "list", "chart", "quick"] : ["list", "quick"];
  useDialFontWarm(configuredDial, open);
  const dialSurface = surfaceOf(look);
  // The start page opens the dial with one press, whatever style is saved.
  const oneAway = useStartLight(bot.threadId) === "0.25";
  const warmDial = useDialWarm(configuredDial && dialFits && (oneAway || loadModelPickerView() === "dial"), open, dialSurface, oneAway);
  useEffect(() => {
    if (!presence.mounted || quickView) return;
    void window.ogb?.setModelPickerBackground?.(dialView || chartView ? "dial" : "list")?.catch(() => undefined);
    return () => { void window.ogb?.setModelPickerBackground?.(null)?.catch(() => undefined); };
  }, [presence.mounted, quickView, dialView, chartView]);
  const dialRef = useRef<ModelDialHandle>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // A look switch recolors every control at once, so their hover fades must not ease it in.
  const lookKey = `${pickerLookSkin(skin, look)}:${look}`;
  const lookKeyRef = useRef(lookKey);
  useLayoutEffect(() => {
    if (lookKeyRef.current === lookKey) return;
    lookKeyRef.current = lookKey;
    const el = dialogRef.current;
    if (!el) return;
    el.setAttribute("data-look-switch", "");
    void el.offsetWidth;
    el.removeAttribute("data-look-switch");
  }, [lookKey]);
  const quickStyleBtnRef = useRef<HTMLSpanElement>(null);
  const focusComposerAfterCloseRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const switchingRef = useRef(false);
  const pickedMaxWhileOpenRef = useRef(false);
  const [flourishId, setFlourishId] = useState(0);
  const saveTimerRef = useRef(0);
  const switchSourceRef = useRef<string | undefined>(undefined);
  const followUpRef = useRef(false);
  const queuedReply = useMemo(() => bot.messages.some((message) => message.queued), [bot.messages]);
  followUpRef.current = Boolean(state.pendingQueued?.[bot.threadId]?.length) || queuedReply || Boolean(accepted?.some((send) => send.kind === "sends-next"));
  // State, not a ref: each style draws its own stage, and what listens below has to move along with it.
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const touchStartRef = useRef({ x: 0, y: 0, stepped: true });
  const wheelRef = useRef({ at: 0, dir: 0, sum: 0 });
  const [stageWidth, setStageWidth] = useState(0);
  const bindingsId = useId();
  const quickDialogId = useId();
  const rows = useMemo(() => {
    const choices = pickerRows(state.instances, selection, preview);
    if (!continueRefusal) return choices;
    const required = modelRequirements(bot);
    return choices.filter(({ instance, cells }) => {
      const target = usageAccount(state.instances, instance.instanceId);
      if (!required.every(tool => instance.capabilities?.[tool])) return false;
      return safetyEngines[instance.driverKind] !== safetyEngines[active?.driverKind ?? ""] && target && accountReady(target) &&
        engineBadge(instance) === "ready" && cells.some(cell => !cell.offList);
    });
  }, [state.instances, selection, preview, continueRefusal, active?.driverKind, bot]);
  const draft = useMemo(() => pickerDraft(rows, preview), [rows, preview]);
  const resolvedSelection = withPickerEffort(active, selection);
  const closedFlowTier = selectionFlowTier(rows, resolvedSelection);
  const maxStillGlow = dial && !contained && !open && closedFlowTier === "max";
  useEffect(() => {
    if (!maxStillGlow) setFlourishId(0);
  }, [maxStillGlow, flourishId]);
  const row = rows.find((item) => item.instance.instanceId === draft.instanceId);
  const column = row ? pickerColumn(row, draft.model) : 0;
  const cell = row?.cells[column];
  const instance = row?.instance;
  const isCustom = instance?.models.options.some((option) => option.id === draft.model && option.custom);
  const badge = instance && engineBadge(instance);
  const canCommit = (candidate: ModelSelection) => {
    const target = rows.find((item) => item.instance.instanceId === candidate.instanceId)?.instance;
    if (continueRefusal && !target) return false;
    if (candidate.instanceId === selection.instanceId && candidate.model === selection.model) return !engineOffline(target ?? active);
    if (!target || engineOffline(target)) return false;
    const customOption = target.models.options.some((option) => option.id === candidate.model && option.custom);
    if (!customOption && needsSignIn(target)) return false;
    return target.models.options.some((option) => option.id === candidate.model);
  };
  const canSave = canCommit(draft);
  const models = useMemo(() => pickerModels(rows), [rows]);
  const modelIndex = Math.max(0, models.findIndex((item) => item.instance === instance && item.cell === cell));
  const efforts = row && cell ? pickerEfforts(row, cell) : [];
  const effortIndex = efforts.findIndex((option) => option.model ? option.model === draft.model : option.effort === draft.effort);
  const half = Math.ceil(efforts.length / 2);
  // Where the whole row has no room, the model stands beside the picked effort, so neither leaves the screen.
  const narrow = stageWidth > 0 && stageWidth < half * 130 + EFFORT_EDGE_CLEARANCE + 62;
  const split = narrow && effortIndex >= 0 ? Math.min(Math.max(half, effortIndex), effortIndex + 1) : half;
  const effortPosition = (index: number) => index < split ? index - split : index - split + 1;
  // Level labels live in lib/model-chip so the badge and tooltip localize together.
  const effortLabel = (label: string) => modelEffortLabel(label, t);
  const effortX = effortIndex >= 0 ? effortPosition(effortIndex) * 130 : 0;
  const offset = stageWidth ? Math.max(EFFORT_EDGE_CLEARANCE - stageWidth / 2 - effortX, Math.min(0, stageWidth / 2 - EFFORT_EDGE_CLEARANCE - effortX)) : 0;
  const planeStyle: CSSProperties & { "--picker-offset": string } = {
    "--picker-offset": `${offset}px`,
  };
  const family = familyOf((instance ?? active)?.driverKind);
  const custom = instance?.models.options.filter((option) => option.custom) ?? [];
  const filteredCustom = filterCustomModels(custom, query);
  const price = pickerPrice(draft.model);
  const runCost = dialRunCost(draft.model, draft.effort);

  const show = (switching = false, tryView: ModelPickerView | null = null) => {
    if (noAiYet(state.instances)) return pressStart(bot.threadId, "model");
    const next = tryView ?? loadModelPickerView();
    setTriedView(tryView);
    trackButton("model-picker-open", bot.id, "ok");
    trackScreen(SCREENS[drawn(next)]);
    const first = continueRefusal && rows[0];
    setDraft(first ? selectPickerModel(first.instance, first.cells[0]!.options[0]!.id, selection) : selection);
    setCustomOpen(false);
    setStyleOpen(false);
    setQuery("");
    setFlourishId(0);
    pickedMaxWhileOpenRef.current = false;
    focusComposerAfterCloseRef.current = false;
    previousFocusRef.current = null;
    switchingRef.current = switching;
    switchSourceRef.current = switching ? noReplySource(bot)?.id : undefined;
    setOpen(true);
  };
  useImperativeHandle(switchControl, () => () => show(true));
  const close = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = 0;
    if (pickedMaxWhileOpenRef.current && !reducedMotion()) {
      setFlourishId((id) => id + 1);
    }
    pickedMaxWhileOpenRef.current = false;
    setOpen(false);
  };
  const closeQuick = (returnFocus: "trigger" | "composer" | "none" = "none") => {
    close();
    if (returnFocus === "trigger") (previousFocusRef.current ?? triggerRef.current)?.focus({ preventScroll: true });
    else if (returnFocus === "composer") focusComposerOnActivation({ activatedElement: triggerRef.current });
  };
  const recordMaxPick = (candidate: ModelSelection) => {
    if (!dial || contained) return;
    const target = rows.find((item) => item.instance.instanceId === candidate.instanceId)?.instance;
    pickedMaxWhileOpenRef.current = selectionFlowTier(rows, withPickerEffort(target, candidate)) === "max";
  };
  const commitQuick = (candidate: ModelSelection) => {
    if (!canCommit(candidate)) return;
    recordMaxPick(candidate);
    setDraft(candidate);
    if (switchingRef.current) {
      switchFromNoReply(bot, candidate, switchSourceRef.current, state.instances, () => followUpRef.current, dispatch, onSwitching, onRerunSettled);
      close();
    } else {
      dispatch({ type: "setModel", botId: bot.id, selection: candidate, continueRefusal });
    }
  };
  useEffect(() => () => clearTimeout(saveTimerRef.current), []);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("orbit:model-picker", { detail: { id: bindingsId, open } }));
    if (open) window.addEventListener("orbit:close-model-picker", close);
    return () => {
      window.removeEventListener("orbit:close-model-picker", close);
      if (open) window.dispatchEvent(new CustomEvent("orbit:model-picker", { detail: { id: bindingsId, open: false } }));
    };
  }, [bindingsId, open]);
  const finishSave = () => {
    close();
    if (focusComposerAfterCloseRef.current) {
      focusComposerOnActivation({ activatedElement: triggerRef.current, onDeclined: () => previousFocusRef.current?.focus() });
    }
  };
  const save = (candidate: ModelSelection = draft, fromKeyboard = false, closeDelay = 0) => {
    if (saveTimerRef.current) return false;
    if (!canCommit(candidate)) {
      if (fromKeyboard && sameModelSelection(candidate, resolvedSelection)
        && !bot.pendingModelSelection && !switchingRef.current) {
        focusComposerAfterCloseRef.current = !contained;
        finishSave();
      }
      return false;
    }
    recordMaxPick(candidate);
    focusComposerAfterCloseRef.current = !contained && (fromKeyboard || !switchingRef.current);
    if (switchingRef.current) switchFromNoReply(bot, candidate, switchSourceRef.current, state.instances, () => followUpRef.current, dispatch, onSwitching, onRerunSettled);
    else {
      if (dialView) switchVia("dial");
      dispatch({ type: "setModel", botId: bot.id, selection: candidate, continueRefusal });
    }
    if (closeDelay) saveTimerRef.current = window.setTimeout(finishSave, closeDelay);
    else finishSave();
    return true;
  };
  const pick = (next: ModelSelection) => {
    setDraft(next);
    setCustomOpen(false);
  };
  const chooseStyle = (next: ModelPickerView) => {
    setTriedView(null);
    saveModelPickerView(next, "picker");
    // The strip unmounts with the focused tile.
    requestAnimationFrame(() => { if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus(); });
  };
  // The shown view takes focus back, so its keys and Enter work again.
  const refocus = () => dialogRef.current?.focus();
  const stripFromRef = useRef<HTMLElement | null>(null);
  const openStrip = () => {
    const from = document.activeElement;
    if (!open && from instanceof HTMLElement && from !== document.body) previousFocusRef.current = from;
    stripFromRef.current = from instanceof HTMLElement && dialogRef.current?.contains(from) && !from.closest("[data-picker-style-button]") ? from : null;
    setStyleOpen(true);
  };
  const closeStrip = () => {
    setStyleOpen(false);
    if (document.activeElement?.closest("[data-picker-style-strip]")) refocus();
  };
  useBackLayer(open && styleOpen && !quickView, closeStrip);
  const toggleStrip = () => (styleOpen ? closeStrip() : openStrip());
  // The view sits inert under the strip, so its focus can only come back once the strip is closed.
  useLayoutEffect(() => {
    if (!styleOpen && document.activeElement === dialogRef.current) stripFromRef.current?.focus({ preventScroll: true });
  }, [styleOpen]);
  const styleButton = dial ? <PickerStyleButton shown={shown} open={styleOpen} onToggle={toggleStrip} /> : null;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.code !== shortcutCode("model") || optionTypes(event)) return;
      // Only picker and trapping dialogs block Alt+M (prevents a second
      // picker over its own dialog, and keeps the Team Library's
      // capture-phase focus trap intact). Compatible dialogs such as
      // Settings must not swallow the shortcut — the picker renders above
      // them (z-100 over z-50).
      if (!shortcutEnabled || (!open && document.querySelector('[data-model-picker-content], [aria-labelledby="team-library-title"]'))) return;
      event.preventDefault();
      if (open) close();
      else show();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, shortcutEnabled, selection, quickView, closedFlowTier]);
  // What's New opens the picker Alt+M would open.
  useEffect(() => {
    if (!shortcutEnabled || open) return;
    const onOpen = (event: Event) => {
      const view = (event as CustomEvent<{ view?: string } | null>).detail?.view;
      show(false, view === "quick" || view === "dial" ? view : null);
      if (view === "styles" && dial) openStrip();
    };
    window.addEventListener("orbit:open-model-picker", onOpen);
    return () => window.removeEventListener("orbit:open-model-picker", onOpen);
  }, [open, shortcutEnabled, selection, dial]);

  useEffect(() => {
    if (!open || quickView) return;
    void refreshInstances("failed");
    const previous = previousFocusRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : triggerRef.current);
    previousFocusRef.current = previous;
    dialogRef.current?.focus();
    return () => {
      if (!focusComposerAfterCloseRef.current) previous?.focus();
    };
  }, [contained, open, quickView, refreshInstances]);

  useEffect(() => {
    if (!open || !stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.deltaY) return;
      if ((dialView || chartView) && !dialWheel(wheelRef.current, event)) return;
      const direction = event.deltaY > 0 ? "ArrowDown" : "ArrowUp";
      setDraft((current) => movePicker(rows, withPickerEffort(state.instances.find((item) => item.instanceId === current.instanceId), current), direction));
      setCustomOpen(false);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [open, stage, rows, state.instances, dialView, chartView]);

  // Touch equivalent of the wheel handler above: the stage isn't a scroll
  // container, so a plain touchmove does nothing. One gesture steps once,
  // on the dominant axis, when it first crosses the threshold.
  useEffect(() => {
    if (!open || !stage) return;
    const THRESHOLD = 40;
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      touchStartRef.current = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY, stepped: false };
    };
    const onTouchMove = (event: TouchEvent) => {
      // A ref, not a closure local: `rows` changes identity on every step
      // (setDraft below), which re-subscribes this effect mid-gesture.
      const start = touchStartRef.current;
      event.preventDefault();
      if (start.stepped) return;
      const dx = start.x - event.touches[0]!.clientX;
      const dy = start.y - event.touches[0]!.clientY;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < THRESHOLD) return;
      const direction = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "ArrowRight" : "ArrowLeft") : (dy > 0 ? "ArrowDown" : "ArrowUp");
      setDraft((current) => movePicker(rows, withPickerEffort(state.instances.find((item) => item.instanceId === current.instanceId), current), direction));
      setCustomOpen(false);
      start.stepped = true;
    };
    stage.addEventListener("touchstart", onTouchStart, { passive: true });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
    };
  }, [open, stage, rows, state.instances]);

  useEffect(() => {
    if (!open || !stage) return;
    const resize = () => setStageWidth(stage.getBoundingClientRect().width);
    if (!dialView) resize();
    const observer = dialView ? null : new window.ResizeObserver(([entry]) => {
      if (entry) setStageWidth(entry.contentRect.width);
    });
    observer?.observe(stage);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      observer?.disconnect();
      document.body.style.overflow = overflow;
    };
  }, [open, stage, dialView]);

  // Display-only: the accent dot is engine-driven, so effortless models
  // (wizard bots, muse) still show it; only the effort label stays gated
  // on displayedChipEffort. No state changes here.
  const chipEffort = displayedChipEffort(active, selection.model, selection.effort);
  const effortFull = chipEffort ? t("model.effortChip", { level: chipEffortLabel(chipEffort, t) }) : "";
  const effortShort = chipEffort ? chipEffortShortLabel(chipEffort, t) : "";
  const unnamed = !active && (noAi || !selection.model);
  const chipName = unnamed ? t("model.choose") : modelChipText({ instance: active, model: selection.model, effort: selection.effort }, t);
  const nextReply = switchHeld({ modelSelection: bot.modelSelection, pendingModelSelection: bot.pendingModelSelection ?? undefined });
  const phoneName = chipPhoneName(active?.driverKind, chipName);
  const glowStyle: (CSSProperties & { "--quick-accent": string }) | undefined = maxStillGlow ? { "--quick-accent": modelFamilyAccent(active?.driverKind) } : undefined;
  const stripHostStyle: CSSProperties & { "--picker-accent": string } = { "--picker-accent": modelFamilyAccent(active?.driverKind) };
  if (continueRefusal && !rows.length) return null;
  const trigger = continueRefusal ? (
    <button ref={triggerRef} type="button" data-one-press="brief" className={ENGINE_GUIDE_BUTTON} aria-haspopup="dialog" aria-expanded={open} onClick={() => show()}>{t("model.choose")}</button>
  ) : (
    <button
      ref={triggerRef}
      type="button"
      data-one-press="brief"
      onClick={() => (quickView && open ? close() : show())}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-controls={quickView && open ? quickDialogId : undefined}
      aria-keyshortcuts={shortcutEnabled ? SHORTCUTS.model.join("+") : undefined}
      data-light={(maxStillGlow && LIGHT_SKIN_IDS.has(skin)) || undefined}
      className={cn("flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-[3px] [corner-shape:bevel] border border-hairline/40 bg-control/60 py-1 pl-2 pr-2.5 text-[13px] text-ink hover:bg-raised-hover", maxStillGlow && "relative quick-header-max")}
      style={glowStyle}
      title={unnamed ? chipName : modelChipTitle({ mode: selection.mode, instance: active, model: selection.model, effort: selection.effort }, t)}
      data-tip-key={shortcutEnabled ? shortcutLabel("model") : undefined}
    >
      {maxStillGlow && flourishId > 0 && <QuickMaxFlourish key={flourishId} onDone={() => setFlourishId(0)} />}
      {active ? <ProviderBrandMark driverKind={active.driverKind} size={14} className="shrink-0" /> : <Sparkles size={14} className="shrink-0 text-accent" />}
      {/* Only the label side may shrink: a long name truncates in place while
          the accent dot, effort, and chevron stay visible at any width. The
          label is always the full selected model — never the bare engine
          name — so the header matches Bot details at every width. */}
      <span data-model-label className="min-w-0 max-w-[160px] truncate">
        {phoneName === chipName ? chipName : (
          <>
            <span className="max-md:hidden">{chipName}</span>
            <span className="md:hidden">{phoneName}</span>
          </>
        )}
      </span>
      {active && !noAi && (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: modelFamilyAccent(active.driverKind) }} />
      )}
      {chipEffort && (
        <span data-model-effort className="shrink-0 whitespace-nowrap text-[12px] text-ink-secondary">{" "}{effortShort === effortFull ? effortFull : (
          <><span className="max-md:hidden">{effortFull}</span><span className="md:hidden">{effortShort}</span></>
        )}</span>
      )}
      {nextReply && <span data-model-next className="shrink-0 whitespace-nowrap text-[12px] text-ink-secondary">{t("model.nextReply")}</span>}
      <ChevronDown size={14} className={cn("shrink-0 text-ink-secondary transition-transform", open && "rotate-180", !contained && active && "@max-4xl/chathead:hidden")} />
    </button>
  );

  const setup = <>
    {chartView && instance && (badge === "checking" || badge === "unavailable") && <span role="status">{engineBadgeText(instance.snapshot, badge, t)}</span>}
    {instance && (badge === "not-installed" || (!isCustom && badge === "sign-in")) && <EngineSetup className="picker-setup" instance={badge === "sign-in" ? row.signIn : instance} intent={isCustom ? "inject" : "cloud"} />}
    {custom.length > 0 && <button type="button" className="text-xs text-ink-secondary hover:text-ink" aria-expanded={customOpen} onClick={() => setCustomOpen(!customOpen)}>{t("model.useLocalCount", { count: custom.length })}</button>}
    {customOpen && instance && <div className="model-cross-custom">
      <input value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t("model.searchLocal")} placeholder={t("model.searchLocal")} className="w-full rounded-lg bg-inset px-3 py-2 text-base sm:text-sm text-ink" />
      {filteredCustom.map((option) => <button key={option.id} data-list-press={option.id} type="button" data-custom-option={option.id} className="block w-full rounded-lg px-3 py-2 text-left text-sm text-ink hover:bg-control" onClick={() => { if (option.id === draft.model) save(); else pick(selectPickerModel(instance, option.id, draft)); }}>{option.label}</button>)}
      {filteredCustom.length === 0 && <p className="text-xs text-ink-secondary">{t("palette.noMatch", { query })}</p>}
    </div>}
  </>;

  const dialog = (
    <div className="model-cross-backdrop animate-fade-in" data-look={look} data-skin={pickerLookSkin(skin, look)} data-light={light || undefined} data-picker-family={family} data-contained={contained || undefined} data-closing={presence.closing || undefined} inert={presence.closing} onMouseDown={(event) => {
      if (styleOpen) {
        if (!(event.target instanceof Element && event.target.closest("[data-picker-style-strip], [data-picker-style-button]"))) closeStrip();
        return;
      }
      if (event.target === event.currentTarget || (event.target instanceof Element && event.target.matches(".model-cross-plane, .model-cross-stage"))) close();
    }}>
      <div
        ref={dialogRef}
        data-model-picker-content={!presence.closing || undefined}
        role={presence.closing ? undefined : "dialog"}
        aria-modal={!presence.closing || undefined}
        aria-label={t("model.choose")}
        aria-describedby={bindingsId}
        tabIndex={-1}
        className="model-cross-dialog"
        data-touch-picker-legend={showTouchPickerLegend() ? undefined : dial ? "keys" : "hidden"}
        onKeyDownCapture={(event) => {
          if (!styleOpen || event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          setStyleOpen(false);
          refocus();
        }}
        onKeyDown={(event) => {
          // focus lingers in the fading dialog for a frame; let Alt+M through to reopen it
          if (presence.closing) return;
          event.stopPropagation();
          if (isImeKey(event.nativeEvent) || optionTypes(event)) return;
          if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === shortcutCode("pickerStyle")) {
            event.preventDefault();
            if (event.repeat) return;
            toggleStrip();
            return;
          }
          const modelKey = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === shortcutCode("model");
          // The view sits inert under the style menu: only the focus trap's Tab and Alt+M reach past it.
          if (styleOpen && event.key !== "Tab" && !modelKey) return;
          if ((dialView || chartView) && dialRef.current?.key(event)) return;
          if (event.key === "Escape" || modelKey) {
            event.preventDefault();
            close();
          } else if (event.key === "Enter") {
            // Focus is only an affordance: Enter always commits, no matter
            // which selection cell holds focus. Action buttons and the
            // search field keep their native activation.
            const focused = event.target instanceof HTMLElement ? event.target : null;
            const customId = focused?.closest("[data-custom-option]")?.getAttribute("data-custom-option");
            if (customId && instance) {
              // Custom options sit outside the arrow-key grid, so Tab+Enter
              // is their only keyboard path: commit the focused option.
              event.preventDefault();
              save(selectPickerModel(instance, customId, draft), true);
              return;
            }
            if (event.target !== event.currentTarget && !(focused && focused.closest("[data-model-cell], [data-picker-effort]"))) return;
            event.preventDefault();
            save(draft, true);
          } else if (event.key === "Tab" && !styleOpen) {
            const buttons = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]') ?? []);
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          } else if (event.key === "Tab") {
            // Tab stops only: the view goes inert under the style menu, and its unchecked tiles sit at tabindex -1.
            const buttons = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]') ?? [])
              .filter((el) => el.tabIndex >= 0 && !el.closest("[inert]"));
            // The trap always moves focus itself: arrows can leave it on a tile that is no stop, where the browser's Tab would leave the picker.
            event.preventDefault();
            const active = document.activeElement;
            const at = buttons.indexOf(active as HTMLElement);
            // Off the list (the dialog itself, or a tile the arrows reached), it sits after the stops that come before it in the DOM.
            const next = at >= 0 ? at + (event.shiftKey ? -1 : 1)
              : buttons.filter((el) => active && el.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING).length - (event.shiftKey ? 1 : 0);
            buttons[(next + buttons.length) % buttons.length]?.focus();
          } else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key) && !(event.target instanceof HTMLInputElement)) {
            event.preventDefault();
            pick(movePicker(rows, draft, event.key));
          }
        }}
      >
        <header className="model-cross-header">
          <h2 className="sr-only">{t("model.choose")}</h2>
          {dialView && instance && <EngineBadge instances={state.instances} instance={instance} custom={isCustom} />}
          {styleButton}
          <button data-picker-action type="button" className={cn(styleOpen && "picker-under-strip")} inert={styleOpen} onClick={close} aria-label={t("createBot.cancel")}><X size={18} /></button>
        </header>
        <div className={cn("contents", styleOpen && "picker-under-strip")} inert={styleOpen}>
        {/* Releasing the wave canvas while the closing dial is still visible can flash white. */}
        {dialView ? <ModelDial open={presence.mounted} surface={dialSurface} rows={rows} current={selection} draft={draft} canCommit={canCommit} onDraft={pick} onSave={save} handle={dialRef} stageRef={setStage} bindingsId={bindingsId} />
          : chartView ? <ModelChart rows={rows} draft={draft} current={selection} canCommit={canCommit} onDraft={pick} onSave={save} handle={dialRef} stageRef={setStage}>{setup}</ModelChart> : <>
        <div ref={setStage} className="model-cross-stage" aria-label={t("engines.models")}>
          <div className="model-cross-plane" data-narrow={narrow || undefined} style={planeStyle}>
            <div className="model-cross-column" style={{ transform: `translateY(calc(${modelIndex} * -1 * var(--picker-y-step)))` }}>
              {models.map((item) => {
                const selected = item.instance === instance && item.cell === cell;
                const option = item.cell;
                const id = selected ? draft.model : option.options[0]!.id;
                const gpt = id.match(/^(gpt-[\d.]+)-(astra|sol|terra|luna)$/i);
                const ModelIcon = /astra/i.test(id) ? Atom : /sol/i.test(id) ? Sun : /terra/i.test(id) ? Mountain
                  : /luna/i.test(id) ? MoonStar : /fable/i.test(id) ? BookOpen : /haiku/i.test(id) ? Leaf
                  : /opus/i.test(id) ? Sun : /sonnet/i.test(id) ? Sparkles : Orbit;
                // Contributor variants read as a short card ("Meta Muse 1.3" +
                // Contrib badge) with the full catalog name kept in
                // aria-label/title for screen readers and tooltips. Off-list
                // pins stay verbatim (no rename, no badge) so the accessible
                // name keeps the exact pinned id and off-list note.
                const shortContrib = !gpt && !option.offList && option.options.length === 1 && /-contributor$/i.test(option.options[0]!.id);
                const fullName = shortContrib ? option.options[0]!.label : option.label;
                const shortName = shortContrib ? option.options[0]!.label.replace(/\s+contributor$/i, "") : option.label;
                return (
                  <button
                    key={`${item.instance.instanceId}:${option.options[0]!.id}`}
                    type="button"
                    data-model-row={item.instance.instanceId}
                    data-model-cell={option.options[0]!.id}
                    aria-pressed={selected}
                    aria-label={shortContrib ? fullName : undefined}
                    tabIndex={selected ? 0 : -1}
                    className="model-cross-cell"
                    title={shortContrib ? fullName : option.options.map((model) => (model.builtOn ? t("model.builtOn", { name: model.builtOn }) : model.id)).join("\n")}
                    onClick={() => { if (selected) save(); else pick(selectPickerModel(item.instance, id, draft)); }}
                  >
                    {item.instance.driverKind === "museAgent" || item.instance.driverKind === "glimmerAgent" ? <ProviderBrandMark driverKind={item.instance.driverKind} size={30} /> : <ModelIcon size={30} strokeWidth={1.1} aria-hidden />}
                    <span className="model-cross-engine">{gpt ? gpt[1]!.replace("gpt-", "GPT ") : item.label}</span>
                    <span className="model-cross-name">{gpt ? gpt[2]![0]!.toUpperCase() + gpt[2]!.slice(1) : besideLab(shortName)}</span>
                    {shortContrib && <span className="model-cross-badge">Contrib</span>}
                    {option.offList && <span className="model-cross-note">{t("model.offList")}</span>}
                  </button>
                );
              })}
            </div>
            {cell && <div data-model-chrome className="model-cross-chrome model-cross-model-chrome" aria-hidden />}
            {efforts.length > 0 && <div data-effort-axis className="model-cross-efforts" aria-label={t("model.effort")}>
              {efforts.map((option, index) => {
                const EffortIcon = option.label === "low" ? Sparkle
                  : option.label === "medium" ? Orbit : option.label === "high" ? Sparkles : option.label === "xhigh" ? Sun : Hexagon;
                return <button
                  key={option.id}
                  type="button"
                  className="model-cross-cell model-cross-effort"
                  data-model-tier={option.model}
                  data-picker-effort={option.id}
                  aria-pressed={index === effortIndex}
                  tabIndex={index === Math.max(effortIndex, 0) ? 0 : -1}
                  style={{ transform: `translateX(calc(${effortPosition(index)} * var(--picker-x-step)))` }}
                  onClick={() => { if (index === effortIndex) save(); else pick(selectPickerEffort(draft, option)); }}
                >
                  <EffortIcon size={26} strokeWidth={1.1} aria-hidden />
                  <span className="model-cross-name">{effortLabel(option.label)}</span>
                </button>;
              })}
              {effortIndex >= 0 && <div data-effort-chrome className="model-cross-chrome model-cross-effort-chrome" aria-hidden style={{ transform: `translateX(calc(${effortPosition(effortIndex)} * var(--picker-x-step)))` }} />}
            </div>}
            <button data-picker-action type="button" className="model-cross-chevron model-cross-up" aria-label={t("model.previousModel")} onClick={() => pick(movePicker(rows, draft, "ArrowUp"))}><ChevronUp size={14} /></button>
            <button data-picker-action type="button" className="model-cross-chevron model-cross-down" aria-label={t("model.nextModel")} onClick={() => pick(movePicker(rows, draft, "ArrowDown"))}><ChevronDown size={14} /></button>
          </div>
          {efforts.length > 0 && <>
            <button data-picker-action type="button" className="model-cross-chevron model-cross-left" aria-label={t("model.previousEffort")} style={{ left: `max(24px, calc(50% - ${(split + 0.65) * 130}px))` }} onClick={() => pick(movePicker(rows, draft, "ArrowLeft"))}><ChevronLeft size={14} /></button>
            <button data-picker-action type="button" className="model-cross-chevron model-cross-right" aria-label={t("model.nextEffort")} style={{ left: `min(calc(100% - 24px), calc(50% + ${(efforts.length - split + 0.65) * 130}px))` }} onClick={() => pick(movePicker(rows, draft, "ArrowRight"))}><ChevronRight size={14} /></button>
          </>}
          <button data-picker-action type="button" className="model-cross-edge model-cross-top" style={{ left: `calc(50% + ${offset}px)` }} aria-label={t("model.previousModel")} onClick={() => pick(movePicker(rows, draft, "ArrowUp"))}><ChevronUp size={12} /></button>
          <button data-picker-action type="button" className="model-cross-edge model-cross-bottom" style={{ left: `calc(50% + ${offset}px)` }} aria-label={t("model.nextModel")} onClick={() => pick(movePicker(rows, draft, "ArrowDown"))}><ChevronDown size={12} /></button>
        </div>
        <div className="model-cross-options">
          <div aria-live="polite" className="flex min-w-0 flex-wrap items-center justify-center gap-2 text-xs text-ink-secondary">
            <span data-picker-current-model>{t("model.automatic")}</span>
            <span data-picker-current-model className="break-all text-ink">{t("model.automaticHelp", { name: (cell?.options[0]?.builtOn ? cell.label : draft.model) || t("model.unresolved") })}</span>
            {effortIndex >= 0 && <span>{t("model.effort")}: {effortLabel(efforts[effortIndex]!.label)}</span>}
            {price && <span data-model-price className="shrink-0 whitespace-nowrap" title={t("model.priceUnits")}>{price} {t("model.pricePerMillion")}</span>}
            {runsFree(draft.model) && <span data-model-price className="shrink-0 whitespace-nowrap">{t("model.free")}</span>}
            {runCost != null && <span data-model-run-cost className="shrink-0 whitespace-nowrap">{formatCost(runCost)}{t("model.dial.perTask")}</span>}
            {!instance && <span>{t("model.offList")}</span>}
            {instance && <EngineBadge instances={state.instances} instance={instance} model={draft.model} custom={isCustom} />}
          </div>
          {setup}
        </div>
        <footer className="model-cross-footer" id={bindingsId}>
          <span data-picker-key-legend className="model-cross-binding">{shortcutKeys("model").map((key) => <kbd key={key}>{key}</kbd>)}{t("model.close")}</span>
          {dial && <span data-picker-key-legend className="model-cross-binding">{shortcutKeys("pickerStyle").map((key) => <kbd key={key}>{key}</kbd>)}{t("model.style")}</span>}
          <span data-picker-key-legend className="model-cross-binding"><kbd>↑</kbd><kbd>↓</kbd>{t("model.engineAxis")}</span>
          <span data-picker-key-legend className="model-cross-binding"><kbd>←</kbd><kbd>→</kbd>{t("model.modelAxis")}</span>
          <button type="button" disabled={!canSave} className="model-cross-binding" onClick={() => save()}><kbd>Enter</kbd>{t("settings.profile.save")}</button>
          <button data-picker-action type="button" className="model-cross-binding" onClick={close}><kbd>Esc</kbd>{t("createBot.cancel")}</button>
        </footer>
        </>}
        </div>
        {stripShown && <PickerStyleStrip closing={strip.closing} shown={shown} styles={styles} picked={picked} skin={skin} onStyle={chooseStyle} onLook={savePickerLook} onDone={closeStrip} />}
      </div>
    </div>
  );

  return (
    <div className={cn(contained ? "w-full" : "relative", className)}>
      {contained ? (
        // Stacked like the neighboring card sections (Project folder,
        // Connected apps): label and description above, the model control
        // in a full-width row below. The side-by-side row squeezed the
        // label into a ~60px column next to the nowrap chip.
        <div className="flex flex-col gap-3">
          {label}
          <div className="flex">{trigger}</div>
        </div>
      ) : trigger}
      {presence.mounted && (quickView ? (
        globalThis.document ? createPortal(
          <>
            <QuickModelPicker
              id={quickDialogId}
              cardRef={dialogRef}
              skin={skin}
              look={look}
              closing={presence.closing}
              rows={rows}
              notice={row => <EngineBadge instances={state.instances} instance={row.instance} />}
              triggerRef={triggerRef}
              styleButtonRef={quickStyleBtnRef}
              styleOpen={styleOpen}
              onToggleStyle={toggleStrip}
              onCloseStyle={closeStrip}
              onClose={closeQuick}
              onCommit={commitQuick}
              refreshInstances={refreshInstances}
              selection={resolvedSelection}
            />
            {stripShown && (
              <div
                className="picker-style-host"
                data-look={look} data-skin={pickerLookSkin(skin, look)}
                data-light={light || undefined}
                style={stripHostStyle}
                onKeyDownCapture={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    closeStrip();
                  } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === shortcutCode("pickerStyle")) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) closeStrip();
                  } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === shortcutCode("model")) {
                    event.preventDefault();
                    event.stopPropagation();
                    closeQuick("trigger");
                  }
                }}
              >
                <PickerStyleStrip
                  closing={strip.closing}
                  shown={shown}
                  styles={styles}
                  picked={picked}
                  skin={skin}
                  anchor={quickStyleBtnRef}
                  onStyle={chooseStyle}
                  onLook={savePickerLook}
                  onDone={closeStrip}
                />
              </div>
            )}
          </>,
          document.body,
        ) : null
      ) : (globalThis.document ? createPortal(dialog, document.body) : dialog))}
      {warmDial && !presence.mounted && <WarmDial look={look} family={family} rows={rows} selection={selection} canCommit={canCommit} painted={oneAway} />}
    </div>
  );
}
