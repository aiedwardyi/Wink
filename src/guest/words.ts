import { VISITOR_READERS } from "../../shared/visitor-words";
import { VISITOR_NAME_MAX } from "../../shared/visitors";
import type { Wait } from "./door";
import { keep, read } from "./seat";

const en = {
  title: "You're invited to a group in Wink",
  language: "Language",
  invited: "{host} invited you to",
  yourName: "Your name",
  join: "Join",
  joining: "Joining",
  quiet: "Nothing to install. You see everything written since this link was created.",
  nameTaken: "This name is taken here. Try \"{name}\".",
  nameBad: "Use letters or numbers. Leave out parentheses, slashes, emoji and symbols like @ : * # _.",
  halfLink: "This invitation link looks incomplete or incorrect. Open it again from the original message.",
  reach: "Opening the group",
  you: "you",
  guest: "guest",
  ais: "{n} AIs",
  ai: "1 AI",
  more: "+{n}",
  light: "Light",
  dark: "Dark",
  menu: "Menu",
  leave: "Leave",
  leaveAsk: "Leave this group?",
  leaveFailed: "That did not get through. Tap Leave again.",
  stay: "Stay",
  about: "What is Wink?",
  chat: "Messages",
  pane: "Side pane",
  media: "Media",
  photos: "Photos",
  files: "Files",
  plan: "Plan",
  maximize: "Maximize",
  restore: "Restore",
  resize: "Resize side pane",
  closeTab: "Close {name}",
  previewUnavailable: "Preview unavailable",
  preparing: "Preparing preview",
  updated: "Updated {time}",
  empty: "You've joined the group, {me}. New messages will appear here.",
  start: "You see everything written since this link was created.",
  writing: "{names} is writing",
  writingMany: "{names} are writing",
  and: " and ",
  today: "Today",
  yesterday: "Yesterday",
  latest: "Latest",
  fresh: "New messages",
  box: "Write to everyone here",
  react: "React",
  attach: "Add a photo, video, sound or PDF",
  send: "Send",
  under: `The AIs answer only the team. ${VISITOR_READERS.en.guest}`,
  drop: "Drop photos, videos, sound or a PDF here",
  remove: "Remove {name}",
  sending: "Sending",
  waiting: "Goes out when you are connected",
  waitingFile: "Goes out when you are connected. Keep this page open.",
  failed: "Not sent. Tap to try again.",
  discard: "Delete",
  tooBig: "{name} is over {max} MB.",
  wrongType: "Send a JPG, PNG, GIF, WebP or PDF file, a video or a sound.",
  tooMany: "Up to 10 files at once.",
  tooLong: "That is too long for one message.",
  lost: "Not sent: {names}. Please attach it again.",
  busy: "We'll try sending this again shortly.",
  play: "Play {name}",
  playFailed: "It did not start. Tap again.",
  download: "Download {name}",
  downloadFailed: "The download did not start. Tap again.",
  fileGone: "File deleted",
  picture: "Picture {name}",
  pictureFailed: "Picture did not load. Tap to try again.",
  close: "Close",
  planProgress: "{done} of {total} done",
  planStep: "Step {at}/{total}",
  planPile: "{n} done",
  planAllDone: "All done",
  planNow: "Working now",
  planNext: "Next",
  planDone: "Done",
  save: "Save",
  copy: "Copy",
  copied: "Copied",
  connecting: "Connecting again",
  crowded: "Too many at once right now. This goes on by itself in a moment.",
  offline: "You are offline. This goes on by itself when you are connected again.",
  away: "{host}'s PC is not answering. It may be asleep or off. This page comes back by itself.",
  awayNobody: "The PC behind this link is not answering. It may be asleep or off. This page comes back by itself.",
  relayAway: "Wink cannot be reached right now. This page tries again by itself.",
  ended: "This link has ended. Ask {host} for a new one.",
  endedNobody: "This link has ended. Ask for a new one.",
  switchedOff: "Wink turned this link off. Ask the person who sent it to you.",
  left: "You left the group. If the link is still open, it brings you back.",
  back: "Join again",
  wink: "Wink is the app where your team and your AIs work in one chat.",
  see: "See getwink.dev",
};

type Words = typeof en;

const ko: Words = {
  title: "Wink 그룹에 초대받았어요",
  language: "언어",
  invited: "{host}님이 초대했어요",
  yourName: "이름",
  join: "들어가기",
  joining: "들어가는 중",
  quiet: "설치할 것 없어요. 링크를 만든 뒤에 올라온 메시지부터 볼 수 있어요.",
  nameTaken: "이미 있는 이름이에요. 예: {name}",
  nameBad: "글자나 숫자를 입력해 주세요. 괄호, 슬래시, 이모지와 @ : * # _ 같은 기호는 빼 주세요.",
  halfLink: "초대 링크가 잘못됐거나 일부가 빠졌어요. 받은 메시지에서 링크를 다시 눌러 주세요.",
  reach: "그룹을 여는 중",
  you: "나",
  guest: "손님",
  ais: "AI {n}",
  ai: "AI 1",
  more: "+{n}",
  light: "밝게",
  dark: "어둡게",
  menu: "메뉴",
  leave: "나가기",
  leaveAsk: "이 그룹에서 나갈까요?",
  leaveFailed: "전달되지 않았어요. 나가기를 다시 눌러 주세요.",
  stay: "머물기",
  about: "Wink가 뭐예요?",
  chat: "대화",
  pane: "사이드 패널",
  media: "미디어",
  photos: "사진",
  files: "파일",
  plan: "계획",
  maximize: "크게 보기",
  restore: "원래 크기",
  resize: "사이드 패널 크기 조절",
  closeTab: "{name} 닫기",
  previewUnavailable: "미리 보기를 사용할 수 없어요",
  preparing: "미리 보기를 준비하고 있어요",
  updated: "{time} 업데이트",
  empty: "{me}님, 그룹에 들어오셨어요. 새 메시지는 여기에 보여요.",
  start: "링크를 만든 뒤에 올라온 메시지부터 볼 수 있어요.",
  writing: "{names} 쓰는 중",
  writingMany: "{names} 쓰는 중",
  and: ", ",
  today: "오늘",
  yesterday: "어제",
  latest: "맨 아래로",
  fresh: "새 글",
  box: "모두에게 메시지 쓰기",
  react: "반응 남기기",
  attach: "사진, 동영상, 소리, PDF 넣기",
  send: "보내기",
  under: `AI는 팀에게만 답해요. ${VISITOR_READERS.ko.guest}`,
  drop: "사진, 동영상, 소리, PDF를 여기에 놓으세요",
  remove: "{name} 빼기",
  sending: "보내는 중",
  waiting: "연결되면 보낼게요",
  waitingFile: "연결되면 보낼게요. 이 페이지를 열어 두세요.",
  failed: "못 보냈어요. 눌러서 다시 보내기",
  discard: "지우기",
  tooBig: "{name}: {max}MB가 넘어요.",
  wrongType: "JPG, PNG, GIF, WebP 형식의 사진이나 PDF, 동영상, 소리 파일을 보낼 수 있어요.",
  tooMany: "한 번에 10개까지 보낼 수 있어요.",
  tooLong: "한 번에 보내기에는 너무 길어요.",
  lost: "못 보낸 파일: {names}. 다시 넣어 주세요.",
  busy: "잠시 후 자동으로 다시 보낼게요.",
  play: "{name} 재생",
  playFailed: "재생되지 않았어요. 다시 눌러 주세요.",
  download: "{name} 내려받기",
  downloadFailed: "내려받기가 시작되지 않았어요. 다시 눌러 주세요.",
  fileGone: "지운 파일",
  picture: "사진 {name}",
  pictureFailed: "사진을 못 불러왔어요. 눌러서 다시 보기",
  close: "닫기",
  planProgress: "{total}개 중 {done}개 완료",
  planStep: "{at}/{total}단계",
  planPile: "{n}개 완료",
  planAllDone: "모두 완료",
  planNow: "작업 중",
  planNext: "다음 작업",
  planDone: "완료",
  save: "저장",
  copy: "복사",
  copied: "복사했어요",
  connecting: "다시 연결하는 중",
  crowded: "지금 접속이 많아요. 잠시 뒤에 저절로 이어져요.",
  offline: "인터넷이 끊겼어요. 연결되면 저절로 이어져요.",
  away: "{host}님의 PC가 응답하지 않아요. 꺼졌거나 잠들었을 수 있어요. 켜지면 저절로 이어져요.",
  awayNobody: "이 링크를 만든 PC가 응답하지 않아요. 꺼졌거나 잠들었을 수 있어요. 켜지면 저절로 이어져요.",
  relayAway: "지금 Wink에 연결할 수 없어요. 저절로 다시 연결할게요.",
  ended: "끝난 링크예요. {host}님에게 새 링크를 받아 주세요.",
  endedNobody: "끝난 링크예요. 새 링크를 받아 주세요.",
  switchedOff: "Wink가 이 링크를 껐어요. 보낸 분에게 확인해 주세요.",
  left: "그룹에서 나왔어요. 링크가 아직 열려 있으면 다시 들어올 수 있어요.",
  back: "다시 들어가기",
  wink: "Wink는 우리 팀과 AI가 한 채팅방에서 함께 일하는 앱이에요.",
  see: "getwink.dev 보기",
};

export type WordKey = keyof Words;
export const catalogs = { en, ko };
export type Language = keyof typeof catalogs;

const LANGUAGE = "wink-guest-language";
const watching = new Set<() => void>();
const browsers: Language = /^ko\b/i.test(globalThis.navigator?.languages?.[0] ?? "") ? "ko" : "en";
const picked = read(LANGUAGE);

/** A pick changes this and WINK_SITE, so read them while drawing. */
export let locale: Language = picked === "en" || picked === "ko" ? picked : browsers;

/** The site's visit counter sorts by utm_source; the link itself sends no referrer. */
const site = () => `https://getwink.dev/?${locale === "ko" ? "lang=ko&" : ""}utm_source=guest-link`;
export let WINK_SITE = site();

export function onLanguage(turned: () => void): () => void {
  watching.add(turned);
  return () => void watching.delete(turned);
}

export function pickLanguage(language: Language): void {
  keep(LANGUAGE, language);
  locale = language;
  WINK_SITE = site();
  document.documentElement.lang = language;
  for (const turned of watching) turned();
}

/** Times in the page's language. In English they keep the habits of a browser that is not Korean. */
export function times(options: Intl.DateTimeFormatOptions) {
  const made: Partial<Record<Language, Intl.DateTimeFormat>> = {};
  const tag = () => (locale === "ko" ? "ko-KR" : browsers === "ko" ? "en-US" : navigator.language);
  return { format: (at: number) => (made[locale] ??= new Intl.DateTimeFormat(tag(), options)).format(at) };
}

export function say(key: WordKey, values: Record<string, string | number> = {}): string {
  return catalogs[locale][key].replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

/** A name near a taken one: never longer than the field takes, never half a letter. */
export function otherName(name: string): string {
  const [, base, number] = /^(.*\S) (\d{1,2})$/.exec(name) ?? ["", name, "1"];
  const end = ` ${Number(number) + 1}`;
  let kept = "";
  for (const { segment } of new Intl.Segmenter().segment(base!)) {
    if ((kept + segment + end).length > VISITOR_NAME_MAX) break;
    kept += segment;
  }
  return kept.trimEnd() + end;
}

/** What stands there while nothing comes back. */
export function waitWords(why: Wait | "connecting", host?: string): string {
  switch (why) {
    case "busy": return say("crowded");
    case "away": return host ? say("away", { host }) : say("awayNobody");
    default: return say(why);
  }
}
