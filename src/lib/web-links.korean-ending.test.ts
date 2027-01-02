// A Korean file name in an address, with a particle written right behind it.
import { expect, it } from "vitest";

import { webLinks } from "./web-links";

it.each([
  ["https://files.example.com/회의록.pdf를 봐주세요", "https://files.example.com/회의록.pdf"],
  ["https://files.example.com/회의록.pdf에서 확인하세요", "https://files.example.com/회의록.pdf"],
  ["http://localhost:3000/보고서.html을 열어보세요", "http://localhost:3000/보고서.html"],
  ["https://ko.wikipedia.org/wiki/대한민국_2024에서 보세요", "https://ko.wikipedia.org/wiki/대한민국_2024"],
  ["https://example.com/제주-여행-v2로 바꿨어요", "https://example.com/제주-여행-v2"],
  ["https://example.com/search?q=서울+hotel을 눌러요", "https://example.com/search?q=서울+hotel"],
  ["https://example.com/보고서2024에서 확인하세요", "https://example.com/보고서2024"],
  ["https://example.com/문서/최종본v3은 여기예요", "https://example.com/문서/최종본v3"],
  ["https://example.com/문서/final_v3로 바꿨어요", "https://example.com/문서/final_v3"],
])("opens the address without the particle: %s", (text, href) => {
  expect(webLinks(text).map((link) => link.href)).toEqual([href]);
});

it.each(["https://map.example.com/종로3가", "https://example.com/제1과", "https://example.com/조회수5만", "https://example.com/한빛산단1로"])("keeps a name that ends like a particle: %s", (href) => {
  expect(webLinks(`${href} 참고`).map((link) => link.href)).toEqual([href]);
});

it("reads a very long address at once", () => {
  const url = `https://mermaid.live/edit#pako:${"eNq-Vk1v_2z".repeat(4_000)}`;
  const start = performance.now();
  expect(webLinks(`${url} 확인`)[0]?.href).toBe(url);
  expect(performance.now() - start).toBeLessThan(500);
});
