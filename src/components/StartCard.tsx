import { useEffect, useRef, useState } from "react";
import { Import } from "lucide-react";

import { appMakerId, appMakerLine, duoLine } from "../../shared/start-cards";
import { needsChatSignIn, usageAccount } from "@/lib/accounts";
import { useCopyText } from "@/lib/clipboard";
import { TAPPED } from "@/lib/composer-attachments";
import { defaultModelSelection } from "@/lib/default-engine";
import { onThisPc } from "@/lib/devices-setup";
import { groupCreatePayload } from "@/lib/group-wizard";
import { makeGuestLink } from "@/lib/guest-link";
import { useI18n, type LocaleId } from "@/lib/i18n";
import { serverErrorText, serverWords } from "@/lib/server-error-text";
import { openFile } from "@/lib/open-file";
import { openGroupPeople } from "@/lib/show-pane";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { LazyFallback, lazyView } from "@/lib/stale-build";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { api, useStoreDispatch, useStoreRead, useStoreSelect, type Bot, type Group, type InstanceInfo } from "@/state/store";
import { ImportMemoryCard } from "./ImportMemoryCard";
import { FeatureTiles } from "./InstallTiles";

const StartAccess = lazyView(() => import("./StartAccess"));

const catalog = [
  {
    id: "build", seconds: 8,
    en: ["App maker", "Three ideas made for you", "Your bot looks at file names on your desktop and in Downloads, then builds the one you pick.", "Let's build", appMakerLine.en],
    ko: ["내 앱 만들기", "나에게 딱 맞는 앱 세 가지", "봇이 바탕 화면과 다운로드 폴더의 파일 이름을 보고 제안해요. 고르면 바로 만들어 줘요.", "만들어 봐요", appMakerLine.ko],
  },
  {
    id: "point", seconds: 9,
    en: ["Point & ask", "Ask about anything on your screen", "Hold Alt, right-click it and just ask.", "Try it"],
    ko: ["콕 찍어 묻기", "화면에 보이는 건 뭐든 물어봐요", "Alt를 누른 채 우클릭하고 물어보세요.", "해 볼게요"],
  },
  {
    id: "friend", seconds: 9,
    en: ["Multiplayer", "Bring a friend in with one link", "They chat, add files and watch you and your bots work.", "Copy my link"],
    ko: ["멀티플레이", "링크 하나로 친구를 불러요", "같이 대화하고, 나와 봇이 일하는 모습도 봐요.", "링크 복사"],
  },
  {
    id: "duo", seconds: 9,
    en: ["Bot duo", "Two bots, one job", "One builds a game, the other tries to break it.", "Start them"],
    ko: ["봇 듀오", "봇 둘이 한 팀", "한 봇이 게임을 만들고 다른 봇이 허점을 찾아요.", "시작해요"],
  },
  {
    id: "phone", seconds: 5.85,
    en: ["Mobile", "Your chats on your phone", "Scan one code and keep going from anywhere.", "Show the code"],
    ko: ["모바일", "휴대폰에서도 그대로", "코드 한 번만 스캔하면 어디서든 이어서 해요.", "코드 보여 줘요"],
  },
  {
    id: "model", seconds: 9.8,
    en: ["AI switcher", "Keep the chat, change the AI", "Claude, ChatGPT, Gemini, Grok or Muse, by list or dial.", "Pick mine"],
    ko: ["AI 바꾸기", "대화는 그대로, AI만 바꿔요", "Claude, ChatGPT, Gemini, Grok, Muse를 바로 바꿔요.", "골라 볼게요"],
  },
] as const;

type Id = typeof catalog[number]["id"];

const media = import.meta.glob<string>("../assets/start-cards/*.{mp4,webp}", { eager: true, import: "default" });

function sources(id: Id, locale: LocaleId, light: boolean) {
  const language = locale === "ko" ? "-ko" : "";
  const skin = light ? "-light" : "";
  const file = `../assets/start-cards/${id}` + (id === "model" ? "" : language) + (id === "build" || id === "duo" ? "" : skin);
  return { poster: media[file + ".webp"], clip: media[file + ".mp4"] };
}

export function startTiles(locale: LocaleId, light: boolean, windows: boolean, phone: boolean) {
  return catalog.filter(({ id }) => id === "point" ? windows && !phone : id !== "phone" || !phone).map((card) => {
    const [name, title, sub, action] = card[locale];
    return { id: card.id, seconds: card.seconds, name, title, sub, action, ...sources(card.id, locale, light) };
  });
}

export function startEngine(instances: InstanceInfo[], selection: Bot["modelSelection"]) {
  const pick = selection.instanceId ? selection : defaultModelSelection(instances);
  const engine = pick && usageAccount(instances, pick.instanceId);
  if (!engine || !pick) return !instances.length || instances.some((row) => row.snapshot.state === "checking") ? "checking" : "offline";
  if (engine.snapshot.state === "checking" || engine.loginState === "pending") return "checking";
  if (engine.snapshot.state !== "available") return "offline";
  return needsChatSignIn(engine, pick) ? "offline" : "ready";
}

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

type Props = { bot: Bot; hidden: boolean; onClose: () => void; offerImport: boolean; closeImport: () => void };

export function StartCard({ bot, hidden, onClose, offerImport, closeImport }: Props) {
  const { locale, t } = useI18n();
  const copyText = useCopyText();
  const light = LIGHT_SKIN_IDS.has(useSkin());
  const phone = !window.ogb && /Android|iPhone|iPod|iPad|Mobile/i.test(navigator.userAgent);
  const tiles = startTiles(locale, light, window.ogb?.platform === "win32", phone);
  const dispatch = useStoreDispatch();
  const read = useStoreRead();
  const [importing, setImporting] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState(false);
  const [access, setAccess] = useState<"friend" | "phone" | "pair">();
  const engine = useStoreSelect((state) => state.connected ? startEngine(state.instances, bot.modelSelection) : "disconnected");
  const pending = useRef<{ index: number; frame: HTMLElement } | null>(null);
  const working = useRef(false);
  const seen = useRef(false);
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
  const group = async (duo: boolean) => {
    try {
      const name = duo ? catalog[3][locale][0] : t("groupWizard.namePrefill");
      const body = { ...groupCreatePayload(name, [bot.id]), duo, locale };
      const result: { group: Group; scout?: string; lead?: string; game?: string; sendId?: string } = await api("/api/groups", { method: "POST", body: JSON.stringify(body) });
      const { group, scout, lead, game, sendId } = result;
      dispatch({ type: "groupPatched", group });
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

  const start = (index: number, frame: HTMLElement, checked = false) => {
    if (!checked && (working.current || hidden)) return;
    const { id } = tiles[index];
    setDevices(false);
    if (!checked) trackButton(`start-${id}`, id, "ok");
    const state = read();
    if (!state.connected) return finish(t("chrome.connecting"));
    if (id === "build" || id === "duo" || id === "point") {
      if (engine === "offline") return finish(t("groupWizard.noEngine"));
      if (engine === "checking") {
        working.current = true;
        setBusy(true);
        pending.current = { index, frame };
        return;
      }
    }
    if (id === "model") return void window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "styles" } }));
    if (id === "point") {
      if (!window.ogb?.pointAt) return finish(t("pointAsk.captureError"));
      if (checked) finish();
      return window.ogb.pointAt({ ...pointOnPreview(frame), threadId: bot.threadId });
    }
    working.current = true;
    setBusy(true);
    if (id === "build") {
      const done = () => finish();
      dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text: catalog[0][locale][4], pasted: TAPPED, sendId: appMakerId(), onAccepted: done, onError: done, onRejected: done });
    } else if (id === "duo" || id === "friend" && !onThisPc()) void group(id === "duo");
    else setAccess(id);
  };

  useEffect(() => {
    const choice = pending.current;
    if (!choice || engine === "checking" && !hidden) return;
    pending.current = null;
    if (hidden || !here()) return finish();
    start(choice.index, choice.frame, true);
  }, [engine, hidden]);

  const panel = access && (
    <LazyFallback.Provider value={null}>
      <StartAccess kind={access} bot={bot} close={finish} onNoRelay={() => setDevices(true)} ready={() => {
        if (!here()) return finish();
        if (access === "phone") setAccess("pair");
        else {
          setAccess(undefined);
          void group(false);
        }
      }} />
    </LazyFallback.Provider>
  );
  if (access === "pair") return panel;
  return (
    <>
      <FeatureTiles tiles={tiles} start={{
        busy,
        onSelect: (index) => trackFeature("startcard.choose", { kind: tiles[index].id }),
        onStart: start,
        onClose: () => {
          trackButton("start-close", "close", "ok");
          trackFeature("startcard.close");
          onClose();
        },
        importing,
        memory: importing !== undefined && (
          <ImportMemoryCard botId={bot.id} onClose={() => { setImporting(undefined); closeImport(); }} onFold={() => setImporting(false)} />
        ),
        footer: offerImport && (
          <button type="button" data-start-import className="start-import" onClick={() => {
            trackButton("start-import", "import", "ok");
            trackFeature("startcard.choose", { kind: "import" });
            setImporting(true);
          }}>
            <Import size={14} />{t("settings.section.aboutYou")}
          </button>
        ),
      }} />
      {devices && !importing && (
        <button type="button" className="start-import" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion" })}>
          {t("teamRoom.openPhoneAccess")}
        </button>
      )}
      {panel}
    </>
  );
}
