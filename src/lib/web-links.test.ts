import { expect, it } from "vitest";
import { webLinks } from "./web-links";

const opens = (text: string) => webLinks(text).map((link) => [link.text, link.href]);

it.each([
  ["https://harbor-cafe.com을 봐주세요", "https://harbor-cafe.com"],
  ["https://harbor-cafe.com입니다.감사합니다", "https://harbor-cafe.com"],
  ["https://harbor-cafe.com:8080처럼 만들어 주세요", "https://harbor-cafe.com:8080"],
  ["https://harbor-cafe.com/은 우리 사이트예요", "https://harbor-cafe.com/"],
  ["https://harbor-cafe.com/menu에서 봤어요", "https://harbor-cafe.com/menu"],
  ["https://harbor-cafe.com/menu?x=1처럼, 부탁해요", "https://harbor-cafe.com/menu?x=1"],
])("ends an address where Korean words begin: %s", (text, href) => expect(opens(text)).toEqual([[href, href]]));

it.each([
  ["harbor-cafe.com처럼 만들어 주세요", "harbor-cafe.com"],
  ["우리 사이트는 www.harbor-cafe.co.kr입니다", "www.harbor-cafe.co.kr"],
  ["harbor-cafe.com/menu를 봐주세요", "harbor-cafe.com/menu"],
])("also without https: %s", (text, words) => expect(opens(text)).toEqual([[words, `https://${words}`]]));

it("keeps the final 가 in a map address ending in 종로3가", () => {
  const path = "https://map.example.com/search/종로3가";
  const query = "https://map.example.com/?q=종로3가";
  expect(opens(`${path} ${query}`)).toEqual([[path, path], [query, query]]);
});

it("keeps Korean that is the address", () => {
  for (const href of ["https://ko.wikipedia.org/wiki/서울", "https://ko.wikipedia.org/wiki/은", "https://namu.wiki/w/K팝", "https://삼성.한국", "https://한글.com/메뉴", "https://example.com/?q=서울에서"]) expect(opens(`${href} 참고`)).toEqual([[href, href]]);
  expect(opens("보고서.md를 보세요, 010.1234을 누르세요")).toEqual([]);
});
