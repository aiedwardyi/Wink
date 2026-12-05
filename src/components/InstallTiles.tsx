import { useEffect, useRef, useState } from "react";
import phoneClip from "@/assets/install-tiles/phone.mp4";
import phoneLightClip from "@/assets/install-tiles/phone-light.mp4";
import phoneKoClip from "@/assets/install-tiles/phone-ko.mp4";
import phoneKoLightClip from "@/assets/install-tiles/phone-ko-light.mp4";
import pickerClip from "@/assets/install-tiles/picker.mp4";
import pickerLightClip from "@/assets/install-tiles/picker-light.mp4";
import pickerKoClip from "@/assets/install-tiles/picker-ko.mp4";
import pickerKoLightClip from "@/assets/install-tiles/picker-ko-light.mp4";
import botsClip from "@/assets/install-tiles/bots.mp4";
import botsLightClip from "@/assets/install-tiles/bots-light.mp4";
import botsKoClip from "@/assets/install-tiles/bots-ko.mp4";
import botsKoLightClip from "@/assets/install-tiles/bots-ko-light.mp4";
import codeClip from "@/assets/install-tiles/code.mp4";
import codeLightClip from "@/assets/install-tiles/code-light.mp4";
import codeKoClip from "@/assets/install-tiles/code-ko.mp4";
import codeKoLightClip from "@/assets/install-tiles/code-ko-light.mp4";
import { useI18n, type LocaleId, type MessageKey } from "@/lib/i18n";
import { reducedMotion } from "@/lib/phone-swipe";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { trackFeature } from "@/lib/usage-stats";
import { Still, useSeen } from "./WhatsNewCard";
import "./WhatsNewCard.css";

type Clip = Record<LocaleId, string>;

export const INSTALL_TILES: { title: MessageKey; clip: Clip; lightClip: Clip }[] = [
  { title: "engineConnect.tilePhone", clip: { en: phoneClip, ko: phoneKoClip }, lightClip: { en: phoneLightClip, ko: phoneKoLightClip } },
  { title: "engineConnect.tilePicker", clip: { en: pickerClip, ko: pickerKoClip }, lightClip: { en: pickerLightClip, ko: pickerKoLightClip } },
  { title: "engineConnect.tileBots", clip: { en: botsClip, ko: botsKoClip }, lightClip: { en: botsLightClip, ko: botsKoLightClip } },
  { title: "engineConnect.tileCode", clip: { en: codeClip, ko: codeKoClip }, lightClip: { en: codeLightClip, ko: codeKoLightClip } },
];

export default function InstallTiles() {
  const { t, locale } = useI18n();
  const light = LIGHT_SKIN_IDS.has(useSkin());
  const frame = useRef<HTMLDivElement>(null);
  const seen = useSeen(frame);
  const still = reducedMotion();
  const [shown, setShown] = useState(0);
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  useEffect(() => { trackFeature("installtile.open"); }, []);
  useEffect(() => {
    videos.current.forEach((video, index) => {
      if (!video) return;
      if (index !== shown) {
        video.pause();
        return;
      }
      video.currentTime = 0;
      void video.play().catch(() => {});
    });
  }, [shown, seen, light, locale]);
  return (
    <section data-install-tiles className="whats-new install-tiles">
      <div className="whats-new-head">
        <h2>{t("engineConnect.tilesLabel")}</h2>
      </div>
      <div ref={frame} className="whats-new-frame install-tiles-frame">
        {seen && INSTALL_TILES.map((tile, index) => {
          const clip = (light ? tile.lightClip : tile.clip)[locale];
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
