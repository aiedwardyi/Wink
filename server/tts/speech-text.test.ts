// The spoken register is the half of voice that decides whether it is
// pleasant, and it is the piece most likely to be tuned against real
// transcripts — so its behaviour is pinned here rather than discovered in
// the kitchen at 8am.
import { describe, expect, it } from "vitest";

import { narrateTool, speakable, toUtterances } from "./speech-text.ts";

describe("speakable", () => {
  it("names a code block instead of reading it", () => {
    const out = speakable("Here's the fix:\n\n```ts\nconst x: number = 1;\nif (x) throw new Error('no');\n```\n\nThat's it.");
    expect(out).toContain("TypeScript code block");
    expect(out).not.toContain("const x");
    expect(out).not.toContain("throw");
    expect(out).toContain("That's it.");
  });

  it("closes an unterminated fence rather than swallowing the rest", () => {
    // a streamed reply can be mid-fence when we're asked to speak it
    const out = speakable("Working on it:\n\n```sh\nnpm test");
    expect(out).toContain("Working on it");
    expect(out).toContain("code block");
    expect(out).not.toContain("npm test");
  });

  it("keeps a link's words and drops its URL", () => {
    expect(speakable("See [the README](https://example.com/a/b?c=d) for more")).toBe(
      "See the README for more",
    );
  });

  it("says a linked file's name with its brackets", () => {
    expect(speakable(String.raw`Saved [plan \[2\].pdf](<C:\My Files\plan [2].pdf>) now`)).toBe("Saved plan [2].pdf now");
  });

  it("turns a bare URL into a noun", () => {
    expect(speakable("Deployed to https://openmausbot.example.com/status now")).toBe(
      "Deployed to a link now",
    );
  });

  it("says the file, not the path to it", () => {
    expect(speakable("I changed server/drivers/acp/core.ts today")).toBe("I changed core.ts today");
  });

  it("points to the chat for a Windows path, an id or a long number", () => {
    expect(speakable("The file path for the Vertia certificate is C:\\Users\\me\\.orbit\\workspaces\\a4af829d-8c06-4604-a014-f32cb94c1604\\UN-Certificate_Vertia.pdf")).toBe("The file path for the Vertia certificate is the path in the chat");
    expect(speakable("I saved it to D:\\out\\report.pdf.")).toBe("I saved it to the path in the chat.");
    expect(speakable("Run a4af829d-8c06-4604-a014-f32cb94c1604 again, then merge f66cc5dab.")).toBe("Run the one in the chat again, then merge the one in the chat.");
    expect(speakable("Your order number is 20261112093 today")).toBe("Your order number is the one in the chat today");
    expect(speakable("경로는 C:\\x\\y.pdf 입니다")).toBe("경로는 채팅의 경로 입니다");
    expect(speakable("It costs 1,500 won in 2026, call at 3pm")).toBe("It costs 1,500 won in 2026, call at 3pm");
  });

  it("keeps short inline code but not long snippets", () => {
    expect(speakable("Run `pnpm test` first")).toBe("Run pnpm test first");
    const long = speakable(`Use \`${"x".repeat(60)}\` here`);
    expect(long).toBe("Use that snippet here");
  });

  it("strips list scaffolding but keeps the pause between items", () => {
    const out = speakable("- first thing\n- second thing\n- third thing");
    expect(out).toBe("first thing. second thing. third thing");
  });

  it("reads a table as rows, not pipes", () => {
    const out = speakable("| Name | State |\n| --- | --- |\n| Scout | idle |");
    expect(out).not.toContain("|");
    expect(out).not.toContain("---");
    expect(out).toContain("Scout, idle");
  });

  it("reads each table row on its own, the header too", () => {
    expect(speakable("| Question | Answer |\n| --- | --- |\n| Did it pass? | Yes |\n| What failed? | Hush |")).toBe("Question, Answer. Did it pass?, Yes. What failed?, Hush");
  });

  it("drops emphasis markers, emoji and checkboxes", () => {
    expect(speakable("**Done** ✅ — [x] shipped the _thing_")).toBe("Done — shipped the thing");
  });

  it("gives a heading a full stop so the voice breathes", () => {
    expect(speakable("## Results\nAll green")).toBe("Results. All green");
  });

  it("collapses the punctuation its own substitutions create", () => {
    expect(speakable("Done.\n\n\n- one\n\n- two")).toBe("Done. one. two");
  });

  it("is empty for empty input", () => {
    expect(speakable("")).toBe("");
    expect(speakable("   \n\n  ")).toBe("");
  });
});

describe("toUtterances", () => {
  it("splits on sentences", () => {
    const out = toUtterances("The tests pass now. I changed two files. Want me to push it?");
    expect(out).toHaveLength(3);
    expect(out[0]).toBe("The tests pass now.");
    expect(out[2]).toBe("Want me to push it?");
  });

  it("does not split inside a decimal or an abbreviation", () => {
    const out = toUtterances("It dropped to 11.7 seconds per step, i.e. about half of what it was before.");
    expect(out).toHaveLength(1);
  });

  it("glues a fragment onto its neighbour", () => {
    // two words handed to a synthesizer produce two words of flat prosody
    const out = toUtterances("Yes. The whole suite is green and nothing else changed.");
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("Yes.");
  });

  it("breaks a runaway sentence at a clause, never mid-word", () => {
    const long = `I looked at ${Array.from({ length: 40 }, (_, i) => `item ${i}`).join(", ")} and finished.`;
    const out = toUtterances(long, { maxChars: 120 });
    expect(out.length).toBeGreaterThan(1);
    for (const piece of out) expect(piece.length).toBeLessThanOrEqual(140);
    // nothing lost, nothing cut in half
    expect(out.join(" ")).toContain("item 39");
  });

  it("runs its input through the spoken register first", () => {
    const out = toUtterances("Fixed it.\n\n```js\nconsole.log(1)\n```\n\nShipped.");
    expect(out.join(" ")).not.toContain("console.log");
  });

  it("is empty for text that speaks to nothing", () => {
    expect(toUtterances("```\ncode only\n```")).not.toContain("code only");
    expect(toUtterances("")).toEqual([]);
  });
});

describe("narrateTool", () => {
  it("turns tool names into something worth hearing", () => {
    expect(narrateTool("Bash")).toBe("running a command");
    expect(narrateTool("Read")).toBe("reading a file");
    expect(narrateTool("Edit")).toBe("editing a file");
    expect(narrateTool("WebSearch")).toBe("searching the web");
    expect(narrateTool("screenshot")).toBe("looking at the screen");
  });

  it("sees through an MCP tool prefix", () => {
    expect(narrateTool("mcp__computer__click")).toBe("using the computer");
    expect(narrateTool("mcp__agents__ask_bot")).toBe("asking a teammate");
  });

  it("stays quiet for chips the user is already told about another way", () => {
    expect(narrateTool("auto-approved Bash:git (always allowed)")).toBeNull();
    expect(narrateTool("error: claude exited 1")).toBeNull();
    expect(narrateTool("")).toBeNull();
  });

  it("falls back to naming an unknown tool, without reading its argv", () => {
    expect(narrateTool("deploy_thing")).toBe("running deploy_thing");
    expect(narrateTool('curl -X POST "https://x/y" --data @{}')).toBeNull();
  });

  it("sees through OpenCode's <server>_<tool> MCP names", () => {
    expect(narrateTool("browser_browser_navigate")).toBe("opening a page");
    expect(narrateTool("browser_browser_snapshot")).toBe("reading a page");
    expect(narrateTool("browser_browser_click")).toBe("using the browser");
    expect(narrateTool("computer_click")).toBe("using the computer");
    expect(narrateTool("agents_ask_bot")).toBe("asking a teammate");
    expect(narrateTool("composio_COMPOSIO_SEARCH_TOOLS")).toBe("running COMPOSIO_SEARCH_TOOLS");
  });

  it("gives the built-in browser tools the same label on Claude and Codex", () => {
    expect(narrateTool("mcp__browser__browser_navigate")).toBe("opening a page");
    expect(narrateTool("browser_navigate")).toBe("opening a page");
  });

  it("names only the browser server's real tool ids", () => {
    expect(narrateTool("browser_request_takeover")).toBe("using the browser");
    expect(narrateTool("browser_browser_select_option")).toBe("using the browser");
    expect(narrateTool("browser_test")).toBe("running browser_test");
    expect(narrateTool("browser_navigate.sh")).toBe("running browser_navigate.sh");
  });

  it("keeps Claude and Codex labels for everything else", () => {
    expect(narrateTool("Bash")).toBe("running a command");
    expect(narrateTool("mcp__computer__computer_exec")).toBe("running a command");
    expect(narrateTool("git status")).toBe("running git status");
    expect(narrateTool("web_search")).toBe("searching the web");
    expect(narrateTool("mcp__composio__COMPOSIO_SEARCH_TOOLS")).toBe("running COMPOSIO_SEARCH_TOOLS");
    expect(narrateTool("COMPOSIO_SEARCH_TOOLS")).toBe("running COMPOSIO_SEARCH_TOOLS");
  });
});
