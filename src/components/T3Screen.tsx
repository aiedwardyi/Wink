import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { usageAccount } from "@/lib/accounts";
import { request } from "@/lib/api-request";
import { BOTTOM_FOLLOW_THRESHOLD } from "@/lib/bottom-follow";
import { syncChatLanguage } from "@/lib/chat-language";
import { useChatResult } from "@/lib/chat-result";
import { useI18n } from "@/lib/i18n";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { useChatPages } from "@/lib/chat-pages";
import { shareChatStream } from "@/lib/chat-stream";
import { chatTyping } from "@/lib/chat-typing";
import { useReplyStyle } from "@/lib/reply-style";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import { transcriptCard } from "../../shared/chat-cards";
import { needsPaidPlan } from "../../shared/model-selection";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { isArcadeSkin, isTerminalSkin, isTerminalToolSkin, useSkin } from "@/lib/skins";
import { helperLinks } from "@/lib/helper-links";
import type { PreviewImage } from "@/lib/media-viewer";
import { chatScreen, collectDrafts, mountScreen, setWorkSteps, stayInThread, themeScreen, useChatMediaBack } from "@/lib/t3-screen";
import { useDevicePixelRatio } from "@/lib/use-device-pixel-ratio";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useStore, visibleMessages } from "@/state/store";
import { useChatPreview } from "@/lib/chat-preview";
import { CallWidgetSlot } from "./CallSlots";
import { ChatCards } from "./ChatCards";
import { ChatFrameCards } from "./ChatFrameCards";
import { ChatFrameCalls } from "./ChatFrameCalls";
import { ChatFrameMenu, ChatFramePin } from "./ChatFrameMenu";
import { preparePeers } from "./ChatFramePeers";
import { ChatFrameRing } from "./ChatFrameRing";
import { ChatScene, sceneOf } from "./ChatScene";
import { ChatAgenticMode, ChatUsage, ChatView } from "./ChatView";
import { reconnecting } from "@/state/waiting-sends";
import { forgetPictures } from "@/lib/waiting-pictures";
import { useReconnectGrace } from "./ReconnectingCue";
import { adoptDrafts, botDraftId, draftRevision, getDraftAttachments, linkPageDraft, movePageDraft, onDraftAttachments, onDraftCleared, ownDraft, subscribeToDraftRestores, useFailedComposerSends } from "@/lib/drafts";
import { onUploadJobs } from "@/lib/big-upload";
import { ChatUnavailable } from "./HelperChat";
import { T3StartScreen } from "./T3StartScreen";
import { hasRichDraft, ScreenComposer, takeTypedLine, type Editor } from "./ScreenComposer";
import { MediaViewer } from "./MediaViewer";
import { ModelPicker } from "./ModelPicker";
import { PromptBanner } from "./PromptBanner";
import { ProviderBrandMark } from "./ProviderIcons";
import { ScreenTurnRail } from "./ScreenTurnRail";
import { ScreenUsage } from "./ScreenUsage";
import { T3ChatHeader, useChatWorkers } from "./T3ChatHeader";
import { T3Call } from "./T3Call";
import { TermStatusLine } from "./TermStatusLine";

type Props = ComponentProps<typeof ChatView>;

export default function T3Screen(props: Props) {
  const { bot } = props;
  const { locale } = useI18n();
  useLayoutEffect(() => syncChatLanguage(locale), [locale]);
  const { state } = useStore();
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<((at?: Element) => void) | null>(null);
  const arcade = isArcadeSkin(skin);
  const silk = skin === "astra" || skin === "astra-dark";
  const phone = useIsPhone();
  const { pages, loaded } = useChatPages(bot, state.bots, phone, !!props.hidden);

  return <main data-scene={scene} className="relative isolate grid min-w-0 flex-1 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)_auto] bg-app text-ink">
    {/* The theme's still is ready before the page has a timeline or the scene has a canvas. */}
    {(silk || scene === "glass-waves" || scene === "night-rain") &&
      <div aria-hidden data-skin={skin} className={`pointer-events-none absolute inset-0 -z-10 ${silk ? "col-start-1 row-start-3" : ""}`}>
        <div data-mini-thread="" className={`relative isolate h-full ${skin === "astra-dark" ? "bg-app before:opacity-[.68]" : ""}`} />
      </div>}
    {scene && <ChatScene scene={scene} skin={skin} working={!!bot.busy} threadId={bot.threadId} hidden={!!props.hidden} sendRef={sceneSend} />}
    {/* Scenes measure this area to dim the art behind messages. The rows themselves live inside the frame. */}
    {scene && <div aria-hidden data-scene-column className={`pointer-events-none absolute inset-0 ${CHAT_COLUMN_CLASS}`} />}
    {arcade && <div data-arcade-backdrop className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      <PromptBanner key={bot.threadId} transcriptKey={`chat:${bot.threadId}`} cell={phone ? 12 : 14} backdrop intro={null} />
    </div>}
    {pages.map(threadId => {
      const active = threadId === bot.threadId;
      const current = active ? bot : state.bots.find(item => item.threadId === threadId);
      return current && <Thread key={threadId} {...props} bot={current} active={active} phone={phone} backdrop={!!scene || arcade || silk} loaded={loaded} sceneSend={sceneSend} />;
    })}
  </main>;
}

function watchFiles(notify: () => void) {
  const stopJobs = onUploadJobs(notify);
  const stopDrafts = onDraftAttachments(notify);
  return () => { stopJobs(); stopDrafts(); };
}

function Thread({ bot, active, phone, backdrop, loaded, sceneSend, ...props }: Props & {
  active: boolean; phone: boolean; backdrop: boolean; loaded: (id: string) => void; sceneSend: ComponentProps<typeof ChatScene>["sendRef"];
}) {
  const [screen, setScreen] = useState<Awaited<ReturnType<typeof chatScreen>>>();
  const preview = useChatPreview();
  const [doc, setDoc] = useState<Document>();
  const [video, setVideo] = useState<PreviewImage>();
  if (!active && video) setVideo(undefined);
  const [ready, setReady] = useState(false);
  const saved = useRef<HTMLDivElement>(null);
  const draftId = botDraftId(bot.id, bot.threadId);
  const openingRevision = useRef(draftRevision(draftId));
  const resumeTyping = useRef<{ from: number; to: number } | null>(null);
  const [composing, setComposing] = useState(false);
  const pageSlot = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useLayoutEffect(() => {
    if (!doc || !screen) return;
    ownDraft(draftId, bot.threadId);
    return linkPageDraft(draftId, doc, screen.threadId);
  }, [draftId, doc, screen, bot.threadId]);
  useEffect(() => {
    if (active) return adoptDrafts(draftId, bot.threadId);
  }, [active, draftId, bot.threadId]);
  useLayoutEffect(() => {
    if (!doc) return;
    const reload = () => setRetry(n => n + 1);
    doc.addEventListener("wink:rewind", reload);
    return () => doc.removeEventListener("wink:rewind", reload);
  }, [doc]);
  const skin = useSkin();
  const { state, dispatch } = useStore();
  // The page can lose its own connection while the rest of the window is online.
  useLayoutEffect(() => {
    if (!doc) return;
    const report = (value: boolean) => dispatch({ type: "chatConnected", threadId: bot.threadId, value });
    const sync = () => report(!doc.documentElement.dataset.winkDisconnected);
    doc.addEventListener("wink:connection", sync);
    sync();
    return () => {
      doc.removeEventListener("wink:connection", sync);
      report(true);
    };
  }, [doc, bot.threadId, dispatch]);
  const steps = showToolCallsEnabled(state.config) || isTerminalToolSkin(skin);
  useLayoutEffect(() => {
    if (doc) return setWorkSteps(doc, steps);
  }, [doc, steps]);

  const selection = bot.pendingModelSelection ?? bot.modelSelection;
  const engine = selection.instanceId === "claudeAgent" ? "claude" : selection.instanceId;
  const accounts = state.instances.filter(instance => instance.instanceId === engine || instance.accountOf === engine);
  // Codex answers only from Main. Claude can use another account.
  const usable = engine === "codex" ? accounts.filter(row => row === usageAccount(state.instances, engine)) : accounts;
  // The screen can open before the first account check rules out a free plan.
  const connection = usable.some(row => row.snapshot.authenticated && !needsPaidPlan(row.snapshot)) ? "connected"
    : usable.some(row => needsPaidPlan(row.snapshot)) ? "inactive_subscription" : "unknown";
  // Nothing is known about a program that gave no answer yet, so the server checks it again before it sends.
  const needsSignIn = connection !== "connected" &&
    !usable.some(row => row.snapshot.state === "unavailable" && row.snapshot.cliMissing === false);
  // A busy bot can refuse the first request even after the window has heard that work ended.
  const wasBusy = useRef(bot.busy);
  const refused = useRef(false);
  const refreshing = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !bot.busy && (!screen || failed || refused.current || refreshing.current)) setRetry(n => n + 1);
    wasBusy.current = bot.busy;
  }, [bot.busy, failed, screen]);

  const showPage = useEffectEvent((value: typeof screen) => {
    // A refresh can fail while the current page is still usable.
    refreshing.current = false;
    refused.current = value === undefined;
    if (refused.current && screen) return;
    setFailed(value === undefined);
    if (!failed && value && value.url === screen?.url) return;
    // A rewind replaces the frame within this same chat. Keep edits made while the new page was opening.
    if (doc && screen && value?.url !== screen.url) {
      takeTypedLine(doc, bot);
      // A page saves its box when it unloads, and is not told when its frame is removed.
      doc.defaultView?.dispatchEvent(new Event("beforeunload"));
    }
    if (value) movePageDraft(draftId, value.threadId);
    setDoc(undefined);
    setReady(false);
    setScreen(value);
  });
  const asking = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = asking.current = new AbortController();
    const { signal } = controller;
    refreshing.current = true;
    chatScreen(bot.id, bot.threadId, signal).then(
      value => { if (!signal.aborted) showPage(value); },
      () => { if (!signal.aborted) showPage(undefined); },
    );
    return () => controller.abort();
  }, [bot.id, bot.threadId, bot.cwd, selection.instanceId, selection.model, connection, retry]);
  // A program can start too slowly for the engine's first check, or sign in after it. The saved chat shows
  // while its engine is checked again, each time the chat is opened.
  const unopened = active && screen === null;
  useEffect(() => {
    if (!unopened) return;
    const controller = new AbortController();
    const { signal } = controller;
    chatScreen(bot.id, bot.threadId, signal, true).then(value => {
      if (!value || signal.aborted) return;
      // The older request can still say there is no page.
      asking.current?.abort();
      showPage(value);
    }, () => {});
    return () => controller.abort();
  }, [unopened, bot.id, bot.threadId, bot.cwd, selection.instanceId, selection.model, connection, retry]);

  useLayoutEffect(() => {
    if (doc && active) return helperLinks(doc, bot.threadId, bot.messages, bot.workerHistory);
  }, [doc, active, bot.threadId, bot.messages, bot.workerHistory]);

  useLayoutEffect(() => {
    if (doc?.defaultView) return stayInThread(doc, bot.threadId, bot.name, setVideo);
  }, [doc, bot.threadId, bot.name]);

  useLayoutEffect(() => {
    if (doc) themeScreen(doc, backdrop);
  }, [doc, skin, backdrop]);

  const messages = visibleMessages(bot);
  const last = messages.at(-1);
  const lastCard = last && transcriptCard(last) ? last.id : undefined;

  useLayoutEffect(() => {
    if (!doc || ready || composing) return;
    const current = saved.current;
    // Account for any banner between the shared header and the saved list
    // when measuring the last card.
    const slot = pageSlot.current;
    const list = current?.querySelector("[data-orbit-transcript]");
    if (lastCard && slot && current && list) {
      slot.style.marginTop = list.getBoundingClientRect().top - current.getBoundingClientRect().top + "px";
    }
    const observer = new MutationObserver(check);
    let layout = 0;
    let measured = false;
    let stopWaiting: (() => void) | undefined;
    // A valid shell can fire load even when the entry module failed. A hidden
    // window paints no rows, so the page gets its 30 seconds once it is shown.
    let timeout = 0;
    function giveTime() {
      window.clearTimeout(timeout);
      if (!document.hidden) timeout = window.setTimeout(() => {
        if (check()) return;
        setDoc(undefined);
        setFailed(true);
      }, 30_000);
    }
    function check() {
      // The editor can arrive before the last receipt. Let the page measure
      // the card at the end of the list before replacing the saved conversation.
      if (lastCard && doc && !doc.querySelector('[role="alert"], [data-slot="empty-title"]')) {
        const card = doc.querySelector<HTMLElement>(`[data-wink-card="saved-${CSS.escape(lastCard)}"] > *`);
        if (!card && (!doc.querySelector("[data-message-id]") || doc.winkRows?.has("saved-" + lastCard))) return false;
        if (card?.offsetHeight && !measured) {
          if (!layout) {
            let height = 0;
            const measure = () => {
              const timeline = doc?.querySelector(".messages-timeline-scroll");
              // The list replaces its height estimates and can restore its
              // old scroll offset in a separate layout.
              if (timeline?.clientHeight && (height !== timeline.scrollHeight ||
                  timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop > 1)) {
                height = timeline.scrollHeight;
                timeline.scrollTop = height;
                layout = requestAnimationFrame(measure);
                return;
              }
              measured = true;
              check();
            };
            layout = requestAnimationFrame(measure);
          }
          return true;
        }
      }
      // A message can paint before the editor. Keep the focused box until its replacement exists.
      const input = current?.querySelector<HTMLTextAreaElement>("[data-orbit-composer]");
      const typing = input?.matches(":focus") ?? false;
      const editing = typing || draftRevision(draftId) !== openingRevision.current;
      const box = doc?.querySelector<Editor>('[data-testid="composer-editor"]');
      const row = doc?.querySelector<HTMLElement>('[data-message-role], [data-timeline-row-kind="sent-message"]');
      const alert = doc?.querySelector('[role="alert"]');
      // The editor can mount while the transcript is still loading.
      if (!row && !alert && current?.querySelector("[data-saved-chat] [data-orbit-message-content]") &&
          doc?.querySelector('[data-workspace-area="conversation"], .messages-timeline-scroll') &&
          !doc.querySelector('[data-slot="empty"]')) return false;
      if (doc && row && !alert) {
        // The page reserves space with an invisible code block or a picture
        // status until its renderer replaces it. Keep the actual content visible.
        if (current && doc.defaultView) {
          for (const pending of doc.querySelectorAll('.chat-markdown-codeblock pre[aria-hidden="true"], .chat-markdown [role="status"][data-markdown-copy^="!["]')) {
            const box = pending.getBoundingClientRect();
            if (box.bottom > 0 && box.top < doc.defaultView.innerHeight) return false;
          }
        }
        preparePeers(doc);
        // The timeline measures its rows at zero opacity before it paints them.
        for (let parent: HTMLElement | null = row; parent; parent = parent.parentElement) {
          if (parent.style.opacity !== "0") continue;
          observer.observe(parent, { attributes: true, attributeFilter: ["style"] });
          return false;
        }
      }
      if (alert || box || (!editing && row)) {
        window.clearTimeout(timeout);
        observer.disconnect();
        // Let the reader finish in the saved transcript. The new timeline
        // opens at the bottom and cannot inherit an open menu or selection.
        if (current) {
          if (document.querySelector("[data-message-menu], [data-selection-menu]")) {
            observer.observe(document.body, { childList: true, subtree: true, attributes: true,
              attributeFilter: ["data-message-menu", "data-selection-menu"] });
            return true;
          }
          const selection = document.getSelection();
          if (selection && !selection.isCollapsed && current.contains(selection.anchorNode)) return true;
          const list = current.querySelector<HTMLElement>("[data-orbit-transcript]");
          if (list && list.scrollHeight - list.scrollTop - list.clientHeight >= BOTTOM_FOLLOW_THRESHOLD) return true;
        }
        // An occupied page keeps its own draft. Finish this line in the box that owns it.
        if (input?.value && doc && box?.editor && (hasRichDraft(doc) || (editing && !box.editor.isEmpty))) {
          stopWaiting ??= onDraftCleared(draftId, check);
          return true;
        }
        if (typing && input) {
          // The first text position is one past the opening paragraph.
          const start = input.selectionStart + 1;
          const end = input.selectionEnd + 1;
          resumeTyping.current = input.selectionDirection === "backward"
            ? { from: end, to: start } : { from: start, to: end };
        }
        setReady(true);
        return true;
      }
      return false;
    }
    observer.observe(doc.body, { subtree: true, childList: true });
    current?.addEventListener("scroll", check, true);
    if (current) document.addEventListener("selectionchange", check);
    document.addEventListener("visibilitychange", giveTime);
    giveTime();
    check();
    return () => {
      if (slot) slot.style.removeProperty("margin-top");
      stopWaiting?.();
      cancelAnimationFrame(layout);
      current?.removeEventListener("scroll", check, true);
      document.removeEventListener("selectionchange", check);
      document.removeEventListener("visibilitychange", giveTime);
      window.clearTimeout(timeout);
      observer.disconnect();
    };
  }, [active, doc, ready, lastCard, draftId, composing]);

  useEffect(() => {
    if (ready || failed || screen === null) loaded(bot.threadId);
  }, [bot.threadId, failed, loaded, ready, screen]);

  const offline = reconnecting(state);
  const typing = phone && doc?.activeElement?.matches('[data-testid="composer-editor"]');
  const expired = useReconnectGrace(offline) && !typing && !(doc && hasRichDraft(doc));
  // Hand off before mounting the saved box. If storage is full the page
  // remains the only copy, so leave it editable through reconnect.
  const [moved, setMoved] = useState(false);
  useLayoutEffect(() => {
    setMoved(doc && expired && active ? takeTypedLine(doc, bot) !== false : false);
  }, [doc, expired, active, bot.id, bot.threadId]);
  const waiting = state.acceptedSends[bot.threadId]?.some(send => send.waiting);
  // Only the saved composer can retry a file or keep returned lines separate.
  const [restores, setRestores] = useState(0);
  useLayoutEffect(() => subscribeToDraftRestores(draftId, () => setRestores(n => n + 1)), [draftId]);
  useLayoutEffect(() => {
    if (!doc || !screen) return;
    const controller = new AbortController();
    const collect = () => void collectDrafts(bot.id, bot.threadId, screen, controller.signal)
      .catch(() => { /* The draft is already saved. Read its files on the next connection. */ });
    doc.addEventListener("wink:draft", collect);
    collect();
    return () => {
      controller.abort();
      doc.removeEventListener("wink:draft", collect);
    };
  }, [doc, screen, bot.id, bot.threadId, state.connected]);
  const failedSends = useFailedComposerSends(draftId, bot.messages, forgetPictures);
  const unfinished = useSyncExternalStore(watchFiles, () => getDraftAttachments(localStorage, draftId).some(a => a.kind === "upload"));
  const shown = active && ready && !(expired && moved) && !waiting && !unfinished && !failedSends.some(send => send.returned || send.savedPictures);
  useEffect(() => {
    if (!shown || !bot.hasMore) return;
    void request(`/api/t3/bots/${bot.id}/prewarm?history=${encodeURIComponent(bot.threadId)}`, { method: "POST" }).catch(() => {});
  }, [shown, bot.hasMore, bot.id, bot.threadId]);
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && state.connected && (!screen || failed)) setRetry(n => n + 1);
    wasOffline.current = offline;
  }, [offline, state.connected, screen, failed]);
  useLayoutEffect(() => {
    if (!doc) return;
    doc.documentElement.inert = !shown;
    if (!shown || !resumeTyping.current) return;
    const range = resumeTyping.current;
    resumeTyping.current = null;
    if (props.hidden || props.focusComposerBlocked) return;
    doc.querySelector<HTMLButtonElement>("button[data-chat-composer-transition-prompt]")?.click();
    const box = doc.querySelector<Editor>('[data-testid="composer-editor"]');
    if (!box) return;
    box.focus({ preventScroll: true });
    const select = () => box.editor?.commands.setTextSelection?.(range);
    if (doc.activeElement === box) {
      select();
      return;
    }
    // The phone expands the box first and moves the caret to the end on focus.
    const expanded = () => queueMicrotask(() => { if (doc.activeElement === box) select(); });
    box.addEventListener("focus", expanded, { once: true });
    return () => box.removeEventListener("focus", expanded);
  }, [doc, shown, props.hidden, props.focusComposerBlocked]);

  const style = useReplyStyle();
  useLayoutEffect(() => {
    if (doc && shown && !props.hidden && style === "live") return chatTyping(doc);
  }, [doc, shown, props.hidden, style]);

  useChatResult(shown ? doc : undefined, bot.threadId);
  useChatMediaBack(shown && !props.hidden && !preview ? doc : undefined);
  const placeCursor = useEffectEvent(() => {
    if (active && !props.focusComposerBlocked) focusComposerOnActivation();
  });
  useEffect(() => {
    if (shown) placeCursor();
  }, [shown]);

  const openingPage = active && !shown && !failed && screen !== null;
  // The window already has the latest messages while the engine opens the full history.
  return <>
    {(openingPage || shown) && <div className="col-start-1 row-start-1 min-w-0">
      <Header {...props} bot={bot} />
      {shown && <ChatFramePin bot={bot} doc={doc} screenThreadId={screen?.threadId} />}
    </div>}
    {active && !shown && <div ref={saved}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onBlur={() => setComposing(false)}
      className={`col-start-1 flex min-h-0 min-w-0 flex-col ${openingPage ? "row-start-2 row-span-2" : "row-start-1 row-span-3"}`}>
      {failed && screen && <ChatUnavailable retry={() => setFailed(false)} />}
      <div className="flex min-h-0 flex-1"><ChatView {...props} bot={bot} openingPage={openingPage} needsConnection={!offline && screen === null && needsSignIn} /></div>
    </div>}
    {shown && !props.hidden && !preview && <CallWidgetSlot className="col-start-1 row-start-5 px-3 pb-2 md:hidden" />}
    {doc && screen && <ChatFrameCards bot={bot} doc={doc} threadId={screen.threadId} />}
    {shown && <ChatCards key={bot.threadId} bot={bot} chatDocument={doc} />}
    {shown && video && <MediaViewer image={video} onClose={() => setVideo(undefined)} />}
    {doc && <T3StartScreen doc={doc} bot={bot} shown={shown && !props.hidden} />}
    {doc && <ChatFrameRing doc={doc} shown={shown && !props.hidden} sendRef={sceneSend}
      sent={messages.findLast(message => message.role === "user" && message.kind === "text")?.id} />}
    {shown && doc && screen && <ChatFrameCalls bot={bot} doc={doc} url={screen.url} />}
    {shown && doc && state.config?.features?.voiceCalls && <T3Call bot={bot} doc={doc} hidden={!!props.hidden} blocked={props.focusComposerBlocked} />}
    {/* Pages kept behind this one hold their line, so switching back moves nothing. */}
    {doc && !isTerminalSkin(skin) && <ScreenUsage doc={doc}><ChatUsage bot={bot} hidden={!shown || props.hidden} /></ScreenUsage>}
    {shown && isTerminalSkin(skin) && <div className="col-start-1 row-start-4 min-w-0">
      <TermStatusLine bot={bot} engine={accounts[0]} hidden={props.hidden} cwd={bot.tasks?.find(task => task.threadId === bot.threadId)?.cwd} />
    </div>}
    {doc && screen && shown && <ScreenComposer key={restores} phone={phone} doc={doc} bot={bot} url={screen.url} />}
    {shown && doc && <EngineLogos doc={doc} engine={accounts[0]?.driverKind} />}
    {shown && !props.hidden && doc && screen && <ChatFrameMenu bot={bot} doc={doc} screenThreadId={screen.threadId} />}
    {/* Let the page measure the rail width before revealing a final card. */}
    {(shown || (active && !ready && lastCard)) && doc && screen &&
      <ScreenTurnRail doc={doc} bot={bot} threadId={screen.threadId} shown={shown} hidden={props.hidden} />}
    {/* Only a wrapper can skip resizing a parked frame without losing its scroll position. */}
    {screen && !failed && <div ref={pageSlot} className="col-start-1 row-start-3 min-h-0 min-w-0"
      style={{ contentVisibility: ready && !active ? "hidden" : undefined, pointerEvents: shown ? undefined : "none" }}>
      <iframe key={screen.url} ref={shareChatStream} aria-label={bot.name} data-t3-screen={bot.id} src={screen.url}
        sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
        inert={!active} aria-hidden={!active}
        className={`h-full w-full border-0 ${shown ? "" : "invisible"}`}
        onLoad={event => {
          const page = mountScreen(event.currentTarget, screen.url, screen.threadId);
          setReady(false);
          setDoc(page ?? undefined);
          setFailed(page === null);
        }} />
    </div>}
  </>;
}

// Claude's bot spills out of a box under 17 px, and an image cannot.
const logoSizes = { claudeAgent: 18, grokAgent: 14, antigravityAgent: 14 };

/** T3Screen.css puts these in place of the page's own engine logos, drawn for this theme and display. */
function EngineLogos({ doc, engine }: { doc: Document; engine?: string }) {
  const logos = useRef<HTMLDivElement>(null);
  const skin = useSkin();
  const ratio = useDevicePixelRatio();
  useLayoutEffect(() => {
    let sheet = doc.head.querySelector<HTMLStyleElement>("style[data-engine-logos]");
    if (!sheet) {
      sheet = doc.createElement("style");
      sheet.dataset.engineLogos = "";
      sheet.textContent = `svg:has(> path[d^="m50.228 170.321"]), [data-provider-accent-color],
        span:has(> [data-slot="acp-icon-fallback"]), [data-timeline-row-kind="working"] {}`;
      doc.head.append(sheet);
    }
    const { style } = sheet.sheet!.cssRules[0] as CSSStyleRule;
    for (const logo of logos.current!.querySelectorAll<HTMLElement>("[data-engine]")) {
      const svg = logo.querySelector("svg");
      if (!svg) continue;
      const image = svg.cloneNode(true) as SVGSVGElement;
      image.style.fill = getComputedStyle(svg).fill;
      style.setProperty("--logo-" + logo.dataset.engine, `url("data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(image))}")`);
    }
    style.setProperty("--bot-logo", `var(--logo-${engine})`);
  }, [doc, engine, skin, ratio]);
  return <div ref={logos} hidden>
    {engine && !(engine in logoSizes) && <span data-engine={engine}><ProviderBrandMark driverKind={engine} size={16} /></span>}
    {Object.entries(logoSizes).map(([kind, size]) => <span key={kind} data-engine={kind}><ProviderBrandMark driverKind={kind} size={size} /></span>)}
  </div>;
}

function Header({ bot, hidden, onOpenTerminalPane, onOpenTerminal }: Props) {
  const { workers, panes } = useChatWorkers(bot.id, visibleMessages(bot), bot.workerHistory, !!onOpenTerminalPane && !hidden);

  return <T3ChatHeader bot={bot} workers={{ name: bot.name, runs: workers, livePanes: panes, onOpenTerminalPane, onOpenTerminal }}>
    <ChatAgenticMode bot={bot} />
    <ModelPicker bot={bot} className="max-md:min-w-0" />
  </T3ChatHeader>;
}
