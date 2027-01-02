import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The focus ring only watches the keys, and ownEscape takes its Escape in a listener of its own.
// Each of LEFT still lets its Escape through to what lies under it; each goes once it takes the key.
const TAKES_NONE = new Set(["focus-ring", "use-hold-menu"]);
const LEFT = new Set(["CallView", "EngineMark", "GroupView", "Reactions", "RoomPicture", "Sidebar", "SidebarConversations", "use-sidebar-drag-scroll"]);

it("takes the Escape it closes on, so what lies under it stays", () => {
  const leaks = globSync("src/**/*.{ts,tsx}", { cwd: process.cwd() }).flatMap((path) => {
    const name = path.replaceAll("\\", "/").split("/").at(-1)!.replace(/\.tsx?$/, "");
    if (name.includes(".test") || TAKES_NONE.has(name)) return [];
    const source = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
    const handlers = [...source.matchAll(/(?:window|document)\.addEventListener\("keydown", (\w+|\()/g)].map(([, handler], i, all) => {
      const from = handler === "(" ? all[i]!.index : source.lastIndexOf(`const ${handler} = `, all[i]!.index);
      const line = source.slice(from, source.indexOf("\n", from));
      const indent = source.slice(source.lastIndexOf("\n", from) + 1, from).match(/^ */)![0];
      return from < 0 ? "" : line.endsWith("{") ? source.slice(from, source.indexOf(`\n${indent}}`, from)) : line;
    });
    return handlers.some((body) => body.includes('"Escape"') && !/preventDefault\(|defaultPrevented/.test(body)) ? [name] : [];
  });
  expect([...new Set(leaks)].sort(), "close with ownEscape(close) from @/lib/use-hold-menu, or call preventDefault on the Escape you take").toEqual([...LEFT].sort());
});
