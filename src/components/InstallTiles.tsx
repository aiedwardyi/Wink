import { useEffect, useRef, useState } from "react";
import pickerClip from "@/assets/install-tiles/picker.mp4";
import pickerLightClip from "@/assets/install-tiles/picker-light.mp4";
import botsClip from "@/assets/install-tiles/bots.mp4";
import botsLightClip from "@/assets/install-tiles/bots-light.mp4";
import codeClip from "@/assets/install-tiles/code.mp4";
import codeLightClip from "@/assets/install-tiles/code-light.mp4";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { reducedMotion } from "@/lib/phone-swipe";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { Still, useSeen } from "./WhatsNewCard";
import "./WhatsNewCard.css";

export const INSTALL_TILES: { title: MessageKey; clip: string; lightClip: string }[] = [
  { title: "engineConnect.tilePicker", clip: pickerClip, lightClip: pickerLightClip },
  { title: "engineConnect.tileBots", clip: botsClip, lightClip: botsLightClip },
  { title: "engineConnect.tileCode", clip: codeClip, lightClip: codeLightClip },
];

export default function InstallTiles({ closing = false, onShown, onClosed }: { closing?: boolean; onShown?: () => void; onClosed?: () => void }) {
  const { t } = useI18n();
  const light = LIGHT_SKIN_IDS.has(useSkin());
  const frame = useRef<HTMLDivElement>(null);
  const seen = useSeen(frame);
  const still = reducedMotion();
  const [shown, setShown] = useState(0);
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  useEffect(() => { onShown?.(); }, []);  useEffect(() => {
    videos.current.forEach((video, index) => {
      if (!video) return;
      if (index !== shown) {
        video.pause();
        return;
      }
      video.currentTime = 0;
      void video.play().catch(() => {});
    });
  }, [shown, seen, light]);
  return (
    <section data-install-tiles className="whats-new install-tiles animate-fade-in" data-closing={closing || undefined}
      onAnimationEnd={(event) => { if (closing && event.target === event.currentTarget) onClosed?.(); }}>
      <div className="whats-new-head">
        <h2>{t("engineConnect.tilesLabel")}</h2>
      </div>
      <div ref={frame} className="whats-new-frame install-tiles-frame">
        {seen && INSTALL_TILES.map((tile, index) => {
          const clip = light ? tile.lightClip : tile.clip;
          return (
            <div key={index} className="install-tiles-layer" data-shown={index === shown || undefined}>
              {still ? <Still src={clip} /> : (
                <video ref={(node) => { videos.current[index] = node; }} src={clip} muted playsInline preload="auto" disablePictureInPicture
                  onEnded={() => setShown((index + 1) % INSTALL_TILES.length)} />
              )}
            </div>
          );
        })}
      </div>
      <div className="install-tiles-foot">
        <p key={shown} className="whats-new-tile-title animate-fade-in">{t(INSTALL_TILES[shown].title)}</p>
        <div className="install-tiles-dots">
          {INSTALL_TILES.map((tile, index) => (
            <button key={index} type="button" aria-label={t(tile.title)} aria-current={index === shown} onClick={() => setShown(index)} />
          ))}
        </div>
      </div>
    </section>
  );
}
