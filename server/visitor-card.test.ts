import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { visitorCard } from "./visitor-card.ts";

const page = readFileSync(new URL("../guest.html", import.meta.url), "utf8");
const card = (html: string) => Object.fromEntries([...html.matchAll(/<meta property="og:([a-z:]+)" content="([^"]*)" \/>/g)].map(([, name, words]) => [name, words]));
const KAKAO = "facebookexternalhit/1.1; kakaotalk-scrap/1.0; +https://devtalk.kakao.com/t/scrap/33984";

describe("the card under a guest link", () => {
  it.each([
    { "user-agent": KAKAO },
    { "user-agent": KAKAO, "accept-language": "en-US" },
    { "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.8" },
  ])("is Korean for %o", (headers) => {
    const html = visitorCard(page, headers);
    expect(html).toContain('<html lang="ko" ');
    const words = card(html);
    expect(words).toEqual({ ...card(page), title: "Wink 그룹에 초대받았어요", description: "대화를 읽고 답도 할 수 있어요. 설치할 것 없어요." });
    expect(words.image).toBe("https://getwink.dev/og-halo.png");
  });

  it.each([{}, { "accept-language": "en-US,en;q=0.9,ko;q=0.8" }, { "accept-language": "kok" }, { "user-agent": "Slackbot-LinkExpanding 1.0" }])("is English for %o", (headers) => {
    expect(visitorCard(page, headers)).toBe(page);
    expect(card(page).title).toBe("You're invited to a group in Wink");
  });
});
