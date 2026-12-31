import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Download } from "lucide-react";

import { appMakerId, fetchFileId, fetchLine, makeLine, startQuestions } from "../../shared/app-maker";
import { duoLine, freePlayer } from "../../shared/start-cards";
import { useCopyText } from "@/lib/clipboard";
import { TAPPED } from "@/lib/composer-attachments";
import { onThisPc } from "@/lib/devices-setup";
import { groupCreatePayload } from "@/lib/group-wizard";
import { makeGuestLink } from "@/lib/guest-link";
import { useI18n } from "@/lib/i18n";
import { openQuestions, pinnedQuestion } from "@/lib/open-question";
import { serverErrorText, serverWords } from "@/lib/server-error-text";
import { openFile } from "@/lib/open-file";
import { openGroupPeople, showPane } from "@/lib/show-pane";
import { LazyFallback, lazyView } from "@/lib/stale-build";
import { beginStartFlow, endStartFlows, patchStartFlow, roomStartFlow, rowsSince, setStartLight, START_LINES, startFlow, startQuestion, useStartFlow, type StartFlow, type StartLine } from "@/lib/start-flow";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { api, useStoreDispatch, useStoreRead, useStoreSelect, visibleMessages, type Bot, type Group } from "@/state/store";
import { ImportMemoryCard } from "./ImportMemoryCard";
import { StartPage } from "./StartPage";
import { startEngine, StartSignIn } from "./StartSignIn";
import { modelOf } from "./start-signs";
import { StartButton, StartPicks, StartStep } from "./StartStep";
import { startWords } from "./start-words";
import { useStartGlass } from "./use-start-glass";
import { useWaveCovered } from "./use-wave-ready";

const StartAccess = lazyView(() => import("./StartAccess"));

const DUO_NAME = { en: "Bot duo", ko: "봇 듀오" };

export function pointOnPreview(frame: HTMLElement) {
  const pane = frame.closest("[data-orbit-transcript]")?.getBoundingClientRect();
  const top = pane?.top ?? 0;
  const bottom = pane?.bottom ?? window.innerHeight;
  let box = frame.getBoundingClientRect();
  if (box.bottom <= top || box.top >= bottom) {
    frame.scrollIntoView({ block: "center", behavior: "instant" });
    box = frame.getBoundingClientRect();
  }
  return { x: box.left + box.width / 2, y: (Math.max(top, box.top) + Math.min(bottom, box.bottom)) / 2 };
}

type Props = {
  bot: Bot;
  day: ReactNode;
  /** The empty chat of somebody new: the page stands by itself. Else only what was started shows. */
  fresh: boolean;
  hidden: boolean;
  covered: boolean;
  onClose: () => void;
  offerImport: boolean;
  closeImport: () => void;
};
type Step = StartLine | "ai";

export default function StartCard({ bot, day, fresh, hidden, covered: dialog, onClose, offerImport, closeImport }: Props) {
  const { locale, t } = useI18n();
  const covered = useWaveCovered(true) || dialog;
  const copyText = useCopyText();
  const phone = !window.ogb && /Android|iPhone|iPod|iPad|Mobile/i.test(navigator.userAgent);
  const points = window.ogb?.platform === "win32" && !phone;
  // Pointing needs the Windows app; everywhere else the last line asks about a photo.
  const handheld = useMemo(() => new Set<StartLine>([...(phone ? ["phone"] as const : []), ...(points ? [] : ["point"] as const)]), [phone, points]);
  const dispatch = useStoreDispatch();
  const read = useStoreRead();
  const [importing, setImporting] = useState<"open" | "folded">();
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState(false);
  const [access, setAccess] = useState<"friend" | "phone" | "pair">();
  const engine = useStoreSelect((state) => state.connected ? startEngine(state.instances, bot.modelSelection) : "disconnected");
  const pending = useRef<StartLine | null>(null);
  const [moving, setMoving] = useState(false);
  const working = useRef(false);
  const seen = useRef(false);
  const live = useRef(true);
  const byKey = useRef(false);
  const flow = useStartFlow(bot.threadId);
  const roomStands = useStoreSelect((state) => state.groups.some((group) => group.id === flow?.room));
  const [step, setStep] = useState<Step>();
  const [leaving, setLeaving] = useState(false);
  const [trips, setTrips] = useState(0);
  const [early, setEarly] = useState<string>();
  const glass = useStartGlass(locale, handheld);
  /** A pair that stands keeps its player, a new one gets the next free name. */
  const player = useStoreSelect((state) => {
    const pair = state.groups.find((group) => group.duo?.lead === bot.id);
    return state.bots.find((each) => each.id === pair?.memberIds[1])?.name ?? freePlayer(locale, state.bots);
  });
  const called = useRef(player);
  // The new player is on the list before their room is.
  if (!busy) called.current = player;
  const words = startWords(locale, called.current);
  const page = leaving || Boolean(flow?.open) || fresh && !step;
  const rows = useMemo(() => visibleMessages(bot), [bot.messages, bot.activeLeafId, bot.hasMore]);
  const since = flow ? rowsSince(rows, flow.after) : [];

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const light = page && !leaving ? "0.25" : flow ? "0.49" : undefined;
  useEffect(() => {
    setStartLight(bot.threadId, light);
    return () => setStartLight(bot.threadId, undefined);
  }, [bot.threadId, light]);
  useEffect(() => {
    if (!page) glass.now()?.layer.toggleAttribute("data-covered", hidden || covered);
  }, [glass, page, step, hidden, covered]);

  const question = startQuestion(flow, pinnedQuestion(bot, rows) ? openQuestions(bot) : [], rows);
  const asks = step === "ai" ? "sign-in" : undefined;
  useLayoutEffect(() => {
    patchStartFlow(bot.threadId, { asks });
    return () => patchStartFlow(bot.threadId, { asks: undefined });
  }, [bot.threadId, asks]);
  const answer = (messageId: string, choice: string) => {
    setStep(undefined);
    setEarly(undefined);
    dispatch({ type: "answerCard", botId: bot.id, messageId, answer: choice });
  };
  useEffect(() => {
    if (early && question) answer(question.id, early);
  }, [early, question]);
  // Their own next message goes on without the page. The server gives it a new id, the sendId stays.
  const own = rows.findLast((row) => row.role === "user");
  const said = own?.sendId ?? own?.id;
  const heard = useRef(said);
  useEffect(() => {
    if (heard.current === said) return;
    heard.current = said;
    if (!leaving) patchStartFlow(bot.threadId, { open: false });
  }, [said]);

  useEffect(() => {
    if (hidden || seen.current) return;
    seen.current = true;
    trackFeature("startcard.open");
  }, [hidden]);

  const finish = (problem?: string) => {
    setAccess(undefined);
    working.current = false;
    setBusy(false);
    if (problem) dispatch({ type: "error", message: problem });
  };
  const here = () => {
    const state = read();
    return state.selectedId === bot.id && state.bots.some((b) => b.id === bot.id && b.threadId === bot.threadId);
  };
  /** The room of the line as it is now, not of the one before it, and only while it exists. */
  const roomNow = () => read().groups.find((group) => group.id === startFlow(bot.threadId)?.room);
  /** Back in, with what stood beside the room. */
  const enter = (room: Group) => {
    dispatch({ type: "select", id: room.id });
    if (startFlow(bot.threadId)?.line === "friend") openGroupPeople(room.threadId);
    else showPane(room.threadId);
  };
  const group = async (duo: boolean, inside?: Promise<unknown>) => {
    try {
      const name = duo ? DUO_NAME[locale] : t("groupWizard.namePrefill");
      const body = { ...groupCreatePayload(name, [bot.id]), duo, locale };
      const result: { group: Group; scout?: string; lead?: string; game?: string; sendId?: string } = await api("/api/groups", { method: "POST", body: JSON.stringify(body) });
      const { group, scout, lead, game, sendId } = result;
      // Made faster than the way in, the room would cut it off.
      await inside;
      dispatch({ type: "groupPatched", group });
      roomStartFlow(bot.threadId, bot.id, group);
      if (duo) {
        if (here()) {
          dispatch({ type: "select", id: group.id });
          if (game) openFile({ threadId: group.threadId, path: game });
        }
        if (scout && lead) {
          const text = duoLine(locale, lead, scout);
          dispatch({ type: "sendGroup", groupId: group.id, threadId: group.threadId, text, pasted: TAPPED, sendId, mentionIds: group.memberIds });
        }
        return finish();
      }
      const answer = await makeGuestLink(group, (shared) => dispatch({ type: "groupPatched", group: shared }));
      if ("problem" in answer) return finish(t(answer.problem));
      const { url, shortUrl, madeAt } = answer.link;
      if (!url) return finish(t("teamRoom.phoneOff"));
      if (!here()) return finish();
      if (madeAt) dispatch({ type: "groupPatched", group: { id: group.id, visitors: { since: madeAt, here: 0 } } });
      dispatch({ type: "select", id: group.id });
      openGroupPeople(group.threadId);
      if (await copyText(shortUrl ?? url)) window.dispatchEvent(new Event("orbit:guest-link-copied"));
      finish();
    } catch (error) {
      finish(serverErrorText(serverWords(error)));
    }
  };

  /** Through the glass: the page folds, the picture is flown into and lands on the card. False for whoever left the chat or asked for the six again on the way. */
  const goIn = async (next?: Step) => {
    if (!page) {
      if (next) setStep(next);
      return true;
    }
    setLeaving(true);
    // Closed now, not on arrival: that would take the six from whoever asks for them meanwhile.
    patchStartFlow(bot.threadId, { open: false });
    const line = startFlow(bot.threadId)?.line;
    if (line) await glass.now()?.leave(START_LINES.indexOf(line));
    if (!live.current) return false;
    // The pointer needs its card on the page the moment this is over.
    flushSync(() => {
      if (next) setStep(next);
      setLeaving(false);
      setTrips((count) => count + 1);
    });
    return !startFlow(bot.threadId)?.open;
  };
  const goOn = () => {
    const room = roomNow();
    const line = startFlow(bot.threadId)?.line;
    if (room) {
      patchStartFlow(bot.threadId, { open: false });
      return enter(room);
    }
    if (step || since.length) void goIn();
    else if (line) start(line);
  };
  const point = () => {
    const frame = document.querySelector<HTMLElement>("[data-start-step]");
    if (frame && live.current) void window.ogb?.pointAt?.({ ...pointOnPreview(frame), threadId: bot.threadId });
  };
  const act = (id: StartLine, inside?: Promise<unknown>) => {
    if (id === "build") return;
    if (id === "model") return void window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "dial" } }));
    if (id === "point") return handheld.has("point") ? void window.dispatchEvent(new CustomEvent("orbit:pick-photo", { detail: { threadId: bot.threadId, ask: words.lines.photo.line } })) : point();
    const room = roomNow();
    if (room) return enter(room);
    if (id === "duo" || !onThisPc()) {
      working.current = true;
      setBusy(true);
      return void group(id === "duo", inside);
    }
    setAccess(id);
  };

  /** What the line before still asks goes with its card; pressed again, that line asks anew. */
  const begin = (id: StartLine, more: Partial<StartFlow>) => {
    if (question) dispatch({ type: "dismissCard", botId: bot.id, messageId: question.id });
    beginStartFlow(bot.threadId, id, { after: rows.at(-1)?.id, ...more });
  };
  const start = (id: StartLine, checked = false) => {
    if (!checked && (working.current || hidden)) return;
    setDevices(false);
    setAccess(undefined);
    if (!checked) trackButton(`start-${id}`, id, "ok");
    pending.current = null;
    if (!read().connected) return finish(t("chrome.connecting"));
    const fetches = id === "phone" && handheld.has("phone");
    if (id === "build" || id === "duo" || id === "point" || fetches) {
      if (engine !== "ready") {
        pending.current = id;
        if (engine === "offline") {
          begin(id, { sign: "ai" });
          void goIn("ai");
          return finish();
        }
        working.current = true;
        setBusy(true);
        return;
      }
    }
    if (id === "point" && !handheld.has("point") && !window.ogb?.pointAt) return finish(t("pointAsk.captureError"));
    begin(id, { model: modelOf(bot) });
    working.current = true;
    const inside = goIn(id);
    const done = () => finish();
    if (id === "build" || fetches) {
      const [text, sendId] = fetches ? [fetchLine[locale], fetchFileId()] : [makeLine[locale], appMakerId()];
      return dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text, pasted: TAPPED, sendId, onAccepted: done, onError: done, onRejected: done });
    }
    working.current = false;
    // The photo picker opens only right under the tap; the dial and the pointer wait for their card.
    if (id === "model" || id === "point" && !handheld.has("point")) void inside.then((arrived) => arrived && act(id));
    else act(id, inside);
  };

  /** Another AI than this bot's answers: the bot moves there first. */
  const moveTo = (selection: Bot["modelSelection"], failed: () => void) => {
    if (engine === "ready") return;
    setMoving(true);
    dispatch({ type: "setModel", botId: bot.id, selection, onApplied: () => setMoving(false), onFailure: () => {
      setMoving(false);
      failed();
      finish(t("engines.didntFinish"));
    } });
  };
  useEffect(() => {
    const choice = pending.current;
    // A sign-in may lead away from this chat for a while; what was pressed waits for both.
    if (!choice || (step === "ai" ? hidden || moving || engine !== "ready" : engine === "checking" && !hidden)) return;
    pending.current = null;
    if (hidden || !here()) return finish();
    start(choice, true);
  }, [engine, hidden, moving]);

  const panel = access && (
    <LazyFallback.Provider value={null}>
      <StartAccess bot={bot} kind={access} close={finish} onNoRelay={() => setDevices(true)} tell={(sign) => patchStartFlow(bot.threadId, { sign })} ready={() => {
        if (!here()) return finish();
        if (access === "phone") setAccess("pair");
        else {
          setAccess(undefined);
          void group(false);
        }
      }} />
    </LazyFallback.Provider>
  );
  const at = question ? flow?.line : step === "ai" ? undefined : step;
  const fetching = at === "phone" && handheld.has("phone");
  // The question is known before the server has asked it.
  const awaited = at === "build" && step === "build" && !question && !since.some((row) => row.role === "bot") ? startQuestions[locale].names : undefined;
  const told = at && words.steps[fetching || at === "build" ? "fetch" : at === "point" && handheld.has("point") ? "photo" : at];
  const code = at === "phone" && !fetching && (flow?.sign === "scan" || flow?.sign === "expired" || flow?.sign === "phoneIn") ? words.code[flow.sign] : undefined;
  const [title, ...more] = (question?.card?.subtitle ?? "").split("\n");
  /** Another AI is picked, the file came, the picture is sent: their card has nothing more to ask. */
  const over = at === "model" ? flow?.done.includes(at) : since.some((row) => fetching ? row.role === "bot" : at === "point" && row.role === "user");
  const standing = at && (question || awaited || at !== "build" && !over);
  return (
    <>
      {step === "ai" && flow && <StartSignIn bot={bot} words={words} glass={glass} on={!page} room={START_LINES.indexOf(flow.line)} focus={byKey.current} tell={(sign) => patchStartFlow(bot.threadId, { sign })} onReady={moveTo} />}
      {standing && told && (
        <StartStep
          key={question && question !== since[1] ? question.id : at}
          glass={question && question !== since[1] ? undefined : glass}
          on={!page}
          look={at === "phone" && !fetching ? "code" : undefined}
          room={START_LINES.indexOf(at)}
          title={question ? title : code ?? awaited?.title ?? told.title}
          note={question ? more.join("\n") : code ? undefined : awaited?.note ?? told.note}
          focus={byKey.current}
        >
          {question ? <StartPicks options={question.card?.options ?? []} details={question.card?.details} onPick={(choice) => answer(question.id, choice)} />
            : awaited ? <StartPicks options={awaited.options} busy={Boolean(early)} onPick={setEarly} />
            : told.go && !access && !(at === "phone" && flow?.sign === "phoneIn") && <div className="start-btns"><StartButton busy={busy} onClick={() => act(at)}>{roomStands && told.open || told.go}</StartButton></div>}
          {panel}
        </StartStep>
      )}
      {page && <StartPage
        key={trips}
        glass={glass}
        words={words}
        flow={flow}
        leaving={leaving}
        handheld={handheld}
        covered={hidden || covered}
        busy={busy}
        day={day}
        memory={importing && <ImportMemoryCard botId={bot.id} onClose={() => { setImporting(undefined); closeImport(); }} onFold={() => setImporting("folded")} />}
        importing={importing === "open"}
        onShow={(line) => trackFeature("startcard.choose", { kind: line })}
        onStart={(line, keyboard) => {
          byKey.current = keyboard;
          if (leaving) return;
          const now = startFlow(bot.threadId);
          if (now?.line === line && (!now.done.includes(line) || roomNow())) goOn();
          else start(line);
        }}
        onClose={() => {
          trackButton("start-close", "close", "ok");
          trackFeature("startcard.close");
          endStartFlows();
          onClose();
        }}
        footer={offerImport && (
          <button type="button" data-start-import className="start-import" onClick={() => {
            trackButton("start-import", "import", "ok");
            trackFeature("startcard.choose", { kind: "import" });
            setImporting("open");
          }}>
            <Download size={15} />{t("settings.section.aboutYou")}
          </button>
        )}
      />}
      {devices && importing !== "open" && (
        <button type="button" className="start-import" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion" })}>
          {t("teamRoom.openPhoneAccess")}
        </button>
      )}
    </>
  );
}
