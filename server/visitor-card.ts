import type { IncomingHttpHeaders } from "node:http";

/** The card a chat app draws under a guest link; guest.html has the English words. */
const KOREAN: Record<string, string> = {
  "og:title": "Wink 그룹에 초대받았어요",
  "og:description": "대화를 읽고 답도 할 수 있어요. 설치할 것 없어요.",
};

/** KakaoTalk reads the page for its card itself, not with the guest's phone. */
const korean = (headers: IncomingHttpHeaders) => /kakaotalk-scrap/i.test(headers["user-agent"] ?? "") || /^ko\b/i.test(headers["accept-language"] ?? "");

export const visitorCard = (page: string, headers: IncomingHttpHeaders): string =>
  korean(headers) ? page.replace('<html lang="en"', '<html lang="ko"').replace(/(<meta property="([^"]+)" content=")([^"]*)/g, (_tag, start: string, name: string, words: string) => start + (KOREAN[name] ?? words)) : page;
