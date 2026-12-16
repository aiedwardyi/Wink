import { expect, it } from "vitest";
import { chatPageCss } from "./chat-page-css";

it("uses the chat width for desktop breakpoints and keeps root and input queries on the viewport", () => {
  const other = "@media (width>=40rem){:root{--workspace-gutter:1.25rem}}@media (pointer:coarse){a{color:red}}";
  const desktop = "@media (width>=48rem){.a{display:block}}@media not all and (width>=760px){.b{display:none}}";
  const narrow = "@media (width < 768px) { .c { width: 76px } }";
  expect(chatPageCss("@media(width<48rem){.c{width:76px}}")).toBe("@container chat-page (width < 48rem){.c{width:76px}}");
  expect(chatPageCss(other + desktop + narrow)).toBe(other +
    "@container chat-page (width >= 48rem){.a{display:block}}@container chat-page (width < 760px){.b{display:none}}" +
    "@container chat-page (width < 768px) { .c { width: 76px } }");
});

it("keeps each sibling test on its own utility class without increasing specificity", () => {
  const token = String.raw`.md\:peer-data-\[variant\=inset\]\:ms-0`;
  const peer = ":where(.peer)[data-variant=inset]";
  const state = ":where(.peer)[data-state=collapsed]";
  const other = ".a:is(.b~*){color:green}";
  const css = token + ":is(" + peer + "~*):is(" + state + "~*){margin:0}";
  expect(chatPageCss(css + other)).toBe(token +
    ":is(" + peer + "~:where(" + token + ")):is(" + state + "~:where(" + token + ")){margin:0}" + other);
});
