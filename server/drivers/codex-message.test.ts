import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

import { codexMessage, CodexMessageStream } from "./codex-message.ts";

function replies() {
  let seed = 358;
  const pick = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  const rows = [
    "Hello 👋", "한글🙂", "    ::code{}", "a::b", "::call{}", '::call{title="a {b}"}',
    "::first{} ::second{}", "::unfinished{", "> Example", "~~~", "```js", "```",
    "<user1>", "</user1>", "<user2>::call{}</user2>", " ::job{user='<user3>'} ",
    "", "  ", "<user4>here", "`::name{}`", "::cmd{}<user1>", "😄::",
  ];
  const breaks = ["\n", "\r", "\r\n", "\u2028", "\u2029"];
  const answers = [];
  for (let i = 0; i < 2_000; i++) {
    let raw = rows[pick(rows.length)];
    for (let j = pick(8); j; j--) raw += breaks[pick(breaks.length)] + rows[pick(rows.length)];
    const stream = new CodexMessageStream();
    const pieces = [];
    for (let at = 0; at < raw.length;) {
      const size = 1 + pick(11);
      pieces.push(stream.push(raw.slice(at, at + size)));
      at += size;
    }
    answers.push([pieces, stream.finish(raw)]);
  }
  return answers;
}

it("matches the recorded pieces and final text of 2,000 randomly split replies", () => {
  const hash = createHash("sha256").update(JSON.stringify(replies())).digest("hex");
  expect(hash).toBe("50846b525177948ea5b228320fa9ac72278816a10ce36d28438182637ccbb3ed");
});

it.each([
  ["::selection{background:#ffd54f;color:#111}", true],
  ['::browser-complete{title="Checked"}', false],
] as const)("keeps CSS and hides commands in streamed and complete replies (%s)", (line, visible) => {
  const stream = new CodexMessageStream();
  const pieces = ["Copy this\n::", line.slice(2, 8), line.slice(8), "\nDone"];
  const shown = visible ? `Copy this\n${line}\nDone` : "Copy this\nDone";
  expect(pieces.map(piece => stream.push(piece)).join("")).toBe(shown);
  expect(stream.finish(pieces.join(""))).toEqual({ text: shown, delta: "" });
  expect(new CodexMessageStream().finish(line).text).toBe(visible ? line : "");
});

const PDF = String.raw`C:\Users\sam\Desktop\monthly-report-2026-12.pdf`;
const LINK = `[monthly-report-2026-12.pdf](${PDF})`;
it.each<readonly [string, string, string]>([
  ["output", `Saved.\n\n:codex-file-citation{path="${PDF}" purpose="output"}`, `Saved.\n\n${LINK}`],
  ["output, then text", `:codex-file-citation{path="${PDF}" purpose="output"}\r\nDone`, `${LINK}\r\nDone`],
  ["output in a tag", `<user1>:codex-file-citation{path="${PDF}"}</user1>`, `<user1>${LINK}</user1>`],
  ["already linked", `See [the plan](<${PDF.replaceAll("\\", "/")}>).\n\n:codex-file-citation{path="${PDF}" purpose="output"}\nBye`, `See [the plan](<${PDF.replaceAll("\\", "/")}>).\n\nBye`],
  ["cited twice", `:codex-file-citation{path="${PDF}"}\n:codex-file-citation{path="${PDF.replaceAll("\\", "\\\\")}"}`, LINK],
  ["only named before", `Saved \`${PDF}\`\n:codex-file-citation{path="${PDF}"}`, `Saved \`${PDF}\`\n${LINK}`],
  ["source", 'The review of :codex-file-citation{path="/a/review.pdf" purpose="source"} is due Friday.', "The review of [review.pdf](/a/review.pdf) is due Friday."],
  ["source at the start", ':codex-file-citation{path="/a/review.pdf" purpose="source"} is due.', "[review.pdf](/a/review.pdf) is due."],
  ["page", 'As in :codex-file-citation{path="/a/b.docx" purpose="source" artifact_kind="document" page_number="4"}.', "As in [b.docx](/a/b.docx)."],
  ["cells in a list", '- Falls (:codex-file-citation{path="/a/b.xlsx" purpose="source" artifact_kind="workbook" sheet="Revenue Model" range="C27"})', "- Falls ([b.xlsx](/a/b.xlsx))"],
  ["Korean, spaces, brackets", String.raw`보고서:codex-file-citation{path="C:\내 문서\최종 [2] {a} (1) 100%.pdf"}입니다`, String.raw`보고서:[최종 \[2\] {a} (1) 100%.pdf](<C:\내 문서\최종 [2] {a} %281%29 100%25.pdf>)입니다`],
  ["not a file on this PC", 'See :codex-file-citation{path="deck-7" mode="live" artifact_kind="presentation"}.', "See deck-7."],
  ["template", 'Tag it.\n\n::artifact-template{skill_name="a" skill_directory="C:\\s" display_name="A" artifact_kind="document"}', "Tag it.\n"],
  ["browser", '::browser-complete{title="Checked"}', ""],
  ["new name with a path", 'Open :codex-made-up{path="/a/b.pdf" new="1"} now', "Open [b.pdf](/a/b.pdf) now"],
  ["new name without a path", 'Done.\n:codex-made-up{title="x"}\nBye :codex-made-up{}now', "Done.\nBye now"],
  ["new two-colon name", 'Done.\n::made-up{path="/a/b.pdf"}', "Done."],
  ...[":smile: a:b{c}", ":root{color:red}", ":codex{}", ":codex-x{color:red}", "a ::codex-x{} b", ":codex-x{", "Use `:codex-x{}` here", "`` ` :codex-x{} ``", "> :codex-x{}", "```\n:codex-x{}\n```", "A\n\n    :codex-x{}"].map(text => [text, text, text] as const),
])("turns each code of ChatGPT's add-ons into a link or nothing at every split (%s)", (_name, raw, text) => {
  for (let size = 1; size <= raw.length; size++) {
    const stream = new CodexMessageStream();
    let shown = "";
    for (let at = 0; at < raw.length; at += size) {
      shown += stream.push(raw.slice(at, at + size));
      expect(text.startsWith(shown), shown).toBe(true);
    }
    const end = stream.finish(raw);
    expect([end.text, shown + end.delta]).toEqual([text, text]);
  }
  expect(codexMessage(raw)).toBe(text);
});

it("keeps the stream offsets when a tag cuts through a command name", () => {
  const stream = new CodexMessageStream();
  expect(["Text", "\n::<us", "er1>a{}", "\na::b"].map(piece => stream.push(piece))).toEqual(["Text", "\n::<us", "er1>a{}", ""]);
  expect(stream.finish("Text\n::<user1>a{}\na::b")).toEqual({ text: "Text\na::b", delta: "" });
});

it.each([
  ["on the next line", ["Done:\n    <user1>::git-push{}</user1>\nok"], "Done:\nok"],
  ["behind a tab", ["Done:\n\t<user1>::git-push{}</user1>\nok"], "Done:\nok"],
  ["with the spaces inside the tag", ["Done:\n<user1>    ::git-push{}</user1>\nok"], "Done:\n<user1>    </user1>\nok"],
  ["before a second one", ["Done:\n    <user1>::git-push{branch=\"main\"}</user1>\nTests pass.\n", "::git-stage{cwd=\"C:/app\"}\n", "All good now, ", "please restart Wink.", "\nBye."],
    "Done:\nTests pass.\nAll good now, please restart Wink.\nBye."],
])("hides an indented command in a tag while the reply is written (%s)", (_name, pieces, shown) => {
  const stream = new CodexMessageStream();
  expect(pieces.map(piece => stream.push(piece)).join("")).toBe(shown);
  expect(stream.finish(pieces.join(""))).toEqual({ text: shown, delta: "" });
});

it("keeps a tagged command of a code block while the reply is written", () => {
  const stream = new CodexMessageStream();
  const pieces = ["Try this:\n\n    <user1>::git-push{}</user1>\n", "\nThen restart."];
  const shown = pieces.map(piece => stream.push(piece)).join("");
  const end = stream.finish(pieces.join(""));
  expect(shown + end.delta).toBe(end.text);
  expect(end.text).toContain("::git-push{}");
});

it("releases an unfinished tag even when it contains command punctuation", () => {
  const stream = new CodexMessageStream();
  expect(stream.push("<q::bad{")).toBe("");
  expect(stream.push(">!")).toBe("<q::bad{>!");
});

it("never slices or splits the growing reply to stream ordinary text", () => {
  const stream = new CodexMessageStream();
  const slice = vi.spyOn(String.prototype, "slice");
  const split = vi.spyOn(String.prototype, "split");
  let largest = 0;
  try {
    for (let i = 0; i < 500; i++) stream.push(i % 2 ? "ratio a::b" : "and more\n");
    for (const text of [...slice.mock.contexts, ...split.mock.contexts]) largest = Math.max(largest, String(text).length);
  } finally {
    slice.mockRestore();
    split.mockRestore();
  }
  expect(largest).toBeLessThan(32);
});

it("checks only the new piece of a long command prefix, partial tag or inline example", () => {
  const cases = [["::word", "abc-def01"], ["<user", "123456789"], ["  ", "         "], ["Text ", "::cmd{xx}"]] as const;
  const exec = vi.spyOn(RegExp.prototype, "exec");
  let largest = 0;
  try {
    for (const [start, part] of cases) {
      const stream = new CodexMessageStream();
      stream.push(start);
      for (let i = 0; i < 50; i++) stream.push(part);
    }
    for (const [text] of exec.mock.calls) largest = Math.max(largest, text.length);
  } finally {
    exec.mockRestore();
  }
  expect(largest).toBeLessThan(32);
});
