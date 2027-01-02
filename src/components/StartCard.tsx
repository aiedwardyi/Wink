import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Download } from "lucide-react";

import { appMakerId, asksNames, fetchFileId, fetchLine, makeLine, startQuestions } from "../../shared/app-maker";
import { duoLine, freePlayer } from "../../shared/start-cards";
import { useCopyText } from "@/lib/clipboard";
import { newId, TAPPED } from "@/lib/composer-attachments";
import { onThisPc } from "@/lib/devices-setup";
import { groupCreatePayload } from "@/lib/group-wizard";
import { keepGuestLink, leaveGuestLink, makeGuestLink } from "@/lib/guest-link";
import { useI18n } from "@/lib/i18n";
import { noAiYet } from "@/lib/no-ai-yet";
import { isPhone } from "@/lib/phone-swipe";
import { openQuestions, pinnedQuestion } from "@/lib/open-question";
import { serverErrorText, serverWords } from "@/lib/server-error-text";
import { openFile } from "@/lib/open-file";
import { openGroupPeople, showPane } from "@/lib/show-pane";
import { LazyFallback, lazyView } from "@/lib/stale-build";
import { useThreadTurn } from "@/lib/thread-stream";
import { turnRequest } from "@/lib/turn-request";
import { withAcceptedMessages } from "@/lib/send-accept";
import { beginStartFlow, endStartFlows, landStart, onStartPhone, patchStartFlow, questionsHere, roomStartFlow, setStartLight, START_LINES, startFlow, startLanding, startQuestion, startRoom, startRows, useLanded, useStartFlow, type StartFlow, type StartLine, type Typed } from "@/lib/start-flow";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { api, useStoreDispatch, useStoreRead, useStoreSelect, visibleMessages, type Bot, type Group } from "@/state/store";
import { ImportMemoryCard } from "./ImportMemoryCard";
import { StartPage } from "./StartPage";
import { startEngine, StartSignIn } from "./StartSignIn";
import { brokeOff, IDEAS_ONLY, modelOf, saidMore, showsPicture, signWords, toldLine } from "./start-signs";
import { StartButton, StartPicks, StartStep } from "./StartStep";
import { startWords } from "./start-words";
import { useStartGlass } from "./use-start-glass";
import { useWaveCovered } from "./use-wave-ready";

const StartAccess = lazyView(() => import("./StartAccess"));

type Made = { group: Group; scout?: string; lead?: string; game?: string; sendId?: string };
/** Rooms on their way, by bot and line: whoever comes back meanwhile gets the same one. */
const making = new Map<string, Promise<Made>>();
const DUO_NAME = { en: "Bot duo", ko: "봇 듀오" };
function needsHello(room: Group, botId: string) {
  if (room.messages.length || room.hasMore) return false;
  if (room.friend) return true;
  // Older versions kept the link to the bot only in the room's start flow.
  const inside = startFlow(room.threadId);
  return inside?.line === "friend" && inside.bot === botId && room.setupCompletedAt === room.createdAt && room.memberIds.includes(botId);
}
const friendReady = (room: Group, botId: string) => room.visitors && !needsHello(room, botId);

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
  const phone = onStartPhone();
  const points = window.ogb?.platform === "win32" && !phone;
  // Pointing needs the Windows app; everywhere else the last line asks about a photo.
  const handheld = useMemo(() => new Set<StartLine>([...(phone ? ["phone"] as const : []), ...(points ? [] : ["point"] as const)]), [phone, points]);
  const dispatch = useStoreDispatch();
  const read = useStoreRead();
  const [importing, setImporting] = useState<"open" | "folded">();
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState(false);
  const [access, setAccess] = useState<"friend" | "phone" | "pair">();
  const [tries, setTries] = useState(0);
  const engine = useStoreSelect((state) => state.connected ? startEngine(state.instances, bot.modelSelection) : "disconnected");
  const pending = useRef<StartLine | Typed | null>(null);
  const cancelled = useRef<StartLine | Typed | null>(null);
  const [moving, setMoving] = useState(false);
  /** "group": another line may start meanwhile. */
  const working = useRef<boolean | "group">(false);
  const presses = useRef(0);
  const seen = useRef(false);
  const live = useRef(true);
  const byKey = useRef(false);
  const flow = useStartFlow(bot.threadId);
  const roomStands = useStoreSelect((state) => state.groups.some((group) => group.id === flow?.room && (flow.line !== "friend" || friendReady(group, bot.id))));
  const [step, setStep] = useState<Step>();
  const [leaving, setLeaving] = useState(false);
  const [trips, setTrips] = useState(0);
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
  const loaded = useStoreSelect((state) => state.hydrated);
  const landed = useLanded(bot.threadId) && loaded;
  const page = !landed && (leaving || Boolean(flow?.open) || fresh && !step);
  const rows = useMemo(() => visibleMessages(bot), [bot.messages, bot.activeLeafId, bot.hasMore]);
  const since = flow ? startRows(flow, rows) : [];
  const after = rows.at(-1)?.sendId ?? rows.at(-1)?.id;
  const turn = useThreadTurn(bot.threadId, rows.at(-1)?.id);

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

  const { here: open, own, left } = questionsHere(flow, landed, openQuestions(bot), rows);
  useLayoutEffect(() => {
    for (const asked of left) dispatch({ type: "dismissCard", botId: bot.id, messageId: asked.id });
    if (landed) landStart(bot.threadId, !own.length ? "asked" : startLanding(bot.threadId) === "asked" ? "no" : null);
  }, [bot.id, bot.threadId, dispatch, landed, left]);
  const question = !landed && pinnedQuestion(bot, rows) ? startQuestion(flow, open, rows) : undefined;
  const paired = useStoreSelect((state) => step === "phone" && flow?.sign === "phoneIn" && noAiYet(state.instances));
  const asks = step === "ai" || paired;
  useLayoutEffect(() => {
    patchStartFlow(bot.threadId, { asks: asks ? "sign-in" : undefined });
    return () => patchStartFlow(bot.threadId, { asks: undefined });
  }, [bot.threadId, asks]);
  const answer = (messageId: string, choice: string) => {
    setStep(undefined);
    dispatch({ type: "answerCard", botId: bot.id, messageId, answer: choice });
  };
  useEffect(() => {
    if (step === "ai" && flow?.written?.length) {
      pending.current = null;
      setStep(undefined);
    }
  }, [flow?.written]);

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
  const fail = (line: StartLine, problem?: string) => {
    if (startFlow(bot.threadId)?.line === line) patchStartFlow(bot.threadId, { sign: "stopped" });
    finish(problem);
  };
  const here = () => {
    const state = read();
    return state.selectedId === bot.id && state.bots.some((b) => b.id === bot.id && b.threadId === bot.threadId);
  };
  /** Nobody stands before the pressed line any more: another chat, the six or the X. */
  const away = () => {
    const now = startFlow(bot.threadId);
    return !live.current || !here() || !now || Boolean(now.open);
  };
  /** Still the last press, and still its line: else nobody wants what it brings. */
  const owner = (line: StartLine) => {
    const press = presses.current;
    return () => presses.current === press && startFlow(bot.threadId)?.line === line;
  };
  /** The room of the line as it is now, not of the one before it, and only while it exists. */
  const roomNow = () => read().groups.find((group) => group.id === startFlow(bot.threadId)?.room);
  /** After another line the friend's room is known by its own way back. */
  const friendRoom = () => read().groups.find((group) => {
    const inside = startFlow(group.threadId);
    return inside?.bot === bot.id && inside.line === "friend";
  });
  /** To go back into: a friend's room only while its link stands. */
  const readyRoom = () => {
    const room = roomNow();
    return room && startFlow(bot.threadId)?.line === "friend" && !friendReady(room, bot.id) ? undefined : room;
  };
  const play = (room: Group, lead: string, scout: string, sendId?: string) => {
    const own = owner("duo");
    dispatch({ type: "sendGroup", groupId: room.id, threadId: room.threadId, text: duoLine(locale, lead, scout), pasted: TAPPED, sendId, mentionIds: room.memberIds, onError: () => {
      patchStartFlow(room.threadId, { sign: "stopped" });
      if (!own()) return;
      // Without its room the next press asks the PC, which still keeps the pair's first line.
      patchStartFlow(bot.threadId, { room: undefined });
      fail("duo");
    } });
  };
  /** Back in, with what stood beside the room. */
  const enter = (room: Group) => {
    dispatch({ type: "select", id: room.id });
    const inside = startFlow(room.threadId);
    if (startFlow(bot.threadId)?.line === "friend") {
      if (!isPhone()) openGroupPeople(room.threadId);
    } else if (inside?.game) openFile({ threadId: room.threadId, path: inside.game });
    else showPane(room.threadId);
    const rows = withAcceptedMessages(read().groups.find(({ id }) => id === room.id)?.messages ?? [], read().acceptedSends[room.threadId]);
    if (inside?.line !== "duo" || inside.done.includes("duo") || room.busyBotId || room.replying?.length || !brokeOff(rows) || saidMore(rows)) return;
    play(room, bot.name, player);
  };
  const group = async (duo: boolean, inside?: Promise<unknown>) => {
    const line = duo ? "duo" : "friend";
    const own = owner(line);
    const left = () => !own() || away();
    const end = () => { if (own()) finish(); };
    try {
      const name = duo ? DUO_NAME[locale] : t("groupWizard.namePrefill");
      const room = roomNow();
      const friendThreadId = !duo && room && !room.friend && needsHello(room, bot.id) ? room.threadId : undefined;
      const body = { ...groupCreatePayload(name, [bot.id]), duo, locale, ...(!duo && { friend: true, friendThreadId }) };
      const stands = friendThreadId ? undefined : room;
      const key = `${bot.id} ${line}`;
      if (!stands && !making.has(key)) making.set(key, api("/api/groups", { method: "POST", body: JSON.stringify(body) }).finally(() => making.delete(key)));
      const { group, scout, lead, game, sendId }: Made = stands ? { group: stands } : await making.get(key)!;
      // Made faster than the way in, the room would cut it off.
      await inside;
      dispatch({ type: "groupPatched", group });
      // The server keeps the pair's first line until it was sent, so the next press gets it again.
      if (duo && left()) return end();
      roomStartFlow(bot.threadId, bot.id, line, { ...group, game });
      if (left()) return end();
      if (duo) {
        enter(group);
        if (scout && lead && !read().acceptedSends[group.threadId]?.length) play(group, lead, scout, sendId);
        return finish();
      }
      let hosted = group.hosted;
      const press = `press-${newId()}`;
      const answer = await makeGuestLink(group, (shared) => {
        hosted = shared.hosted;
        dispatch({ type: "groupPatched", group: shared });
      }, undefined, press, left);
      if (left()) {
        const guests = "link" in answer && answer.link.guests.length || read().groups.find(({ id }) => id === group.id)?.visitors?.here;
        const ended = "link" in answer && hosted && !guests && read().selectedId !== group.id && await leaveGuestLink(hosted.roomId, press);
        if (ended && "problem" in ended) dispatch({ type: "error", message: t(ended.problem) });
        return end();
      }
      if ("problem" in answer) return fail("friend", t(answer.problem));
      const { url, shortUrl, madeAt, hello } = answer.link;
      if (!url) return fail("friend", t("teamRoom.phoneOff"));
      if (madeAt) dispatch({ type: "groupPatched", group: { id: group.id, visitors: group.visitors ?? { since: madeAt, here: 0 }, ...(hello && { messages: [hello] }) } });
      enter(group);
      if (await copyText(shortUrl ?? url)) {
        window.dispatchEvent(new Event("orbit:guest-link-copied"));
        if (hosted) void keepGuestLink(hosted.roomId, false);
      }
      finish();
    } catch (error) {
      if (left()) return end();
      const reason = serverWords(error);
      fail(line, !duo && reason === "phone access is off" ? t("teamRoom.phoneOff") : serverErrorText(reason));
    }
  };

  /** Through the glass: the page folds, the picture is flown into and lands on the card. False for whoever left the chat or asked for the six again on the way. */
  const goIn = async (next?: Step, arrive?: () => void) => {
    if (!page) {
      if (next) setStep(next);
      arrive?.();
      return true;
    }
    setLeaving(true);
    // Closed now, not on arrival: that would take the six from whoever asks for them meanwhile.
    patchStartFlow(bot.threadId, { open: false });
    const flow = startFlow(bot.threadId);
    if (flow) await glass.now()?.leave(startRoom(flow));
    if (!live.current) return false;
    // The pointer needs its card on the page the moment this is over.
    flushSync(() => {
      if (next) setStep(next);
      setLeaving(false);
      setTrips((count) => count + 1);
      if (!away()) arrive?.();
    });
    return !away();
  };
  const goOn = () => {
    const room = readyRoom();
    const line = startFlow(bot.threadId)?.line;
    if (room) {
      patchStartFlow(bot.threadId, { open: false });
      return enter(room);
    }
    const now = withAcceptedMessages([...since], read().acceptedSends[bot.threadId]);
    const sends = line === "build" || line === "phone" && handheld.has(line);
    const again = !(sends && saidMore(now)) && (startFlow(bot.threadId)?.sign === "stopped" || !access && !question && (!bot.busy || !turn.signal && rows.at(-1)?.role === "bot") && brokeOff(now));
    const retry = again && line === "build" ? turnRequest(now, now.at(-1)?.id) : undefined;
    if (retry?.answersCard && retry.text && !asksNames(now.find((row) => row.id === retry.answersCard)?.card)) {
      void goIn();
      return dispatch({ type: "editMessage", botId: bot.id, messageId: retry.id, text: retry.text });
    }
    const asksGoogle = (line === "friend" || line === "phone" && !handheld.has(line)) && !question && !working.current && (!access || startFlow(bot.threadId)?.sign === "browser");
    if (!asksGoogle && (line !== "duo" || working.current) && !again && (step || now.length)) void goIn();
    else if (line) start(line);
  };
  const point = () => {
    const frame = document.querySelector<HTMLElement>("[data-start-step]");
    if (frame && live.current) void window.ogb?.pointAt?.({ ...pointOnPreview(frame), threadId: bot.threadId });
  };
  const act = (id: StartLine, inside?: Promise<unknown>) => {
    if (id === "build") return;
    if (id === "model") return void window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "dial" } }));
    if (id === "point") return handheld.has("point") ? void window.dispatchEvent(new CustomEvent("orbit:pick-photo", { detail: { threadId: bot.threadId, ask: words.lines.photo.line, wanted: owner("point") } })) : point();
    const room = readyRoom();
    if (room) return enter(room);
    patchStartFlow(bot.threadId, { sign: undefined });
    if (id === "duo" || id === "friend" && !onThisPc()) {
      working.current = "group";
      setBusy(true);
      return void group(id === "duo", inside);
    }
    setTries((count) => count + 1);
    setAccess(id);
  };

  const begin = (id: StartLine | undefined, more: Partial<StartFlow>) => {
    presses.current++;
    setBusy(false);
    if (landed && id) landStart(bot.threadId, "yes");
    beginStartFlow(bot.threadId, id, { after, open: !landed && flow?.open, ...more });
  };
  const start = (id: StartLine, checked = false) => {
    if (!checked && (working.current === true && !pending.current || hidden)) return;
    setDevices(false);
    setAccess(undefined);
    if (!checked) trackButton(`start-${id}`, id, "ok");
    pending.current = cancelled.current = null;
    const first = noAiYet(read().instances);
    if (first) dispatch({ type: "error", message: null });
    if (!read().connected) return finish(t("chrome.connecting"));
    const fetches = id === "phone" && handheld.has("phone");
    if (id === "build" || id === "duo" || id === "point" || fetches || id === "model" && first) {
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
    begin(id, { model: modelOf(bot), room: (startFlow(bot.threadId)?.line === id && roomNow() || id === "friend" && friendRoom() || undefined)?.id });
    working.current = true;
    const asksInCard = !fetches && id === "phone" || id === "friend" && onThisPc();
    const inside = goIn(id, asksInCard ? () => act(id) : undefined);
    const failed = () => fail(id);
    if (id === "build" || fetches) {
      const names = startLanding(bot.threadId);
      const makeId = names === "no" ? IDEAS_ONLY + crypto.randomUUID() : appMakerId(names === "yes" ? "scan-" : phone ? "phone-" : "");
      const [text, sendId] = fetches ? [fetchLine[locale], fetchFileId()] : [makeLine[locale], makeId];
      patchStartFlow(bot.threadId, { sendId });
      return dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text, pasted: TAPPED, sendId, after: true, onAccepted: () => {
        if (sendId === makeId && names === "yes") landStart(bot.threadId, null);
        finish();
      }, onError: failed, onRejected: failed });
    }
    working.current = false;
    // The photo picker opens only right under the tap; the dial and the pointer wait for their card.
    if (id === "model" || id === "point" && !handheld.has("point")) void inside.then((arrived) => arrived && act(id));
    else if (!asksInCard) act(id, inside);
  };

  /** What stands in the message box goes out by itself, once an AI answers. */
  const write = (typed: Typed) => {
    if (engine === "ready") {
      setStep(undefined);
      patchStartFlow(bot.threadId, { sign: undefined });
      return void window.dispatchEvent(new CustomEvent("orbit:send-typed", { detail: { ...typed, threadId: bot.threadId } }));
    }
    finish();
    pending.current = typed;
    begin(undefined, { sign: "ai" });
    if (engine === "offline") void goIn("ai");
  };
  const press = flow?.press;
  useEffect(() => {
    if (!press) return;
    patchStartFlow(bot.threadId, { press: undefined });
    if (typeof press === "string") start(press);
    else write(press);
  }, [press]);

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
    if (!choice || (step === "ai" ? hidden || moving || engine !== "ready" || working.current !== true && away() : engine === "checking" && !hidden)) return;
    pending.current = null;
    if (hidden || !here()) return finish();
    if (choice === cancelled.current) {
      setStep(undefined);
      patchStartFlow(bot.threadId, { sign: undefined });
      return finish();
    }
    if (typeof choice === "string") start(choice, true);
    else write(choice);
  }, [engine, hidden, moving, trips]);

  const panel = access && (
    <LazyFallback.Provider value={null}>
      <StartAccess key={tries} bot={bot} kind={access} close={finish} left={away} onNoRelay={() => setDevices(true)} tell={(sign) => {
        if (sign === "phoneIn" && noAiYet(read().instances)) finish();
        patchStartFlow(bot.threadId, { sign });
      }} ready={() => {
        if (away()) return finish();
        if (access === "phone") setAccess("pair");
        else {
          setAccess(undefined);
          working.current = "group";
          setBusy(true);
          void group(false);
        }
      }} />
    </LazyFallback.Provider>
  );
  const line = flow && toldLine(flow, rows, phone);
  const at = question ? line : asks || landed ? undefined : step;
  const fetching = at === "phone" && handheld.has("phone");
  const starting = at === "build" && step === "build" && flow?.sign !== "stopped" && !question && !since.some((row) => row.role === "bot");
  const looking = starting && startLanding(bot.threadId) !== "no";
  const later = question && (question !== since[1] || at === "build" && !asksNames(question.card));
  const told = at && words.steps[fetching || at === "build" ? "fetch" : at === "point" && handheld.has("point") ? "photo" : at];
  const code = access && flow?.sign === "browser" ? t("settings.sync.waitingGoogle") : at === "phone" && !fetching && (flow?.sign === "scan" || flow?.sign === "expired" || flow?.sign === "phoneIn") ? flow.sign === "phoneIn" ? words.landed.pc : words.code[flow.sign] : undefined;
  const [title, ...more] = (question?.card?.subtitle ?? "").split("\n");
  /** Another AI is picked, the file came, the picture is sent: their card has nothing more to ask. */
  const over = at === "model" ? flow?.done.includes(at) : at === "phone" && line === "build" || since.some((row) => fetching ? row.role === "bot" : at === "point" && showsPicture(row));
  const standing = at && (question || starting || at !== "build" && !over);
  const { note, options: [yes] } = startQuestions[locale].names;
  return (
    <>
      {landed && (
        <StartStep on room={0} title={words.landed.title} note={note}>
          <div className="start-btns">
            <StartButton busy={busy} onClick={() => start("build")}>{yes}</StartButton>
            <StartButton quiet onClick={() => fresh && !flow ? landStart(bot.threadId, "no") : beginStartFlow(bot.threadId, undefined, { after, open: true })}>{words.menu}</StartButton>
          </div>
        </StartStep>
      )}
      {asks && flow && <StartSignIn bot={bot} words={words} glass={glass} on={!page} room={startRoom(flow)} focus={byKey.current} tell={(sign) => { if (!paired) patchStartFlow(bot.threadId, { sign }); }} onReady={moveTo} onCancel={(no) => { cancelled.current = no ? pending.current : null; }} />}
      {standing && told && (
        <StartStep
          key={later ? question.id : at}
          glass={later ? undefined : glass}
          on={!page}
          look={at === "phone" && !fetching ? "code" : undefined}
          room={START_LINES.indexOf(at)}
          title={question ? title : code ?? (starting ? signWords(looking ? "n_names" : "n_think", locale, bot.name) : told.title)}
          note={question ? more.join("\n") : code ? undefined : looking ? startQuestions[locale].names.note : told.note}
          focus={byKey.current}
        >
          {question ? <StartPicks options={question.card?.options ?? []} details={question.card?.details} onPick={(choice) => answer(question.id, choice)} />
            : told.go && !access && !(at === "phone" && flow?.sign === "phoneIn") && <div className="start-btns"><StartButton busy={busy} onClick={() => act(at)}>{roomStands && told.open || told.go}</StartButton></div>}
          {line === flow?.line && panel}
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
