import { FolderOpen, Settings, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, useStore, useStoreDispatch, type Bot } from "@/state/store";
import { isImeKey } from "@/lib/composer-enter";
import { stateForBot } from "@/lib/mascot";
import { WorkingFolderField } from "./WorkingFolderField";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { once } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { DRAWER_PANEL_HEADER } from "@/lib/drawer-button";
import { useI18n } from "@/lib/i18n";
import { memoryNotesEnabled } from "@/lib/feature-flags";
import { showBotVoiceAndStartupSettings, showDisabledShareTerminal } from "@/lib/friends-chrome";
import {
  askMemory,
  dropMemory,
  editMemory,
  flushMemory,
  keepMemory,
  memoryDraft,
  memoryEdits,
  memoryOvertaken,
  memorySaves,
  openMemory,
  watchMemory,
  type MemoryLatest,
} from "@/lib/memory-drafts";
import { lastMemory, rememberMemory } from "@/lib/memory-last";
import { requestNotificationPermission } from "@/lib/notify";
import { ServerError } from "@/lib/server-error-text";
import { useSavedField } from "@/lib/saved-field";
import { saveField } from "../../shared/saved-field";
import { folderProblem } from "@/lib/folder-error";
import { shortPath } from "@/lib/short-path";
import { MOTION_MODERATE_MS } from "@/lib/motion";
import { hapticTick, reducedMotion } from "@/lib/phone-swipe";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useSettingsSwipe } from "@/lib/use-settings-swipe";
import { useDetailsTabs } from "@/lib/use-details-tabs";
import { BotAvatar } from "./Avatar";
import { BotAlarms } from "./BotAlarms";
import { BotProfileAvatarCard } from "./BotProfileAvatarCard";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { currentTask, MemoryDoneButton, MemoryEmpty, MemoryFile, MemoryGroup, SaveState, type MemorySaveStatus, type MemoryTopic } from "./MemoryGroups";
import { DETAILS_BOX, DETAILS_INPUT, DETAILS_ROW, DetailsSwitch, FitTextarea, SwitchRow } from "./BotDetailsRows";
import { KeepGoingMark, keepGoingMarkState, useKeepGoingIgnite } from "./KeepGoingMark";
import { useBotModel } from "./BotModelLine";
import { SegmentedRow } from "./Segmented";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { MemoryCleanRow } from "./MemoryCleanRow";
import { MemoryCleanIcon } from "./MemoryCleanMotion";
import { RenameActions } from "./RenameActions";
import { useMemoryClean } from "@/lib/memory-clean";
import { memoryTargetLine } from "@/lib/memory-recent";
import { botAsks } from "@/lib/asks";
import { useCoverChat } from "@/lib/cover-chat";
import { lazyView } from "@/lib/stale-build";
import { watchMemoryChange } from "@/lib/memory-clean-events";
import { VoiceSettings } from "./VoiceSettings";
import { LazyView } from "./LazyView";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { Fold } from "./Fold";
import { SaveStatus } from "./SaveStatus";
import { STACK_BELOW, useStage } from "./MemoryMapStage";
// the map's CSS comes with Bot details, so a Memory tab open never waits on a stylesheet
import "./MemoryMap.css";
import { trackFeature, trackFeatureOnce } from "@/lib/usage-stats";

// One Bot Details is up at a time. A bot switch mounts the next panel (keyed by
// bot) while the last is still up, and must not replay the slide-in.
let panelsUp = 0;

function Field({
  label,
  hint,
  status,
  children,
}: {
  label: string;
  hint?: string;
  status?: ReactNode;
  children: React.ReactNode;
}) {
  return (
    <label className={cn(DETAILS_ROW, "block")} onClick={(event) => {
      if (event.target === event.currentTarget) event.preventDefault();
    }}>
      <div className={cn("mb-1.5 text-[14px] font-medium text-ink", status && "sticky top-0 z-10 bg-card")}>
        {label}
        {status}
        {hint && <div className="mt-0.5 break-keep text-[12px] font-normal leading-relaxed text-ink-secondary">{hint}</div>}
      </div>
      {children}
    </label>
  );
}

/** Where a bot's shell tools run. Set per bot; each task pins its own copy
 * on its first turn (the server does the pinning — Claude keeps sessions
 * per project folder, so a folder must not move under a live task). The
 * PATCH is made directly rather than through updateBot: the server
 * validates the path and a rejected folder must not stick in local state. */
/** Keep a complete catalog phrase; wrap one `{name}` slot in JSX. */
function phraseWithNode(phrase: string, name: string, node: ReactNode): ReactNode {
  const token = `{${name}}`;
  const at = phrase.indexOf(token);
  if (at < 0) return phrase;
  return (
    <>
      {phrase.slice(0, at)}
      {node}
      {phrase.slice(at + token.length)}
    </>
  );
}

const KEEP_GOING_PAUSED = {
  "no-progress": "bot.keepGoingNoProgress",
  "bot-paused": "bot.keepGoingBotPaused",
  "other-pc": "bot.keepGoingOtherPc",
  "task-changed": "bot.keepGoingTaskChanged",
  "usage-unknown": "bot.keepGoingUsageUnknown",
  "usage-stale": "bot.keepGoingUsageStale",
  "usage-low": "bot.keepGoingUsageLow",
  waiting: "bot.keepGoingWaiting",
} as const;

function KeepGoingCard({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const rowRef = useRef<HTMLDivElement>(null);
  const request = state.settingsKeepGoingRequest ?? 0;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = Boolean(bot.keepGoing);
  const paused = bot.keepGoing?.paused;
  const keepGoingState = keepGoingMarkState(bot);
  const keepGoingIgnite = useKeepGoingIgnite(bot.id, keepGoingState);
  const botModel = useBotModel(bot);

  const toggle = async () => {
    setSaving(true);
    setError(null);
    try {
      const result: { bot?: Bot } = await api(`/api/bots/${bot.id}/keep-going`, {
        method: "POST",
        body: JSON.stringify({ on: !on }),
      });
      trackFeature(on ? "agentic.off" : "agentic.on");
      if (result.bot) dispatch({ type: "botPatched", bot: result.bot });
    } catch (e) {
      setError(on && e instanceof ServerError && e.status === 409 ? e.raw : e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (request > 0) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [request]);

  return (
    <div ref={rowRef} data-settings-keep-going className={DETAILS_BOX}>
      <div className={DETAILS_ROW}>
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-2">
            <KeepGoingMark
              state={keepGoingState ?? "off"}
              size={14}
              accent={botModel?.accent}
              burstKey={keepGoingIgnite.burstKey}
              onBurstDone={keepGoingIgnite.clearBurst}
            />
            <div className="truncate text-[14px] font-medium text-ink">{t("bot.keepGoing")}</div>
          </div>
          <DetailsSwitch on={on} label={t("bot.keepGoing")} disabled={saving} className="disabled:cursor-wait" onToggle={() => void toggle()} />
        </div>
        <div className="mt-1 whitespace-pre-line break-keep text-[12px] leading-relaxed text-ink-secondary">
          {paused ? t("bot.keepGoingPaused", { reason: t(KEEP_GOING_PAUSED[paused]) }) : t("bot.keepGoingHelp")}
        </div>
        {error && <div className="mt-2 text-[12px] text-danger">{error}</div>}
      </div>
    </div>
  );
}

function WorkingFolder({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const { capabilities } = useDesktopCapabilities();
  const home = capabilities.host.homeDir;
  const { draft, change: setDraft, saving, save: submit, error, setError } = useSavedField(`bot:${bot.id}:folder`);
  const canPick = Boolean(window.ogb?.pickFolder);
  const task = bot.tasks?.find((t) => t.threadId === bot.threadId);
  const pinned = task?.cwd; // undefined = not yet, null = legacy home, string = folder
  const liveCwd = pinned === undefined ? bot.cwd : pinned;
  const pinnedElsewhere = pinned !== undefined && (pinned ?? undefined) !== (bot.cwd ?? undefined);

  const save = (cwd: string | null) => submit(async () => {
    setError(null);
    const result: { bot?: Bot } = await api(`/api/bots/${bot.id}`, {
      method: "PATCH",
      body: JSON.stringify({ cwd }),
    });
    if (result.bot) dispatch({ type: "folderSaved", botId: bot.id, before: bot.cwd, cwd: result.bot.cwd });
  }).catch((cause) => setError(folderProblem(cause, t)));
  const pick = async () => {
    const chosen = await window.ogb?.pickFolder?.(bot.cwd ?? undefined);
    if (chosen) void save(chosen);
  };

  return (
    <div className={DETAILS_BOX}>
      <div className={DETAILS_ROW}>
        <div className="flex items-center justify-between gap-3">
          <div className="text-[14px] font-medium text-ink">{t("bot.workingFolder")}</div>
          {canPick && (
            <div className="flex shrink-0 items-center gap-2">
              <button onClick={() => void pick()} disabled={saving} className={cn(ROW_BUTTON, "gap-1.5 text-ink")}>
                <FolderOpen size={13} aria-hidden="true" /> {t("bot.workingFolderChoose")}
              </button>
              {bot.cwd && (
                <button onClick={() => void save(null)} disabled={saving} className={ROW_BUTTON}>
                  {t("bot.workingFolderClear")}
                </button>
              )}
            </div>
          )}
        </div>
        {canPick ? (
          <div className="mt-1 truncate text-[13px] text-ink" title={bot.cwd ?? undefined}>
            {bot.cwd ? shortPath(bot.cwd, home) : <span className="text-ink-secondary">{t("bot.workingFolderEmpty")}</span>}
          </div>
        ) : (
          <WorkingFolderField value={draft ?? bot.cwd ?? ""} onChange={setDraft} onSave={() => void save((draft ?? bot.cwd ?? "").trim() || null)} disabled={saving || draft === null} />
        )}
        {error && <div className="mt-2 text-[12px] text-danger">{error}</div>}
        {pinnedElsewhere && (
          <div className="mt-1 break-words text-[12px] leading-relaxed text-ink-secondary">
            {pinned
              ? phraseWithNode(t("bot.workingFolderPinned"), "folder", <span className="text-ink">{shortPath(pinned, home)}</span>)
              : t("bot.workingFolderPinnedHome")}
          </div>
        )}
        {bot.rememberedProjectCwd && bot.rememberedProjectCwd !== liveCwd && (
          <div className="mt-1 break-words text-[12px] leading-relaxed text-ink-secondary">
            {phraseWithNode(
              liveCwd ? t("bot.rememberedFolderNextTask") : t("bot.rememberedFolderNextTaskHome"),
              "folder",
              <span className="text-ink">{shortPath(bot.rememberedProjectCwd, home)}</span>,
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// the map loads with the Memory tab, so app start and the chat never pay for it
const MemoryMap = lazyView(() => import("./MemoryMap").then((m) => ({ default: m.MemoryMap })));
// a wide window fetches it with Bot details, so its map paints with the tab instead of after a suspend
let loadedMap: typeof import("./MemoryMap").MemoryMap | null = null;
const MEMORY_READ_MS = 10_000;

/** MEMORY.md + memory/ topic files, surfaced so the user can read and fix
 * what the bot believes. Fetched on expand, not on mount: settings opens for
 * every bot and most visits never look at memory — and an expand also
 * re-reads, so notes the bot wrote mid-session show up on the next open. */
function MemoryCard({ bot, active, warm }: { bot: Bot; active: boolean; warm: boolean }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const { run, undo } = useMemoryClean(bot.id, bot.messages, active);
  const target = active ? state.settingsMemoryTarget : null;
  const autoNotes = memoryNotesEnabled(state.config, bot);
  const [botId] = useState(bot.id);
  const [loading, setLoading] = useState(true);
  const [mapReady, setMapReady] = useState(Boolean(loadedMap));
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // a draft is newer than any read, so it waits for the read that opens it
  const [last] = useState(() => (memoryDraft(bot.id) === null ? lastMemory(bot.id) : null));
  // the last read paints at once; edits still wait for the fresh read, which replaces it
  const blank = loading && !last;
  const [text, setText] = useState(last?.text ?? "");
  const [truncated, setTruncated] = useState(last?.truncated ?? false);
  const [topics, setTopics] = useState<MemoryTopic[]>(last?.topics ?? []);
  const [status, setStatus] = useState<MemorySaveStatus>("idle");
  const [conflict, setConflict] = useState<MemoryLatest | null>(null);
  const savedFade = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  // a conflict needs its buttons, so it opens the file and leaves it open
  const expanded = open || conflict !== null;
  // undefined until the map is laid out
  const [wide, setWide] = useState<boolean>();
  // where the file opens is settled when it opens, so typing never jumps between the map and the fold
  const [inMap, setInMap] = useState(false);
  const [editing, setEditing] = useState(false);
  // so is the empty layout, or the first key typed into an empty file mounts the map over the editor
  const [editEmpty, setEditEmpty] = useState(false);
  const openFile = (next: boolean) => {
    if (next && !expanded) setInMap(wide === true);
    setOpen(next);
  };
  useEffect(() => {
    if (!expanded) setEditing(false);
  }, [expanded]);
  useEffect(() => {
    if (conflict) { openFile(true); setEditing(true); }
  }, [conflict]);
  // the map stays up through the pass away, so the page only folds once it is out of sight
  const up = active || warm;
  useEffect(() => {
    if (!up && !conflict) setOpen(false);
  }, [up]);
  // a collapse unmounts the editor without a blur
  useEffect(() => {
    if (active) return () => void flushMemory(botId);
  }, [active]);
  const [toFile, setToFile] = useState(0);
  const focusFile = useRef(false);
  const startEdit = (next: boolean) => {
    focusFile.current = next;
    if (next) setEditEmpty(empty);
    setEditing(next);
  };
  const editFile = (next: boolean) => {
    openFile(next);
    // the file can open while memory loads, but an edit typed then would save over it
    if (next && !loading) startEdit(true);
    if (next && !wide) setToFile((count) => count + 1);
  };
  // waits for the fold: until it has grown the page may be too short to bring the file up
  useEffect(() => {
    if (!toFile) return;
    const opened = setTimeout(() => fileRow.current?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "instant" : "smooth" }), MOTION_MODERATE_MS);
    return () => clearTimeout(opened);
  }, [toFile]);
  const fileRow = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const inFold = expanded && (!inMap || !wide);
  useEffect(() => {
    if (editing && focusFile.current) card.current?.querySelector("textarea")?.focus({ preventScroll: true });
    focusFile.current = false;
  }, [editing]);
  const MapView = loadedMap ?? MemoryMap;
  const empty = !blank && !loadFailed && !text.trim() && topics.length === 0 && !currentTask(bot) && !botAsks(bot).length;

  const read = (signal?: AbortSignal): Promise<MemoryLatest & { truncated: boolean; topics: MemoryTopic[] }> =>
    api(`/api/bots/${botId}/memory`, signal && { signal }).then((result) => {
      // a body cut off by the timeout, or a proxy's page, parses as {}
      if (typeof result?.text !== "string" || !Array.isArray(result.topics)) throw new Error("no memory in the reply");
      return result;
    });
  const landed = useRef(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    const asked = askMemory(botId);
    const first = saveField(() => landed.current, false);
    try {
      // a phone's map waits on this read, and a socket that died while the phone slept never answers
      const result = await read(AbortSignal.timeout(MEMORY_READ_MS));
      // a refresh that landed first is as new, and an edit may have saved since
      first.settle(() => {
        rememberMemory(botId, result);
        setTruncated(result.truncated);
        setTopics(result.topics);
        const draft = openMemory(botId, result, asked);
        setText(draft?.text ?? result.text);
        setLoadFailed(false);
        landed.current = true;
        if (draft?.conflict) setConflict(result);
        else if (draft) setStatus("saving");
      });
    } catch {
      if (!landed.current) setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    return watchMemoryChange(botId, () => { void refresh(); });
  }, [active, botId]);
  useEffect(() => {
    if (!active || loading || !target) return;
    if ("line" in target.target && memoryTargetLine(text, target.target.line, bot.messages)) return;
    if ("cleanup" in target.target && run) return;
    fileRow.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0, behavior: "instant" });
  }, [active, loading, target?.nonce, text, run]);

  const tidyRows = bot.messages.filter((message) => message.tool?.tidy).map((message) => `${message.id}:${message.tool!.tidy!.undoneAt ?? ""}`).join("|");
  useEffect(() => { if (active) void refresh(); }, [active, tidyRows]);

  // start from the newest memory, so a conflict means a real simultaneous edit
  const refresh = async () => {
    if (memoryDraft(botId) !== null) return;
    const reading = saveField(() => memorySaves(botId));
    const asked = askMemory(botId);
    const result = await read().catch(() => null);
    // a save that started after this read went out is newer than it, and so is a later read that landed first
    if (!result || memoryDraft(botId) !== null || memoryOvertaken(botId, asked)) return;
    reading.settle(() => {
      openMemory(botId, result, asked);
      rememberMemory(botId, result);
      landed.current = true;
      setText(result.text);
      setLoading(false);
      setLoadFailed(false);
      setTruncated(result.truncated);
      setTopics(result.topics);
    });
  };

  const undoLesson = (line: string) => {
    setError(null);
    void once(`undo ${botId} ${line}`, () => api(`/api/bots/${botId}/memory/lesson/undo`, { method: "POST", body: JSON.stringify({ line }) }).then(() => refresh()))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  };

  const edit = (next: string) => {
    setText(next);
    trackFeatureOnce("memory.edit");
    editMemory(botId, next);
    if (conflict) return;
    setStatus("saving");
    if (savedFade.current !== null) clearTimeout(savedFade.current);
  };

  const keepMine = (latest: MemoryLatest) => {
    setConflict(null);
    setStatus("saving");
    keepMemory(botId, latest);
  };

  const loadLatest = async () => {
    const edits = memoryEdits(botId);
    setError(null);
    let latest: MemoryLatest & { truncated: boolean; topics: MemoryTopic[] };
    try {
      latest = await read();
    } catch (e) {
      if (memoryEdits(botId) === edits) setError(e instanceof Error ? e.message : String(e));
      return;
    }
    rememberMemory(botId, latest);
    setTruncated(latest.truncated);
    setTopics(latest.topics);
    const current = saveField(() => memoryEdits(botId), edits);
    if (!current.settle(() => {
      dropMemory(botId, latest, edits);
      setConflict(null);
      setText(latest.text);
    })) setConflict((conflict) => (conflict ? latest : null));
  };

  useEffect(() => {
    void load();
    // a phone keeps the lazy render, so its first tab frame stays light, but never waits on the network
    void import("./MemoryMap").then((m) => {
      if (window.innerWidth >= STACK_BELOW) { loadedMap = m.MemoryMap; setMapReady(true); }
      if (window.requestIdleCallback) window.requestIdleCallback(m.warmGlow, { timeout: 2000 });
      else m.warmGlow();
    }).catch(() => {});
  }, []);

  useEffect(() => {
    watchMemory(botId, {
      saved: (nextTruncated, pending) => {
        setTruncated(nextTruncated);
        setError(null);
        if (pending) return;
        setStatus("saved");
        savedFade.current = setTimeout(() => setStatus("idle"), 2000);
      },
      failed: (message, pending) => {
        setError(message);
        if (!pending) setStatus("failed");
      },
      conflict: (latest) => {
        setConflict(latest);
        setStatus("idle");
      },
    });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") void flushMemory(botId);
      else void refresh();
    };
    const onPageHide = () => void flushMemory(botId);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      if (savedFade.current !== null) clearTimeout(savedFade.current);
      // the panel is gone, so the red line under the editor is too
      const toast = (message: string) => dispatch({ type: "error", message });
      watchMemory(botId, {
        saved: () => undefined,
        failed: toast,
        conflict: () => toast(t("bot.memoryConflict")),
      });
      void flushMemory(botId);
    };
  }, []);

  const editor = (
    <>
      {conflict && (
        <div role="alert" className="mb-3 rounded-lg border border-hairline/60 bg-inset px-3 py-2.5 text-[12px] leading-relaxed text-ink">
          <div>{t("bot.memoryConflict")}</div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button onClick={() => void loadLatest()} className={cn(ROW_BUTTON, "text-ink")}>
              {t("bot.memoryLoadLatest")}
            </button>
            <button onClick={() => keepMine(conflict)} className={cn(ROW_BUTTON, "text-ink")}>
              {t("bot.memoryKeepMine")}
            </button>
          </div>
        </div>
      )}
      <FitTextarea
        watchMetrics
        className={cn(DETAILS_INPUT, "min-h-[160px]")}
        value={text}
        placeholder={t("bot.memoryPlaceholder")}
        aria-label={t("bot.memory")}
        readOnly={loading || loadFailed}
        onChange={(e) => edit(e.target.value)}
        onFocus={() => void refresh()}
        onBlur={() => void flushMemory(botId)}
      />
      {truncated && <div className="mt-2 text-[12px] text-ink-secondary">{t("bot.memoryTruncated")}</div>}
    </>
  );
  const file = editing || loadFailed ? editor : (
    <>
      {/* the same box metrics as the editor, so Edit doesn't move the text */}
      <div className={cn("whitespace-pre-wrap break-words border border-transparent px-3 py-2 text-[13px] leading-relaxed", text ? "text-ink" : "text-ink-secondary")}>{text || t("bot.memoryPlaceholder")}</div>
      {truncated && <div className="mt-2 text-[12px] text-ink-secondary">{t("bot.memoryTruncated")}</div>}
    </>
  );
  const done = editing && !loading && !loadFailed && !conflict ? () => startEdit(false) : undefined;
  // the empty layout drops the map, and with it Long-Term Memory's Edit
  const startFile = empty && !loading && !editing ? () => editFile(true) : undefined;

  return (
    <div ref={card} className="mm-wrap relative flex flex-col gap-3">
      {/* a phone's lazy map would suspend after its rows had shown, so there it still waits for the read */}
      {(editing ? editEmpty : empty) && !(expanded && inMap) ? <MemoryEmpty /> : up && (mapReady || !loading || loadFailed) && (
        <LazyView>
          <MapView bot={bot} text={text} topics={topics} target={target} active={up} loading={blank} failed={loadFailed} onRetry={() => void load()} editor={file} saveState={<SaveState status={status} />} fileAction={done && <MemoryDoneButton onDone={done} />} editing={expanded && inMap} onEditing={editFile} onStack={(stacked) => setWide(!stacked)} onUndoLesson={undoLesson} sleep={run?.rest && { sleptAt: run.at, rest: run.rest, resting: run.resting ?? [], movedOut: run.movedOut ?? [], undone: run.undoneAt !== null, onUndo: run.undoable ? undo : undefined, onUndoNight: undo }} />
        </LazyView>
      )}
      <MemoryGroup>
        <SwitchRow
          label={t("settings.memoryNotes.toggle")}
          hint={t("settings.memoryNotes.help")}
          on={autoNotes}
          onToggle={() => dispatch({ type: "updateBot", botId: bot.id, patch: { memoryNotes: !autoNotes } })}
        />
      </MemoryGroup>
      <MemoryFile ref={fileRow} text={text} loading={blank} save={inFold ? status : undefined} open={expanded} onEdit={startFile} onDone={inFold ? done : undefined} onToggle={() => openFile(!expanded)}>
        {run && !run.rest && <MemoryCleanRow run={run} onUndo={undo} nonce={target && "cleanup" in target.target && !loading && (empty || wide !== undefined) ? target.nonce : undefined} className={expanded ? "mb-0 border-t-0" : undefined} />}
        <Fold open={inFold}>
          <div className="px-4 pb-4 pt-3">
            {loading && <div className="text-[13px] text-ink-secondary">{t("bot.memoryLoading")}</div>}
            {!loading && file}
          </div>
        </Fold>
        {error && <div className="px-4 pb-4 pt-2 text-[12px] text-danger">{error}</div>}
      </MemoryFile>
    </div>
  );
}

export function SettingsPanel({
  bot,
  closing = false,
  inPane = false,
  active = true,
}: {
  bot: Bot;
  closing?: boolean;
  inPane?: boolean;
  active?: boolean;
}) {
  const { state, dispatch } = useStore();
  const { t } = useI18n();
  const panelRef = useRef<HTMLElement>(null);
  const phone = useIsPhone();
  const [slideIn] = useState(() => panelsUp === 0);
  // the shell answers the click; the rows come one commit later
  const rows = useStage(1, !slideIn);
  useEffect(() => {
    panelsUp += 1;
    return () => {
      panelsUp -= 1;
    };
  }, []);
  const restoreFocusOnClose = useRef(false);
  const avatarRequest = state.settingsAvatarRequest ?? 0;
  const [avatarOpen, setAvatarOpen] = useState(avatarRequest > 0);
  const seenAvatarRequest = useRef(0);
  const avatarSectionRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const keepGoingRequest = state.settingsKeepGoingRequest ?? 0;
  // a new Agentic Mode request (the chat header mark) lands on its row in Settings
  const [memoryAt, setMemoryAt] = useState<number | null>(null);
  const memoryRequest = state.settingsMemoryTarget?.nonce ?? 0;
  const [seenMemoryRequest, setSeenMemoryRequest] = useState(memoryRequest);
  const memoryTab = memoryAt === keepGoingRequest || memoryRequest !== seenMemoryRequest;
  useEffect(() => {
    if (!memoryRequest) return;
    setMemoryAt(keepGoingRequest);
    setSeenMemoryRequest(memoryRequest);
  }, [memoryRequest, keepGoingRequest]);
  const cover = useCoverChat(panelRef, memoryTab, closing);
  const showTab = (memory: boolean) => {
    if (memory === memoryTab) return;
    setMemoryAt(memory ? keepGoingRequest : null);
  };
  const paging = useDetailsTabs(panelRef, pagesRef, phone, closing || !active, memoryTab, showTab);
  const [localAutoWarning, setLocalAutoWarning] = useState<"auto" | null>(null);
  const [nameBefore, setNameBefore] = useState<{ id: string; name: string; typed?: string } | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const name = useSavedField(`bot:${bot.id}:name`);
  const shownName = name.draft ?? bot.name;
  const title = useSavedField(`bot:${bot.id}:title`);
  const instructions = useSavedField(`bot:${bot.id}:description`);
  const description = instructions.draft ?? bot.description ?? "";
  const descriptionTooLong = description.length > BOT_PROFILE_LIMITS.description;
  const patch = (
    p: Partial<
      Pick<
        Bot,
        | "name"
        | "title"
        | "description"
        | "notifications"
        | "color"
        | "mascotExpression"
        | "mascotStyle"
        | "avatarUrl"
        | "avatarCrop"
        | "autoApprove"
        | "speakReplies"
        | "voice"
        | "composio"
        | "shareTerminalWithChat"
        | "leanStartup"
        | "projectNotes"
        | "modelSelection"
      >
    > & { acknowledgeLocalAuto?: boolean },
  ) => dispatch({ type: "updateBot", botId: bot.id, patch: p });
  const rename = (typed: string) => {
    if (nameBefore?.id === bot.id) setNameBefore({ id: bot.id, name: nameBefore.typed === shownName ? nameBefore.name : shownName, typed });
    name.change(typed);
    patch({ name: typed });
  };
  const restoreName = () => {
    if (nameBefore?.id === bot.id && nameBefore.typed === shownName && nameBefore.name !== shownName) {
      name.change(nameBefore.name);
      patch({ name: nameBefore.name });
    }
    nameInput.current?.blur();
  };
  const activeState = stateForBot(bot);
  const mascotMotion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const desktopTerminal = Boolean(window.ogb?.terminal);
  const serverHasTerminal = state.config?.features?.terminalHost === true;
  const terminalShared =
    bot.shareTerminalWithChat === true || (bot.shareTerminalWithChat !== false && (desktopTerminal || serverHasTerminal));
  const shareTerminalDisabled = !terminalShared && !desktopTerminal && !serverHasTerminal;
  useEffect(() => {
    if (!rows || avatarRequest === 0 || avatarRequest === seenAvatarRequest.current) return;
    seenAvatarRequest.current = avatarRequest;
    setAvatarOpen(true);
    avatarSectionRef.current?.scrollIntoView({ block: "nearest" });
  }, [avatarRequest, rows]);

  const closeSettings = () => {
    restoreFocusOnClose.current = true;
    dispatch({ type: "toggleSettings", open: false });
  };
  const sheetRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    sheetRef.current = panelRef.current?.closest<HTMLElement>("[data-side-panel]") ?? null;
  }, [inPane]);
  useSettingsSwipe(sheetRef, phone && active && !closing && !memoryTab, false, () => {
    hapticTick();
    // The swipe already settled offscreen; do not replay the panel exit.
    if (sheetRef.current) sheetRef.current.style.animation = "none";
    closeSettings();
  });

  useEffect(() => {
    if (closing || inPane) return;
    for (const key of ["animation", "transform", "opacity", "transition", "will-change"]) {
      panelRef.current?.style.removeProperty(key);
    }
    restoreFocusOnClose.current = false;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"][aria-modal="true"]')) return;
      if (panelRef.current?.querySelector("[data-model-picker-content]")) return;
      event.preventDefault();
      restoreFocusOnClose.current = true;
      dispatch({ type: "toggleSettings", open: false });
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      if (!restoreFocusOnClose.current) return;
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active !== document.body && !panelRef.current?.contains(active)) return;
        const target = previousFocus && previousFocus !== document.body && previousFocus.isConnected
          ? previousFocus
          : document.querySelector<HTMLElement>("[data-orbit-composer]:not(:disabled)") ??
            document.querySelector<HTMLElement>("[data-orbit-chat-focus-fallback]");
        target?.focus();
      });
    };
  }, [closing, dispatch, inPane]);

  return (
    <>
    {/* Below md the sidebar is already a drawer, so docking here would leave a
        ~200px chat column at the window floor. Take the content area instead,
        z-30 to cover the drawer button, still under the drawer itself at z-40. */}
    <aside ref={panelRef} data-settings-panel="" data-side-panel={inPane ? undefined : ""} data-closing={closing || undefined} inert={closing} style={cover} className={inPane ? "flex min-h-0 flex-1 flex-col pt-4" : cn(slideIn && "max-md:animate-panel-in md:animate-panel-slide md:*:animate-fade-in", "relative z-20 flex h-full w-[400px] shrink-0 flex-col border-l border-hairline/40 bg-panel [&_:is(button:not(:disabled),summary)]:cursor-pointer md:data-closing:-ml-[400px] max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-full")}>
      {/* Header */}
      {!inPane && <div className={cn("flex h-16 items-center justify-between pl-4 pr-1.5 max-md:pr-0", DRAWER_PANEL_HEADER)}>
        <span className="text-[15px] font-semibold text-ink">{t("bot.details")}</span>
        <button
          onClick={closeSettings}
          aria-label={t("bot.closeDetails")}
          title={t("bot.closeDetails")}
          className="flex size-7 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink max-md:size-11"
        >
          <X size={15} />
        </button>
      </div>}

      <div role="tablist" data-no-swipe aria-label={t("bot.details")} className={cn("mx-5 flex gap-1 rounded-xl bg-inset p-1", cover && "md:w-[360px] md:self-center")}>
        {([false, true] as const).map((memory) => (
          <button
            key={String(memory)}
            type="button"
            role="tab"
            aria-selected={memoryTab === memory}
            onClick={() => showTab(memory)}
            className={cn(
              "flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13.5px] transition-colors",
              memoryTab === memory ? "bg-control text-ink" : "text-ink-secondary hover:text-ink",
            )}
          >
            {memory ? <MemoryCleanIcon botId={bot.id} active={memoryTab} /> : <Settings size={15} aria-hidden="true" />}
            {memory ? t("bot.memory") : t("bot.settingsTab")}
          </button>
        ))}
      </div>

      <div ref={pagesRef} className={cn("relative min-h-0 flex-1 overflow-hidden", paging && "pointer-events-none")}>
        <div hidden={memoryTab && !paging} inert={memoryTab} className="absolute inset-0 space-y-3 overflow-y-auto px-5 pb-5 [&>:first-child]:mt-4">
          {rows > 0 && (
            <>
              <KeepGoingCard bot={bot} />
              <div className={DETAILS_BOX}>
                <div ref={avatarSectionRef} className={DETAILS_ROW}>
                  <div className="flex items-center gap-3">
                    <BotAvatar
                      bot={bot}
                      state={activeState}
                      size={48}
                      motion={mascotMotion?.kind ?? "none"}
                      motionKey={mascotMotion?.nonce ?? 0}
                    />
                    <div className="min-w-0 flex-1 text-[14px] font-medium text-ink">{t("bot.avatar")}</div>
                    <button
                      type="button"
                      aria-expanded={avatarOpen}
                      onClick={() => setAvatarOpen((open) => !open)}
                      className={cn(ROW_BUTTON, "text-ink")}
                    >
                      {avatarOpen ? t("bot.avatarDone") : t("bot.avatarCustomize")}
                    </button>
                  </div>
                  <Fold open={avatarOpen}>
                    <div className="mt-3">
                      <BotProfileAvatarCard
                        bot={bot}
                        activeState={activeState}
                        mascotMotion={mascotMotion}
                        onPatch={patch}
                      />
                    </div>
                  </Fold>
                </div>
                <Field label={t("bot.name")}>
                  <div className="flex items-center gap-2">
                    <input
                      ref={nameInput}
                      aria-label={t("bot.name")}
                      className={DETAILS_INPUT}
                      maxLength={BOT_PROFILE_LIMITS.name}
                      value={shownName}
                      onChange={(e) => rename(e.target.value)}
                      onFocus={() => setNameBefore({ id: bot.id, name: shownName })}
                      onBlur={() => setNameBefore(null)}
                      onKeyDown={(event) => {
                        if (isImeKey(event.nativeEvent)) return;
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") {
                          event.preventDefault();
                          restoreName();
                        }
                      }}
                    />
                    {nameBefore?.id === bot.id && <RenameActions onSave={() => nameInput.current?.blur()} onCancel={restoreName} />}
                  </div>
                </Field>
                <Field label={t("bot.title")}>
                  <input
                    className={DETAILS_INPUT}
                    maxLength={BOT_PROFILE_LIMITS.title}
                    placeholder={t("bot.titlePlaceholder")}
                    value={title.draft ?? bot.title}
                    onChange={(e) => { title.change(e.target.value); patch({ title: e.target.value }); }}
                  />
                </Field>
                <Field label={t("bot.description")} hint={t("bot.descriptionHelp")} status={descriptionTooLong ? <span className="absolute right-0 top-0.5 text-[12px] font-normal leading-4 text-danger">{t("bot.descriptionTooLong")}</span> : <SaveStatus id={bot.id} />}>
                  <FitTextarea
                    watchMetrics
                    aria-label={t("bot.description")}
                    aria-invalid={descriptionTooLong || undefined}
                    className={cn(DETAILS_INPUT, "min-h-[96px]")}
                    placeholder={t("bot.descriptionPlaceholder")}
                    value={description}
                    onChange={(e) => {
                      const text = e.target.value;
                      instructions.change(text);
                      if (text.length <= BOT_PROFILE_LIMITS.description) patch({ description: text });
                    }}
                  />
                </Field>
              </div>

              <WorkingFolder bot={bot} />

              <div className={DETAILS_BOX}>
                <div className={DETAILS_ROW}>
                  <SegmentedRow<"auto" | "ask">
                    label={t("bot.approval")}
                    value={bot.autoApprove ? "auto" : "ask"}
                    options={[
                      { id: "auto", label: t("bot.approvalAuto") },
                      { id: "ask", label: t("bot.approvalAsk") },
                    ]}
                    onChange={(id) => {
                      const auto = id === "auto";
                      if (Boolean(bot.autoApprove) === auto) return;
                      if (auto && bot.computer === "local") setLocalAutoWarning("auto");
                      else patch({ autoApprove: auto });
                    }}
                  />
                </div>
                <SwitchRow
                  label={t("bot.notifications")}
                  aria={t("bot.notificationsAria")}
                  on={bot.notifications}
                  onToggle={() => {
                    const enabled = !bot.notifications;
                    if (enabled && !window.ogb?.showNotification) void requestNotificationPermission();
                    patch({ notifications: enabled });
                  }}
                />
                {(!shareTerminalDisabled || showDisabledShareTerminal()) && (
                  <SwitchRow
                    label={t("bot.shareTerminal")}
                    hint={t("bot.shareTerminalHelp")}
                    on={terminalShared}
                    disabled={shareTerminalDisabled}
                    className="disabled:cursor-not-allowed disabled:opacity-40"
                    onToggle={() => patch({ shareTerminalWithChat: !terminalShared })}
                  />
                )}
                {engine?.driverKind === "claudeAgent" && (
                  <SwitchRow
                    label={t("bot.leanStartup")}
                    on={bot.leanStartup !== true}
                    onToggle={() => patch({ leanStartup: !(bot.leanStartup === true) })}
                  />
                )}
              </div>

              <BotAlarms
                key={bot.id}
                botId={bot.id}
                routines={state.routines.filter((each) => each.botId === bot.id)}
                onCreate={async (input) => {
                  const { routine } = await api("/api/routines", { method: "POST", body: JSON.stringify({ ...input, botId: bot.id }) });
                  dispatch({ type: "routinePatched", routine });
                }}
                onDelete={(routineId) =>
                  api(`/api/routines/${routineId}`, { method: "DELETE" })
                    .then(() => dispatch({ type: "routineDeleted", routineId }))
                    .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }))
                }
              />

              {showBotVoiceAndStartupSettings() && <VoiceSettings bot={bot} onPatch={patch} />}
            </>
          )}
        </div>
        <div hidden={!memoryTab && !paging} inert={!memoryTab} className="absolute inset-0 overflow-y-auto px-5 pb-5 [&>:first-child]:mt-4">
          {rows > 0 && <MemoryCard key={bot.id} bot={bot} active={active && memoryTab} warm={paging} />}
        </div>
      </div>
    </aside>
    <LocalComputerAutoWarning
      open={localAutoWarning !== null}
      onCancel={() => setLocalAutoWarning(null)}
      onConfirm={() => {
        if (localAutoWarning === "auto") patch({ autoApprove: true, acknowledgeLocalAuto: true });
        setLocalAutoWarning(null);
      }}
    />
    </>
  );
}
