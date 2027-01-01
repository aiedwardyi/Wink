import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { CARD_BUTTON } from "@/lib/button-style";
import { useI18n, type LocaleId } from "@/lib/i18n";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { FORUM_SELECTION } from "@/lib/board";
import { showMap, showPane, showTimeline, showWorkers } from "@/lib/show-pane";
import { onStartPhone, patchStartFlow, pressStart, setStartLight, startFlow, type StartLine } from "@/lib/start-flow";
import { WHATS_NEW, macDownloadUrl, releaseNotesUrl, type WhatsNewTarget, type WhatsNewTile } from "@/lib/whats-new";
import { trackFeature, trackScreen } from "@/lib/usage-stats";
import { useStore } from "@/state/store";
import { isVideo, Still, useClipMotion, useSeen } from "./ClipPreview";
import { StartPage } from "./StartPage";
import { startWords } from "./start-words";
import { useStartGlass } from "./use-start-glass";
import { useWaveCovered } from "./use-wave-ready";
import "./WhatsNewCard.css";

function Tile({ tile, locale, onShow }: { tile: WhatsNewTile; locale: LocaleId; onShow: (target: WhatsNewTarget) => void }) {
  const { t } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const seen = useSeen(frame);
  const still = useClipMotion() !== "play";
  const clip = (LIGHT_SKIN_IDS.has(useSkin()) && tile.lightClip) || tile.clip;
  const [how, setHow] = useState(false);
  // The question box and its shortcut rows are in the Windows app alone.
  const opens = !("show" in tile) || tile.show !== "ask" || window.ogb?.platform === "win32";
  return (
    <div className="whats-new-tile">
      <div ref={frame} className="whats-new-frame" data-wide={tile.wide}>
        {seen && (still ? <Still src={clip} /> : isVideo(clip) ? <video src={clip} autoPlay muted loop playsInline disablePictureInPicture /> : <img src={clip} alt="" draggable={false} />)}
      </div>
      <div className="whats-new-tile-title">{tile.title[locale]}</div>
      <div key={String(how)} className="whats-new-line">{how && "how" in tile ? tile.how[locale] : tile.line[locale]}</div>
      {opens && (
        <button type="button" className={`${CARD_BUTTON} whats-new-show`} aria-expanded={"how" in tile ? how : undefined} onClick={() => ("how" in tile ? setHow((value) => !value) : onShow(tile.show))}>
          {t("whatsNew.showMe")}
        </button>
      )}
    </div>
  );
}

/** The start page over this chat, also for whoever closed it. Nothing is kept until a line is pressed. */
function Intro({ thread, log, onClose, onStart }: { thread: string; log: Element; onClose: () => void; onStart: (line: StartLine) => void }) {
  const { locale } = useI18n();
  const handheld = useMemo(() => new Set<StartLine>(onStartPhone() ? ["phone", "point"] : window.ogb?.platform === "win32" ? [] : ["point"]), []);
  const glass = useStartGlass(locale, handheld);
  const covered = useWaveCovered(true);
  useEffect(() => {
    setStartLight(thread, "0.25");
    return () => setStartLight(thread, undefined);
  }, [thread]);
  return createPortal(
    <div data-start-row data-one-press="" className="contents">
      <StartPage glass={glass} words={startWords(locale)} leaving={false} handheld={handheld} covered={covered} busy={false} day={null} footer={null} memory={null} importing={false} onShow={() => {}} onStart={onStart} onClose={onClose} />
    </div>,
    log,
  );
}

/** A release's notes. */
export default function WhatsNewCard({ release, closing, onClose }: { release: string; closing: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const { state, dispatch } = useStore();
  const entry = WHATS_NEW[release];
  const card = useRef<HTMLElement>(null);
  const visible = useSeen(card);
  const shown = Boolean(entry);
  const thread = state.bots.find((bot) => bot.id === state.selectedId)?.threadId;
  const [intro, setIntro] = useState<Element | null>(null);
  useEffect(() => { if (shown) trackScreen("whats-new"); }, [release, shown]);
  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      // a side pane the tour opened takes this Escape, and the card stays for the next tile
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !document.querySelector(".show-pane:not([data-closing])")) intro ? setIntro(null) : onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, visible, intro]);
  if (!entry) return null;
  const title = entry.title[locale];
  return (
    <div className="whats-new-dock">
      <section ref={card} className="whats-new" aria-label={title} data-closing={closing || undefined}>
        <div className="whats-new-head">
          <h2>{title}</h2>
          <button type="button" className="whats-new-x" aria-label={t("whatsNew.close")} title={t("whatsNew.close")} onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div className="whats-new-tiles">
          {entry.tiles.map((tile) => (
            <Tile
              key={tile.title.en}
              tile={tile}
              locale={locale}
              onShow={(target) => {
                trackFeature("whatsnew.open");
                if (target === "memory") dispatch({ type: "toggleSettings", open: true, memory: { line: "" } });
                else if (target === "map") {
                  if (thread) showMap(thread);
                } else if (target === "workers") {
                  if (thread) showWorkers(thread);
                } else if (target === "timeline") {
                  if (thread) showTimeline(thread);
                } else if (target === "pane") {
                  if (thread) showPane(thread);
                } else if (target === "forum") dispatch({ type: "select", id: FORUM_SELECTION, reveal: true });
                else if (target === "intro") {
                  // A chat with a started line has the six with their ticks already.
                  if (thread && startFlow(thread)) patchStartFlow(thread, { open: true });
                  else setIntro(card.current!.closest('[role="log"]'));
                } else if (target === "models") window.dispatchEvent(new Event("orbit:open-model-picker"));
                else if (target === "quick") window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "quick" } }));
                else if (target === "mac") window.open(macDownloadUrl, "_blank", "noopener,noreferrer");
                else if (target === "ask") dispatch({ type: "toggleAppSettings", open: true, section: "shortcuts", shortcut: "shortcuts.pointAsk" });
                else dispatch({ type: "toggleAppSettings", open: true, section: "themes", skins: target.skins });
              }}
            />
          ))}
        </div>
        <div className="whats-new-foot">
          <a href={releaseNotesUrl(release)} target="_blank" rel="noreferrer">{entry.more[locale]}</a>
          <button type="button" className={`${CARD_BUTTON} whats-new-done`} onClick={onClose}>{t("whatsNew.gotIt")}</button>
        </div>
      </section>
      {intro && thread && <Intro thread={thread} log={intro} onClose={() => setIntro(null)} onStart={(line) => { setIntro(null); onClose(); pressStart(thread, line); }} />}
    </div>
  );
}