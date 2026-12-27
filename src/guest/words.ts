import { VISITOR_READERS } from "../../shared/visitor-words";
import { VISITOR_NAME_MAX } from "../../shared/visitors";
import type { Wait } from "./door";

const en = {
  invited: "{host} invited you to",
  yourName: "Your name",
  join: "Join",
  joining: "Joining",
  quiet: "Nothing to install. You see everything written since this link was created.",
  nameTaken: "This name is taken here. Try \"{name}\".",
  nameBad: "This name can't be used here.",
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
  attach: "Add a photo or PDF",
  send: "Send",
  under: `The AIs answer only the team. ${VISITOR_READERS.en.guest}`,
  drop: "Drop photos or a PDF here",
  remove: "Remove {name}",
  sending: "Sending",
  waiting: "Goes out when you are connected",
  waitingFile: "Goes out when you are connected. Keep this page open.",
  failed: "Not sent. Tap to try again.",
  discard: "Delete",
  tooBig: "{name} is over 25 MB.",
  wrongType: "Send a JPG, PNG, GIF, WebP or PDF file.",
  tooMany: "Up to 10 files at once.",
  tooLong: "That is too long for one message.",
  lost: "Not sent: {names}. Please attach it again.",
  busy: "We'll try sending this again shortly.",
  download: "Download {name}",
  downloadFailed: "The download did not start. Tap again.",
  fileGone: "File deleted",
  picture: "Picture {name}",
  pictureFailed: "Picture did not load. Tap to try again.",
  close: "Close",
  save: "Save",
  copy: "Copy",
  copied: "Copied",
  connecting: "Connecting again",
  crowded: "Too many at once right now. This goes on by itself in a moment.",
  offline: "You are offline. This goes on by itself when you are connected again.",
  away: "{host}'s PC is not answering. It may be asleep or off. This page comes back by itself.",
  awayNobody: "The PC behind this link is not answering. It may be asleep or off. This page comes back by itself.",
  ended: "This link has ended. Ask {host} for a new one.",
  endedNobody: "This link has ended. Ask for a new one.",
  left: "You left the group. If the link is still open, it brings you back.",
  back: "Join again",
  wink: "Wink is the app where your team and your AIs work in one chat.",
  see: "See getwink.dev",
};

type Words = typeof en;

const ko: Words = {
  invited: "{host}님이 초대했어요",
  yourName: "이름",
  join: "들어가기",
  joining: "들어가는 중",
  quiet: "설치할 것 없어요. 링크를 만든 뒤에 올라온 메시지부터 볼 수 있어요.",
  nameTaken: "이미 있는 이름이에요. 예: {name}",
  nameBad: "여기서 쓸 수 없는 이름이에요.",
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
  attach: "사진이나 PDF 넣기",
  send: "보내기",
  under: `AI는 팀에게만 답해요. ${VISITOR_READERS.ko.guest}`,
  drop: "사진이나 PDF를 여기에 놓으세요",
  remove: "{name} 빼기",
  sending: "보내는 중",
  waiting: "연결되면 보낼게요",
  waitingFile: "연결되면 보낼게요. 이 페이지를 열어 두세요.",
  failed: "못 보냈어요. 눌러서 다시 보내기",
  discard: "지우기",
  tooBig: "{name}: 25MB가 넘어요.",
  wrongType: "JPG, PNG, GIF, WebP 형식의 사진이나 PDF만 보낼 수 있어요.",
  tooMany: "한 번에 10개까지 보낼 수 있어요.",
  tooLong: "한 번에 보내기에는 너무 길어요.",
  lost: "못 보낸 파일: {names}. 다시 넣어 주세요.",
  busy: "잠시 후 자동으로 다시 보낼게요.",
  download: "{name} 내려받기",
  downloadFailed: "내려받기가 시작되지 않았어요. 다시 눌러 주세요.",
  fileGone: "지운 파일",
  picture: "사진 {name}",
  pictureFailed: "사진을 못 불러왔어요. 눌러서 다시 보기",
  close: "닫기",
  save: "저장",
  copy: "복사",
  copied: "복사했어요",
  connecting: "다시 연결하는 중",
  crowded: "지금 접속이 많아요. 잠시 뒤에 저절로 이어져요.",
  offline: "인터넷이 끊겼어요. 연결되면 저절로 이어져요.",
  away: "{host}님의 PC가 응답하지 않아요. 꺼졌거나 잠들었을 수 있어요. 켜지면 저절로 이어져요.",
  awayNobody: "이 링크를 만든 PC가 응답하지 않아요. 꺼졌거나 잠들었을 수 있어요. 켜지면 저절로 이어져요.",
  ended: "끝난 링크예요. {host}님에게 새 링크를 받아 주세요.",
  endedNobody: "끝난 링크예요. 새 링크를 받아 주세요.",
  left: "그룹에서 나왔어요. 링크가 아직 열려 있으면 다시 들어올 수 있어요.",
  back: "다시 들어가기",
  wink: "Wink는 우리 팀과 AI가 한 채팅방에서 함께 일하는 앱이에요.",
  see: "getwink.dev 보기",
};

export type WordKey = keyof Words;

const korean = (languages: readonly string[]) => /^ko\b/i.test(languages[0] ?? "");

export const locale: "en" | "ko" = korean(globalThis.navigator?.languages ?? []) ? "ko" : "en";
const words = locale === "ko" ? ko : en;

export function say(key: WordKey, values: Record<string, string | number> = {}): string {
  return words[key].replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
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

export const catalogs = { en, ko };
