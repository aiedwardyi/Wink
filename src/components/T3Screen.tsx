import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { Loader2 } from "lucide-react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import { isArcadeSkin, useSkin } from "@/lib/skins";
import { chatScreen, mountScreen, themeScreen } from "@/lib/t3-screen";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useStore, useStoreDispatch, visibleMessages } from "@/state/store";
import type { ThreadPicker } from "../../lab/t3/chat/shell-thread";
import { ChatCards } from "./ChatCards";
import { ChatScene, sceneOf } from "./ChatScene";
import { ChatView } from "./ChatView";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { ModelPicker, ModelPickerControl } from "./ModelPicker";
import { PromptBanner } from "./PromptBanner";
import { T3ChatHeader, useChatWorkers } from "./T3ChatHeader";

type Props = ComponentProps<typeof ChatView>;

export default function T3Screen(props: Props) {
  const { bot } = props;
  const { state } = useStore();
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const arcade = isArcadeSkin(skin);
  const phone = useIsPhone();
  const [recent, setRecent] = useState([bot.threadId]);
  if (recent[0] !== bot.threadId) setRecent([bot.threadId, recent[0]]);

  // Moving an iframe in the DOM reloads it. Keep the last two in stable order at full size.
  return <main data-scene={scene} className="relative isolate grid min-w-0 flex-1 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)] bg-app text-ink">
    {scene && <ChatScene scene={scene} skin={skin} working={!!bot.busy} threadId={bot.threadId} hidden={!!props.hidden} sendRef={sceneSend} />}
    {/* Scenes measure this area to dim the art behind messages. The rows themselves live inside the frame. */}
    {scene && <div aria-hidden data-scene-column className={`pointer-events-none absolute inset-0 ${CHAT_COLUMN_CLASS}`} />}
    {arcade && <div data-arcade-backdrop className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      <PromptBanner key={bot.threadId} transcriptKey={`chat:${bot.threadId}`} cell={phone ? 12 : 14} backdrop intro={null} />
    </div>}
    {recent.toSorted().map(threadId => {
      const active = threadId === bot.threadId;
      const current = active ? bot : state.bots.find(item => item.threadId === threadId);
      return current && <Thread key={threadId} {...props} bot={current} active={active} backdrop={!!scene || arcade} />;
    })}
  </main>;
}

function Thread({ bot, active, backdrop, ...props }: Props & { active: boolean; backdrop: boolean }) {
  const dispatch = useStoreDispatch();
  const [confirmAuto, setConfirmAuto] = useState(false);
  const setAuto = useEffectEvent((auto: boolean) => {
    if (!active || auto === Boolean(bot.autoApprove)) return;
    if (auto && bot.computer === "local") setConfirmAuto(true);
    else dispatch({ type: "updateBot", botId: bot.id, patch: { autoApprove: auto } });
  });
  const [screen, setScreen] = useState<Awaited<ReturnType<typeof chatScreen>>>();
  const [doc, setDoc] = useState<Document>();
  const [ready, setReady] = useState(false);
  const [picker, setPicker] = useState<ThreadPicker>();
  const [error, setError] = useState("");
  const skin = useSkin();
  const { state } = useStore();
  const connected = state.instances.some(instance =>
    (instance.instanceId === bot.modelSelection.instanceId || instance.accountOf === bot.modelSelection.instanceId) &&
    instance.snapshot.authenticated === true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    chatScreen(bot.id, signal).then(value => {
      if (signal.aborted) return;
      setError("");
      setScreen(previous => previous?.url === value?.url && previous !== undefined ? previous : value);
      if (!value) {
        setDoc(undefined);
        setReady(false);
        setPicker(undefined);
      }
    }).catch(error => {
      if (!signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [bot.id, bot.modelSelection.instanceId, bot.modelSelection.model, connected]);

  useLayoutEffect(() => {
    if (!doc || !screen) return;
    let closed = false;
    let off: (() => void) | undefined;
    async function connect(document: Document, threadId: string) {
      try {
        const disconnect = await mountScreen(document, bot.threadId, threadId, value => {
          if (!closed) setPicker(value);
        }, auto => { if (!closed) setAuto(auto); });
        if (closed) disconnect();
        else off = disconnect;
      } catch {
        if (!closed) setError("Chat unavailable");
      }
    }
    void connect(doc, screen.threadId);
    return () => { closed = true; off?.(); };
  }, [doc, screen, bot.threadId]);

  useLayoutEffect(() => {
    if (doc) themeScreen(doc, backdrop);
  }, [doc, skin, backdrop]);

  useLayoutEffect(() => {
    if (!doc) return;
    const observer = new MutationObserver(check);
    function check() {
      if (doc?.querySelector('[data-testid="composer-editor"], [data-message-role], [role="alert"]')) {
        observer.disconnect();
        setReady(true);
      }
    }
    observer.observe(doc.body, { subtree: true, childList: true });
    check();
    return () => observer.disconnect();
  }, [doc]);

  // Both pages stay loaded, and a loading or hidden one takes the keyboard from the chat on screen unless it is inert.
  const shown = active && ready;
  useLayoutEffect(() => {
    if (doc) doc.documentElement.inert = !shown;
  }, [doc, shown]);

  const placeCursor = useEffectEvent(() => {
    if (active && !props.focusComposerBlocked) focusComposerOnActivation();
  });
  useEffect(() => {
    if (ready) placeCursor();
  }, [ready]);

  // The saved chat still sends through the same engine, so a page that cannot open never leaves an empty chat.
  if (screen === null || error) return active && <div className="col-start-1 row-span-3 flex min-h-0 min-w-0">
    <ChatView {...props} bot={bot} needsConnection={!error} />
  </div>;
  return <>
    {active && <Header {...props} bot={bot} picker={picker} />}
    {active && <ChatCards key={bot.threadId} bot={bot} />}
    {active && <LocalComputerAutoWarning open={confirmAuto} onCancel={() => setConfirmAuto(false)} onConfirm={() => {
      dispatch({ type: "updateBot", botId: bot.id, patch: { autoApprove: true, acknowledgeLocalAuto: true } });
      setConfirmAuto(false);
    }} />}
    {active && !ready && <div role="status" className="col-start-1 row-start-3 grid place-items-center text-ink-secondary">
      <Loader2 size={20} className="animate-spin" />
    </div>}
    {screen && <iframe aria-label={bot.name} data-t3-screen={bot.id} src={screen.url}
      sandbox="allow-scripts allow-same-origin allow-forms"
      inert={!active} aria-hidden={!active}
      className={`col-start-1 row-start-3 h-full w-full border-0 ${shown ? "" : "invisible"}`}
      onLoad={event => {
        const document = event.currentTarget.contentDocument;
        if (document) setDoc(document);
        else setError("Chat unavailable");
      }} />}
  </>;
}

function Header({ bot, hidden, picker, onOpenTerminalPane, onOpenTerminal }: Props & { picker?: ThreadPicker }) {
  const dispatch = useStoreDispatch();
  const { workers, panes } = useChatWorkers(bot.id, visibleMessages(bot), bot.workerHistory, !!onOpenTerminalPane && !hidden);
  useLayoutEffect(() => {
    if (picker) dispatch({ type: "t3SidebarModel", threadId: bot.threadId, selection: picker.selection, instance: picker.instance });
  }, [bot.threadId, picker, dispatch]);

  return <T3ChatHeader bot={bot} workers={{ name: bot.name, runs: workers, livePanes: panes, onOpenTerminalPane, onOpenTerminal }}>
      {!picker ? <ModelPicker bot={bot} className="max-md:min-w-0" /> : <ModelPickerControl bot={{ ...bot, modelSelection: picker.selection, pendingModelSelection: undefined }}
      dial className="max-md:min-w-0" store={{
      state: { instances: [picker.instance], selectedId: bot.id },
      refreshInstances: picker.refresh,
      dispatch(action) {
        if (action.type === "setModel" && action.botId === bot.id) picker.choose(action.selection);
      },
    }} />}
  </T3ChatHeader>;
}
