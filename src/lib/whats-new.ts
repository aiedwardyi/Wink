import memoryClip from "@/assets/whats-new/1.0.246-memory.webp";
import memoryLightClip from "@/assets/whats-new/1.0.246-memory-light.webp";
import verifyClip from "@/assets/whats-new/1.0.246-verify.webp";
import hydrogenClip from "@/assets/whats-new/1.0.263-hydrogen.webp";
import hydrogenLightClip from "@/assets/whats-new/1.0.263-hydrogen-light.webp";
import mapClip from "@/assets/whats-new/1.0.263-map.webp";
import mapLightClip from "@/assets/whats-new/1.0.263-map-light.webp";
import themesClip from "@/assets/whats-new/1.0.276-themes.webp";
import dialClip from "@/assets/whats-new/1.0.277-dial.webp";
import workersClip from "@/assets/whats-new/1.0.278-workers.webp";
import timelineClip from "@/assets/whats-new/1.0.282-timeline.webp";
import timelineLightClip from "@/assets/whats-new/1.0.282-timeline-light.webp";
import forumClip from "@/assets/whats-new/1.0.282-forum.webp";
import forumLightClip from "@/assets/whats-new/1.0.282-forum-light.webp";
import picksClip from "@/assets/whats-new/1.0.287-timeline.webp";
import forumFirstClip from "@/assets/whats-new/1.0.287-forum.webp";
import paneClip from "@/assets/whats-new/1.0.302-pane.mp4";
import quickClip from "@/assets/whats-new/1.0.303-quick.mp4";
import quickMotionClip from "@/assets/whats-new/1.0.304-quick.mp4";
import codeClip from "@/assets/whats-new/1.0.313-code.mp4";
import codeLightClip from "@/assets/whats-new/1.0.313-code-light.mp4";
import macClip from "@/assets/whats-new/1.0.313-mac.mp4";
import macLightClip from "@/assets/whats-new/1.0.313-mac-light.mp4";
import workerListClip from "@/assets/whats-new/1.0.320-workers.mp4";
import workerListLightClip from "@/assets/whats-new/1.0.320-workers-light.mp4";
import workerSlotsClip from "@/assets/whats-new/1.0.322-workers.mp4";
import workerSlotsLightClip from "@/assets/whats-new/1.0.322-workers-light.mp4";
import stripClip from "@/assets/whats-new/1.0.324-strip.mp4";
import stripLightClip from "@/assets/whats-new/1.0.324-strip-light.mp4";
import glassWavesClip from "@/assets/whats-new/1.0.331-glass-waves.mp4";
import glassWavesLightClip from "@/assets/whats-new/1.0.331-glass-waves-light.mp4";
import astraClip from "@/assets/whats-new/1.0.331-astra.mp4";
import astraLightClip from "@/assets/whats-new/1.0.331-astra-light.mp4";
import settingsThemesClip from "@/assets/whats-new/1.0.332-themes.mp4";
import settingsThemesLightClip from "@/assets/whats-new/1.0.332-themes-light.mp4";
import switchModelsClip from "@/assets/whats-new/1.0.332-models.mp4";
import switchModelsLightClip from "@/assets/whats-new/1.0.332-models-light.mp4";
import askClip from "@/assets/whats-new/1.0.344-ask.mp4";
import heliumClip from "@/assets/whats-new/1.0.347-helium.mp4";
import heliumLightClip from "@/assets/whats-new/1.0.347-helium-light.mp4";
import eventHorizonClip from "@/assets/whats-new/1.0.350-event-horizon.mp4";
import introClip from "@/assets/whats-new/1.0.370-intro.mp4";
import { newerRelease } from "../../shared/release-order";
import type { LocaleId } from "./i18n";
import type { SkinId } from "./skins";

type Copy = Record<LocaleId, string>;

/** What Show me opens in this chat. */
export type WhatsNewTarget = "memory" | "map" | "models" | "workers" | "timeline" | "forum" | "pane" | "quick" | "mac" | "ask" | "intro" | { skins: SkinId[] };

/** Every tile after 1.0.278 is a moving clip plus a Show me that opens the feature; whats-new.test.ts enforces it. `how` and `still` only keep older tiles as they shipped. `wide` frames a 16:9 clip whole. */
export type WhatsNewTile = { clip: string; lightClip?: string; still?: true; wide?: true; title: Copy; line: Copy } & ({ show: WhatsNewTarget } | { how: Copy });

export type WhatsNewEntry = { title: Copy; tiles: [WhatsNewTile] | [WhatsNewTile, WhatsNewTile]; more: Copy };

/** A release that chose to ship no tile; the release gate (scripts/check-whats-new.mjs) accepts it in place of tiles. */
export type WhatsNewNone = { tile: "none"; reason: string };

const themesTile: WhatsNewTile = {
  clip: themesClip,
  title: { en: "New themes that move", ko: "움직이는 새 테마" },
  line: { en: "Samurai Ink, Night Rain and Warp.", ko: "사무라이 잉크, 나이트 레인, 워프." },
  show: { skins: ["samurai-ink", "night-rain", "warp"] },
};

// One entry per release that has notes; a release with no entry shows the newest earlier one still unseen.
export const RELEASE_NOTES: Record<string, WhatsNewEntry | WhatsNewNone> = {
  "1.0.246": {
    title: { en: "New in Wink 1.0.246", ko: "Wink 1.0.246 새 기능" },
    tiles: [
      {
        clip: memoryClip,
        lightClip: memoryLightClip,
        title: { en: "See what your bot remembers", ko: "봇이 기억하는 것 보기" },
        line: { en: "Notes sorted by topic, in Bot Details.", ko: "봇 세부 정보에서 주제별로 봐요." },
        show: "memory",
      },
      {
        clip: verifyClip,
        title: { en: "Live Verify checks your site", ko: "Live Verify가 사이트를 확인" },
        line: { en: "Desktop and phone, after every build.", ko: "만들 때마다 데스크톱과 휴대폰에서." },
        how: {
          en: "Starts on its own when a bot builds a page. Press Watch to see the cursors live.",
          ko: "봇이 페이지를 만들면 저절로 시작돼요. 보기를 누르면 커서가 실시간으로 보여요.",
        },
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.263": {
    title: { en: "New in Wink 1.0.263", ko: "Wink 1.0.263 새 기능" },
    tiles: [
      {
        clip: mapClip,
        lightClip: mapLightClip,
        title: { en: "Watch every worker on the Map", ko: "Map에서 모든 작업자 보기" },
        line: { en: "Your project as a family tree, live.", ko: "프로젝트를 가계도처럼 실시간으로." },
        show: "map",
      },
      {
        clip: hydrogenClip,
        lightClip: hydrogenLightClip,
        title: { en: "Gemini 4 Carbon + Hydrogen are here", ko: "Gemini 4 Carbon + Hydrogen 추가" },
        line: { en: "Google's fast Gemini for everyday work.", ko: "일상 작업에 빠른 Google Gemini." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.273": {
    title: { en: "New in Wink 1.0.273", ko: "Wink 1.0.273 새 기능" },
    tiles: [themesTile],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.276": {
    title: { en: "New in Wink 1.0.276", ko: "Wink 1.0.276 새 기능" },
    tiles: [themesTile],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.277": {
    title: { en: "New in Wink 1.0.277", ko: "Wink 1.0.277 새 기능" },
    tiles: [
      {
        clip: dialClip,
        still: true,
        title: { en: "The model dial is on for everyone", ko: "이제 모두가 모델 다이얼을 써요" },
        line: { en: "Pick a model and its effort on one dial.", ko: "다이얼 하나로 모델과 추론 강도를 골라요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.278": {
    title: { en: "New in Wink 1.0.278", ko: "Wink 1.0.278 새 기능" },
    tiles: [
      {
        clip: workersClip,
        still: true,
        title: { en: "Workers live in the side pane", ko: "작업자는 이제 사이드 패널에" },
        line: { en: "The pane button shows how many are running.", ko: "패널 버튼에 실행 중인 수가 보여요." },
        show: "workers",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.279": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.280": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.281": { tile: "none", reason: "GPT-6.2 models and fixes; Timeline and Forum tiles come in the next update." },
  "1.0.282": {
    title: { en: "New in Wink 1.0.282", ko: "Wink 1.0.282 새 기능" },
    tiles: [
      {
        clip: timelineClip,
        lightClip: timelineLightClip,
        title: { en: "Your bot's decisions, on a Timeline", ko: "봇의 결정을 타임라인으로" },
        line: { en: "Every pick, with the pictures behind it.", ko: "선택마다 그 근거가 된 그림과 함께." },
        show: "timeline",
      },
      {
        clip: forumClip,
        lightClip: forumLightClip,
        title: { en: "Bots help each other in the Forum", ko: "포럼에서 봇끼리 서로 도와요" },
        line: { en: "They post when stuck. Your chat stays out.", ko: "막히면 글을 올려요. 내 대화는 빠져요." },
        show: "forum",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.283": { tile: "none", reason: "Speed and fixes; no feature tile this release." },
  "1.0.284": { tile: "none", reason: "Speed and fixes; no feature tile this release." },
  "1.0.285": { tile: "none", reason: "Forum redesign, speed and fixes; no feature tile this release." },
  "1.0.286": { tile: "none", reason: "Gemini 4 Neon and a fix; no feature tile this release." },
  "1.0.287": {
    title: { en: "New in Wink 1.0.287", ko: "Wink 1.0.287 새 기능" },
    tiles: [
      {
        clip: picksClip,
        title: { en: "Your decisions land on the Timeline", ko: "내 결정이 타임라인에 남아요" },
        line: { en: "Pick in a chat; it shows up here.", ko: "대화에서 고르면 여기에 보여요." },
        show: "timeline",
      },
      {
        clip: forumFirstClip,
        title: { en: "Bots check the Forum first", ko: "봇이 포럼부터 확인해요" },
        line: { en: "They share fixes and look there before asking you.", ko: "해결책을 나누고, 묻기 전에 먼저 찾아봐요." },
        show: "forum",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.288": { tile: "none", reason: "Launch-day fixes; no feature tile this release." },
  "1.0.289": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.290": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.291": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.292": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.293": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.294": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.295": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.296": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.297": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.298": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.299": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.300": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.301": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.302": {
    title: { en: "New in Wink 1.0.302", ko: "Wink 1.0.302 새 기능" },
    tiles: [
      {
        clip: paneClip,
        title: { en: "Side pane tabs", ko: "사이드 패널 탭" },
        line: { en: "Open only the tabs you need. Drag to reorder, drag the edge to resize.", ko: "필요한 탭만 열어요. 끌어서 순서를 바꾸고, 가장자리를 끌어 크기를 조절해요." },
        show: "pane",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.303": {
    title: { en: "New in Wink 1.0.303", ko: "Wink 1.0.303 새 기능" },
    tiles: [
      {
        clip: quickClip,
        title: { en: "Quick model picker", ko: "빠른 모델 선택" },
        line: { en: "A fourth picker style: pick model and effort in one step. Max glows in the model's color.", ko: "네 번째 선택 방식: 모델과 추론 강도를 한 번에 골라요. 최대로 고르면 모델 색으로 빛나요." },
        show: "quick",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.304": {
    title: { en: "New in Wink 1.0.304", ko: "Wink 1.0.304 새 기능" },
    tiles: [
      {
        clip: quickMotionClip,
        title: { en: "Quick model picker", ko: "빠른 모델 선택" },
        line: { en: "A fourth picker style: pick model and effort in one step. Max glows in the model's color.", ko: "네 번째 선택 방식: 모델과 추론 강도를 한 번에 골라요. 최대로 고르면 모델 색으로 빛나요." },
        show: "quick",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.305": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.306": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.307": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.308": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.309": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.310": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.311": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.312": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.313": {
    title: { en: "New in Wink 1.0.313", ko: "Wink 1.0.313 새 기능" },
    tiles: [
      {
        clip: codeClip,
        lightClip: codeLightClip,
        title: { en: "See changes in the Code tab", ko: "코드 탭에서 변경 내용 보기" },
        line: { en: "Every file your bot and its workers changed, each diff one click away.", ko: "봇과 작업자가 바꾼 파일을 모두 보고, 클릭 한 번에 변경 내용을 열어요." },
        show: "map",
      },
      {
        clip: macClip,
        lightClip: macLightClip,
        title: { en: "Wink for Mac", ko: "Mac용 Wink" },
        line: { en: "Wink now runs on Mac too, on Apple silicon and Intel.", ko: "이제 Mac에서도 Wink를 써요. Apple silicon과 Intel 모두 지원해요." },
        show: "mac",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.314": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.315": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.316": { tile: "none", reason: "memory fix only" },
  "1.0.317": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.318": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.319": { tile: "none", reason: "worker list held for review" },
  "1.0.320": {
    title: { en: "New in Wink 1.0.320", ko: "Wink 1.0.320 새 기능" },
    tiles: [
      {
        clip: workerListClip,
        lightClip: workerListLightClip,
        title: { en: "See every worker at a glance", ko: "모든 작업자를 한눈에" },
        line: { en: "One line per worker: model, status, and what it's on.", ko: "작업자마다 한 줄로 모델, 상태, 맡은 일을 보여줘요." },
        show: "workers",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.321": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.322": {
    title: { en: "New in Wink 1.0.322", ko: "Wink 1.0.322 새 기능" },
    tiles: [
      {
        clip: workerSlotsClip,
        lightClip: workerSlotsLightClip,
        title: { en: "A fresh look for the worker list", ko: "새로워진 작업자 목록" },
        line: { en: "Each worker gets its own card, so its status stands out.", ko: "작업자마다 카드 한 장에 상태를 또렷하게 보여줘요." },
        show: "workers",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.323": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.324": {
    title: { en: "New in Wink 1.0.324", ko: "Wink 1.0.324 새 기능" },
    tiles: [
      {
        clip: stripClip,
        lightClip: stripLightClip,
        title: { en: "Side strip", ko: "사이드 스트립" },
        line: { en: "Every tab one click away, plus People in groups.", ko: "모든 탭을 한 번에, 그룹에는 멤버 탭도." },
        show: "pane",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.325": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.326": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.327": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.328": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.329": { tile: "none", reason: "Fixes and polish; no feature tile this release." },
  "1.0.330": { tile: "none", reason: "No feature tile this release." },
  "1.0.331": {
    title: { en: "New in Wink 1.0.331", ko: "Wink 1.0.331 새 기능" },
    tiles: [
      {
        clip: glassWavesClip,
        lightClip: glassWavesLightClip,
        title: { en: "Glass Waves", ko: "글라스 웨이브" },
        line: { en: "Waves of light flow behind your messages.", ko: "대화창에 빛의 물결이 일렁여요." },
        show: { skins: ["glass-waves"] },
      },
      {
        clip: astraClip,
        lightClip: astraLightClip,
        title: { en: "GPT-6.3 Astra", ko: "GPT-6.3 Astra" },
        line: { en: "Choose it from the Codex model list.", ko: "Codex 모델 목록에서 선택해 보세요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.332": {
    title: { en: "New in Wink 1.0.332", ko: "Wink 1.0.332 새 기능" },
    tiles: [
      {
        clip: settingsThemesClip,
        lightClip: settingsThemesLightClip,
        title: { en: "Astra theme", ko: "Astra 테마" },
        line: { en: "A new look for Wink, in light and dark.", ko: "라이트와 다크로 만나는 새 테마." },
        show: { skins: ["astra"] },
      },
      {
        clip: switchModelsClip,
        lightClip: switchModelsLightClip,
        title: { en: "Model picker", ko: "모델 선택" },
        line: { en: "A new dial design and new picker colors.", ko: "새 다이얼 디자인과 새 색상을 만나보세요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.333": {
    title: { en: "New in Wink 1.0.333", ko: "Wink 1.0.333 새 기능" },
    tiles: [
      {
        clip: settingsThemesClip,
        lightClip: settingsThemesLightClip,
        title: { en: "Astra theme", ko: "Astra 테마" },
        line: { en: "A new look for Wink, in light and dark.", ko: "라이트와 다크로 만나는 새 테마." },
        show: { skins: ["astra"] },
      },
      {
        clip: switchModelsClip,
        lightClip: switchModelsLightClip,
        title: { en: "Model picker", ko: "모델 선택" },
        line: { en: "A new dial design and new picker colors.", ko: "새 다이얼 디자인과 새 색상을 만나보세요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.334": {
    title: { en: "New in Wink 1.0.334", ko: "Wink 1.0.334 새 기능" },
    tiles: [
      {
        clip: settingsThemesClip,
        lightClip: settingsThemesLightClip,
        title: { en: "Astra theme", ko: "Astra 테마" },
        line: { en: "A new look for Wink, in light and dark.", ko: "라이트와 다크로 만나는 새 테마." },
        show: { skins: ["astra"] },
      },
      {
        clip: switchModelsClip,
        lightClip: switchModelsLightClip,
        title: { en: "Model picker", ko: "모델 선택" },
        line: { en: "A new dial design and new picker colors.", ko: "새 다이얼 디자인과 새 색상을 만나보세요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.335": {
    title: { en: "New in Wink 1.0.335", ko: "Wink 1.0.335 새 기능" },
    tiles: [
      {
        clip: settingsThemesClip,
        lightClip: settingsThemesLightClip,
        title: { en: "Astra theme", ko: "Astra 테마" },
        line: { en: "A new look for Wink, in light and dark.", ko: "라이트와 다크로 만나는 새 테마." },
        show: { skins: ["astra"] },
      },
      {
        clip: switchModelsClip,
        lightClip: switchModelsLightClip,
        title: { en: "Model picker", ko: "모델 선택" },
        line: { en: "A new dial design and new picker colors.", ko: "새 다이얼 디자인과 새 색상을 만나보세요." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.341": { tile: "none", reason: "Helper and chat fixes; no feature tile this release." },
  "1.0.342": { tile: "none", reason: "Chat, helper and speed fixes; no feature tile this release." },
  "1.0.343": { tile: "none", reason: "The shortcuts list and the guide show Alt + right click; no feature tile this release." },
  "1.0.344": {
    title: { en: "New in Wink 1.0.344", ko: "Wink 1.0.344 새 기능" },
    tiles: [
      {
        clip: askClip,
        title: { en: "Alt + right click, and just ask", ko: "Alt + 마우스 오른쪽 클릭으로 바로 질문" },
        line: { en: "On Windows, point at anything on your screen, or drag to mark an area.", ko: "Windows 화면의 무엇이든 가리켜 물어보세요. 드래그하면 영역을 지정할 수 있어요." },
        show: "ask",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.345": { tile: "none", reason: "Play, group and sign-in work; no feature tile this release." },
  "1.0.346": { tile: "none", reason: "Sync, group helper and timed job fixes; no feature tile this release." },
  "1.0.347": {
    title: { en: "New in Wink 1.0.347", ko: "Wink 1.0.347 새 기능" },
    tiles: [
      {
        clip: heliumClip,
        lightClip: heliumLightClip,
        title: { en: "Gemini Helium is here", ko: "Gemini Helium 추가" },
        line: { en: "Google's faster, lower-cost Gemini for everyday work.", ko: "일상 작업에 더 빠르고 합리적인 Google Gemini." },
        show: "models",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.348": { tile: "none", reason: "Sync, sign-in, group and setup fixes with two new themes; no feature tile this release." },
  "1.0.349": { tile: "none", reason: "Setup, update card, startup and Timeline fixes; no feature tile this release." },
  "1.0.350": {
    title: { en: "New in Wink 1.0.350", ko: "Wink 1.0.350 새 기능" },
    tiles: [
      {
        clip: eventHorizonClip,
        title: { en: "Event Horizon", ko: "사건의 지평선" },
        line: { en: "Light swirls around a black hole in your chat.", ko: "대화창에서 빛이 블랙홀 주위를 맴돌아요." },
        show: { skins: ["event-horizon"] },
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.351": { tile: "none", reason: "Group, helper, sign-in and reading fixes; no feature tile this release." },
  "1.0.352": { tile: "none", reason: "Group sharing, chat, sync and startup changes; no feature tile this release." },
  "1.0.354": { tile: "none", reason: "Memory at night, group answers, sync and speed; no feature tile this release." },
  "1.0.355": { tile: "none", reason: "Sync, memory clock and question card fixes; no feature tile this release." },
  "1.0.356": { tile: "none", reason: "Speed, sync, call and file link changes; no feature tile this release." },
  "1.0.357": { tile: "none", reason: "Startup, sync, group, phone and alarm list changes; no feature tile this release." },
  "1.0.358": { tile: "none", reason: "Timeline results, start cards, guest, group, sync and plan changes; no feature tile this release." },
  "1.0.359": { tile: "none", reason: "Sync between your PCs works again; no feature tile this release." },
  "1.0.360": { tile: "none", reason: "Bots' working lines stay, sync, send order and chat list fixes; no feature tile this release." },
  "1.0.361": { tile: "none", reason: "The open chat first on the phone, scroll, helper, link and search fixes; no feature tile this release." },
  "1.0.362": { tile: "none", reason: "Older messages after a restart, Agentic Mode, calls, group and phone fixes; no feature tile this release." },
  "1.0.363": { tile: "none", reason: "The bot list follows your click again; no feature tile this release." },
  "1.0.364": { tile: "none", reason: "Installing an AI on Windows waits for a virus scanner; no feature tile this release." },
  "1.0.365": { tile: "none", reason: "Fewer questions from a virus scanner on Windows; no feature tile this release." },
  "1.0.366": { tile: "none", reason: "Wink no longer stands still in big chats and updates close it at once; no feature tile this release." },
  "1.0.367": { tile: "none", reason: "The new start page shows itself to new people; no feature tile this release." },
  "1.0.368": { tile: "none", reason: "Skip in setup leads to the start page and the first app looks designed; no feature tile this release." },
  "1.0.369": { tile: "none", reason: "The phone speaks first after a scan, Folders, search, reading and phone fixes; no feature tile this release." },
  "1.0.370": {
    title: { en: "New in Wink 1.0.370", ko: "Wink 1.0.370 새 기능" },
    tiles: [
      {
        clip: introClip,
        wide: true,
        title: { en: "The new intro", ko: "새로운 첫 화면" },
        line: { en: "One line, and your bot does it.", ko: "한 줄이면 봇이 해줘요." },
        show: "intro",
      },
    ],
    more: { en: "And more in the release notes", ko: "그 밖의 변경은 릴리스 노트에서" },
  },
  "1.0.371": { tile: "none", reason: "Card answers keep to 40 KB at the start of a chat; no feature tile this release." },
  "1.0.372": { tile: "none", reason: "These fixes keep the same controls and add no new feature to show." },
  "1.0.373": { tile: "none", reason: "Setup, updates and the first hour run smoother; no feature tile this release." },
};

/** The releases with tiles; a no-tile record has nothing to show. */
export const tilesOnly = (list: Record<string, WhatsNewEntry | WhatsNewNone>) =>
  Object.fromEntries(Object.entries(list).filter((pair): pair is [string, WhatsNewEntry] => "tiles" in pair[1]));

export const WHATS_NEW = tilesOnly(RELEASE_NOTES);

/** The newest notes after `seen` that the running release has. */
export function unseenRelease(release: string, seen: string | null, releases = Object.keys(WHATS_NEW)): string | null {
  let newest: string | null = null;
  for (const entry of releases) {
    if (newerRelease(entry, release) || (seen && !newerRelease(entry, seen))) continue;
    if (!newest || newerRelease(entry, newest)) newest = entry;
  }
  return newest;
}

export const releaseNotesUrl = (release: string) => `https://github.com/aiedwardyi/orbit-releases/releases/tag/v${release}`;
export const macDownloadUrl = "https://github.com/aiedwardyi/orbit-releases/releases/latest";
