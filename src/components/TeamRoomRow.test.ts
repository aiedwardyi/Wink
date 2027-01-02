import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { REVEALED_EVENT, STOP_FOLLOW_EVENT } from "@/lib/bottom-follow";
import type { RoomLine } from "@/lib/team-rooms";
import { closeShow, lastShown } from "@/lib/show-pane";
import { TRANSCRIPT_TAIL_SIZE } from "@/lib/transcript-window";
import { StoreProvider } from "@/state/store";
import { TeamRoomTranscript } from "./TeamRoomRow";

vi.mock("@/lib/room-translate", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/room-translate")>(),
  useTranslationAvailable: () => false,
}));

let root: Root | null = null;
let resize: () => void;

it.each(["/api/rooms/r1", "/api/joined/rooms/r1"])("puts joins beside the right entry in %s", async (base) => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const lines: RoomLine[] = ["before", "after"].map((id) => ({ id, at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: id, files: [] }));
  const joins = [{ personId: "visitor-1", name: "Kim", at: 1, afterId: "before" }, { personId: "p", name: "Mina", at: 1, afterId: "after" }];
  const people = [{ id: "p", name: "Mina", photo: "v1" }];
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
    lines, joins, people, photoBase: "/api/room-photos/r1", mine: () => false, base, label: "Room", onReply: () => {},
  }))));
  expect([...host.querySelectorAll("[data-mid], [data-join-text]")].map((row) => row.getAttribute("data-mid") ?? row.textContent)).toEqual(["before", "Kim joined as a guest", "after", "Mina joined"]);
  expect(host.querySelector("[data-room-join] img")?.getAttribute("src")).toBe("/api/room-photos/r1/p?v=v1");
});

it("leaves the join after the last message when an answer folds into a question above it", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [], groups: [] })));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const lines: RoomLine[] = ["question", "before", "reply", "after"].map((id) => ({ id, at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: id, files: [] }));
  lines[0]!.card = { id: "question", council: { seats: [{ botId: "b", name: "Atlas" }] }, answers: [{ id: "reply", botId: "b", vote: { pick: "train" } }] };
  const joins = [{ personId: "p", name: "Mina", at: 1, afterId: "reply" }];
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(TeamRoomTranscript, {
    lines, joins, people: [], mine: () => false, base: "/api/joined/rooms/r1", label: "Room", onReply: () => {},
  })))));
  expect([...host.querySelectorAll("[data-mid], [data-join-text]")].map((row) => row.getAttribute("data-mid") ?? row.textContent)).toEqual(["question", "before", "Mina joined", "after"]);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount() {
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const lines: RoomLine[] = [{ id: "picture", at: Date.now(), author: { kind: "host", id: "host", name: "Mina" }, text: "", files: [{ id: "file", name: "design.png", bytes: 100, type: "image/png" }] }];
  const render = () => act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: lines.slice(), mine: () => false, base: "/api/rooms/r1", label: "Design team",
  }))));
  await render();
  const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
  let height = 1000;
  let viewport = 500;
  let top = 500;
  Object.defineProperties(pane, {
    clientHeight: { get: () => viewport }, scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(height - viewport, value); } },
  });
  const arrive = () => {
    lines.push({ id: "reply", at: Date.now(), author: { kind: "bot", id: "b1", name: "Wink" }, text: "on it", files: [] });
    height += 60;
    return render();
  };
  return { pane, arrive, grow: () => { height += 220; }, expand: () => { viewport += 100; top = Math.min(height - viewport, top); }, shorten: () => { height = 300; top = 0; } };
}

function drag(pane: HTMLElement, from: number, to: number) {
  for (const [type, y] of [["touchstart", from], ["touchmove", to]] as const) {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "touches", { value: [{ clientX: 100, clientY: y }] });
    pane.dispatchEvent(event);
  }
}

it.each(["a room too short to scroll", "a sideways swipe that drifts down"])("keeps following after a finger moves down without scrolling: %s", async (kind) => {
  const { pane, grow, shorten } = await mount();
  if (kind.includes("short")) shorten();
  await act(async () => resize());
  await act(async () => drag(pane, 100, 140));
  grow();
  grow();
  await act(async () => resize());
  await act(async () => pane.dispatchEvent(new Event("touchend", { bubbles: true })));
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
  expect(document.querySelector("[data-jump-latest]")).toBeNull();
});

it.each(["wheel", "keydown"])("keeps following after an upward %s in a room too short to scroll", async (type) => {
  const { pane, grow, shorten } = await mount();
  shorten();
  await act(async () => resize());
  const event = new Event(type, { bubbles: true });
  Object.defineProperties(event, { deltaY: { value: -100 }, key: { value: "ArrowUp" } });
  await act(async () => pane.dispatchEvent(event));
  grow();
  grow();
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  await act(async () => resize());
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
  expect(document.querySelector("[data-jump-latest]")).toBeNull();
});

it("PageUp on a message link holds the row while a picture grows", async () => {
  const { pane, grow } = await mount();
  await act(async () => resize());
  const link = pane.appendChild(document.createElement("a"));
  await act(async () => link.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })));
  grow();
  pane.scrollTop = 300;
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  await act(async () => resize());
  expect(pane.scrollTop).toBe(300);
});

it("a finger that scrolls up while a picture grows stops following and shows Jump", async () => {
  const { pane, grow } = await mount();
  await act(async () => resize());
  await act(async () => drag(pane, 100, 300));
  grow();
  pane.scrollTop = 300;
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  await act(async () => resize());
  expect(pane.scrollTop).toBe(300);
  expect(document.querySelector("[data-jump-latest]")).toBeTruthy();
});

it("offers no way to the end while an answer opened there still shows it, and follows on once the reader is back", async () => {
  const { pane, grow, arrive } = await mount();
  await act(async () => resize());
  const wheelDown = () => act(async () => pane.dispatchEvent(Object.assign(new Event("wheel", { bubbles: true }), { deltaY: 40 })));
  await act(async () => pane.querySelector('[data-mid="picture"]')!.dispatchEvent(new Event(STOP_FOLLOW_EVENT, { bubbles: true })));
  await act(async () => resize());
  expect(document.querySelector("[data-jump-latest]")).toBeNull();
  await act(async () => pane.dispatchEvent(new Event(REVEALED_EVENT)));
  await wheelDown();
  await arrive();
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
  await act(async () => pane.querySelector('[data-mid="picture"]')!.dispatchEvent(new Event(STOP_FOLLOW_EVENT, { bubbles: true })));
  grow();
  await act(async () => resize());
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(220);
  expect(document.querySelector("[data-jump-latest]")).not.toBeNull();
});

describe("a menu in a shared group while a bot writes", () => {
  const menu = () => Boolean(document.querySelector("[data-message-menu]"));
  const scroll = (pane: HTMLElement, top = pane.scrollTop) => act(async () => {
    pane.scrollTop = top;
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  const open = (pane: HTMLElement) => act(async () => pane.querySelector('[data-mid="picture"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })));

  it.each(["a new line", "a picture that grows"])("stays through %s and dismisses on a user scroll", async (kind) => {
    const { pane, arrive, grow } = await mount();
    await open(pane);
    expect(menu()).toBe(true);
    if (kind === "a new line") await arrive();
    else {
      grow();
      await act(async () => resize());
    }
    expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
    await scroll(pane);
    expect(menu()).toBe(true);
    await scroll(pane, 300);
    expect(menu()).toBe(false);
  });

  it("dismisses on a user scroll that ends where an earlier follow did", async () => {
    const { pane, arrive } = await mount();
    await arrive();
    await scroll(pane);
    const end = pane.scrollTop;
    await scroll(pane, 300);
    await open(pane);
    expect(menu()).toBe(true);
    await scroll(pane, end);
    expect(menu()).toBe(false);
  });

  it.each(["touchend", "touchcancel"])("follows again after a touch dismisses the menu and ends with %s", async type => {
    const { pane, arrive } = await mount();
    await open(pane);
    expect(menu()).toBe(true);
    await act(async () => drag(pane, 100, 100));
    expect(menu()).toBe(false);
    await act(async () => pane.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })));
    await arrive();
    expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
  });

  it("opens under a held finger while a new line comes in", async () => {
    const screen = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { pane, arrive } = await mount();
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 100, clientY: 120 }] });
      const top = pane.scrollTop;
      await act(async () => pane.querySelector('[data-mid="picture"]')!.dispatchEvent(start));
      await arrive();
      expect(pane.scrollTop).toBe(top);
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(menu()).toBe(true);
    } finally {
      screen.mockRestore();
      vi.useRealTimers();
    }
  });
});

it("stays at the exact bottom when picture growth sends a scroll before the resize callback", async () => {
  const { pane, grow } = await mount();
  grow();
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  await act(async () => resize());
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
});

it("does not pull a reader back down after an upward wheel gesture", async () => {
  const { pane, grow } = await mount();
  const wheel = new Event("wheel", { bubbles: true });
  Object.defineProperty(wheel, "deltaY", { value: -100 });
  await act(async () => pane.dispatchEvent(wheel));
  pane.scrollTop = 300;
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  grow();
  await act(async () => resize());
  expect(pane.scrollTop).toBe(300);
});

it("keeps the scrollbar's upward position when a picture grows", async () => {
  const { pane, grow } = await mount();
  await act(async () => resize());
  pane.scrollTop = 300;
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  grow();
  await act(async () => resize());
  expect(pane.scrollTop).toBe(300);
});

it.each([40, 200])("keeps a %d px scrollbar pull just after a level swipe across", async by => {
  const { pane, arrive } = await mount();
  await act(async () => pane.dispatchEvent(new Event("scroll")));
  await act(async () => {
    for (let i = 0; i < 10; i++) {
      const wheel = Object.assign(new Event("wheel", { bubbles: true }), { deltaX: 60, deltaY: -12, deltaMode: 0 });
      Object.defineProperty(wheel, "timeStamp", { value: 1000 + i * 16 });
      pane.dispatchEvent(wheel);
    }
    pane.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    pane.scrollTop -= by;
    pane.dispatchEvent(Object.defineProperty(new Event("scroll"), "timeStamp", { value: 1244 }));
  });
  await arrive();
  expect(pane.scrollTop).toBe(500 - by);
});

it("keeps following when a taller viewport moves the scroll position upward", async () => {
  const { pane, grow, expand } = await mount();
  await act(async () => resize());
  expand();
  await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
  grow();
  await act(async () => resize());
  expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBe(0);
});

it("labels old lines by current author id and keeps departed names", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const lines: RoomLine[] = [
    { id: "a", at: 1, author: { kind: "person", id: "p1", name: "Mina" }, text: "old line", files: [] },
    { id: "b", at: 2, author: { kind: "host", id: "host", name: "Edward" }, text: "host line", files: [] },
    { id: "c", at: 3, author: { kind: "person", id: "gone", name: "Daniel Cho" }, text: "left", files: [] },
  ];
  try {
    await act(async () => root.render(createElement(TeamRoomTranscript, { onReply: () => {},
      lines, mine: () => false, base: "", label: "Room", hostName: "에드워드", people: [{ id: "p1", name: "민아" }],
    })));
    expect(host.textContent).toContain("민아");
    expect(host.textContent).toContain("에드워드");
    expect(host.textContent).toContain("Daniel Cho");
    expect(host.textContent).not.toContain("Mina");
  } finally {
    await act(async () => root.unmount());
  }
});

it("opens the message menu from the keyboard", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const lines: RoomLine[] = [{ id: "m1", at: 1, author: { kind: "person", id: "p1", name: "Mina" }, text: "hello", files: [] }];
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {}, lines, mine: () => false, base: "", label: "Room" }))));
  const row = host.querySelector<HTMLElement>('[data-mid="m1"]')!;
  await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })));
  expect(document.querySelector("[data-message-menu]")).not.toBeNull();
});

it("names a bot line with the bot's face, on the left", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: [{ id: "answer", at: Date.now(), author: { kind: "bot", id: "b1", name: "Wink" }, color: "blue", text: "on it", files: [] }],
    mine: () => false, base: "/api/joined/rooms/r1", label: "Crew",
  }))));
  const row = host.querySelector<HTMLElement>('[data-mid="answer"]')!;
  expect(row.dataset.teamRoomLine).toBe("theirs");
  const label = host.querySelector<HTMLElement>("[data-team-room-bot]")!;
  expect(label.textContent).toBe("Wink");
  expect(label.querySelector("svg, img")).not.toBeNull();
});

it("renders a bot line's markdown and makes web links clickable on every line", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: [
      { id: "bot", at: 1, author: { kind: "bot", id: "b1", name: "Wink" }, color: "blue", text: "**Done** - see [notes](C:/work/notes.md) and https://example.com/a.", files: [] },
      { id: "person", at: 2, author: { kind: "person", id: "p1", name: "Mina" }, text: "**not bold** see https://example.com/b, ok", files: [] },
    ],
    mine: () => false, base: "/api/joined/rooms/r1", label: "Crew",
  }))));
  const bot = host.querySelector<HTMLElement>('[data-mid="bot"]')!;
  expect(bot.querySelector("strong")?.textContent).toBe("Done");
  expect(bot.textContent).not.toContain("**");
  expect([...bot.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://example.com/a"]);
  expect(bot.textContent).toContain("notes");
  const person = host.querySelector<HTMLElement>('[data-mid="person"]')!;
  expect(person.textContent).toContain("**not bold**");
  expect([...person.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://example.com/b"]);
});

it("asks the group's PC for its bot's running page only from the owner's other PC", async () => {
  const fetch = vi.fn(async () => new Response('{"why":"pc"}\n'));
  vi.stubGlobal("fetch", fetch);
  const popup = vi.spyOn(window, "open").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const href = "http://localhost:5173";
  const tap = async (owner: boolean, other?: string) => {
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      ownerSeat: owner, paneId: "joined:r1", mine: () => false, base: "/api/joined/rooms/r1", label: "Crew", onReply: () => {},
      lines: [{ id: "line", at: 1, author: { kind: "bot", id: "bot", name: "Harbor", owner: other }, text: `[Site](${href}) and [notes](C:/work/notes.md)`, files: [] }],
    }))));
    const links = host.querySelectorAll("[data-mid=line] a");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe(href);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { links[0]!.dispatchEvent(click); });
    return click.defaultPrevented;
  };
  expect(await tap(false)).toBe(false);
  expect(await tap(true, "teammate")).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(await tap(true)).toBe(true);
  popup.mockRestore();
  expect(fetch).toHaveBeenCalledWith("/api/threads/joined%3Ar1/local-page", expect.objectContaining({ body: JSON.stringify({ row: "line", href }) }));
});

it("opens a file a bot linked from the group's copy, in the pane of this chat", async () => {
  const fetched = vi.fn();
  vi.stubGlobal("fetch", fetched);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const copy = (id: string, name: string, type = "text/plain") => ({ id, name, type, bytes: 9 });
  const show = (links?: RoomLine["links"]) => act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: [{ id: "bot", at: 1, author: { kind: "bot", id: "b1", name: "Wink" }, color: "blue", text: "[The page](C:/work/plan.html)\n\nSee [notes](C:/work/notes.md) and [key](C:/work/.env)\n\n![](C:/work/a.png)", files: [], links }],
    mine: () => false, base: "/api/joined/rooms/r1", paneId: "joined:r1", label: "Design team",
  }))));
  await show();
  expect(host.querySelector("[data-show-card], [data-file-link], [data-team-room-content] img")).toBeNull();
  await show({ "C:/work/plan.html": copy("f1", "plan.html"), "C:/work/notes.md": copy("f2", "notes.md"), "C:/work/a.png": copy("f3", "a.png", "image/png") });
  const card = host.querySelector<HTMLElement>("[data-show-card]")!;
  expect(card.textContent).toContain("plan.html");
  await act(async () => card.click());
  expect(lastShown("joined:r1")).toEqual({ threadId: "joined:r1", path: "plan.html", kind: "page", src: "/api/joined/rooms/r1/files/f1/page" });
  expect(card.hasAttribute("data-showing")).toBe(true);
  const links = [...host.querySelectorAll<HTMLElement>("[data-file-link]")];
  expect(links.map((link) => link.textContent)).toEqual(["notes"]);
  await act(async () => links[0]!.click());
  expect(lastShown("joined:r1")).toEqual({ threadId: "joined:r1", path: "notes.md", kind: "text", src: "/api/joined/rooms/r1/files/f2" });
  expect(host.querySelector(".chat-md img")?.getAttribute("src")).toBe("/api/joined/rooms/r1/files/f3/preview");
  // the path is on another PC: this one is never asked for it
  expect(fetched.mock.calls.filter(([url]) => String(url).includes("linked-file"))).toEqual([]);
  closeShow();
});

it("opens a link with plain spaces, and shows only the words of one that was not shared", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: [{ id: "bot", at: 1, author: { kind: "bot", id: "b1", name: "Wink" }, text: "See [notes](C:/My work/trip notes.md), [budget](C:/My work/the budget.xlsx) and [folder](C:\\My work\\all of it\\)", files: [], links: { "C:/My%20work/trip%20notes.md": { id: "f2", name: "trip notes.md", type: "text/plain", bytes: 9 } } }],
    mine: () => false, base: "/api/joined/rooms/r1", paneId: "joined:r1", label: "Design team",
  }))));
  expect([...host.querySelectorAll("[data-file-link]")].map((link) => link.textContent)).toEqual(["notes"]);
  expect(host.querySelector(".chat-md")?.textContent).toBe("See notes, budget and folder");
  expect(host.innerHTML).not.toContain("My work/the");
});

it("shows a link to a name every object has as its words, beside a file the group holds", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply: () => {},
    lines: [{ id: "bot", at: 1, author: { kind: "bot", id: "b1", name: "Wink" }, text: "See [notes](C:/work/notes.md), [a](__proto__), [b](constructor), [c](toString) and ![d](toString)", files: [], links: { "C:/work/notes.md": { id: "f2", name: "notes.md", type: "text/plain", bytes: 9 } } }],
    mine: () => false, base: "/api/joined/rooms/r1", paneId: "joined:r1", label: "Design team",
  }))));
  expect([...host.querySelectorAll("[data-file-link]")].map((link) => link.textContent)).toEqual(["notes"]);
  expect(host.querySelector('[data-show-card], img[src*="/files/"]')).toBeNull();
  expect(host.querySelector(".chat-md")?.textContent).toContain("See notes, a, b, c and");
});

it("links common domains and URLs in own, teammate and bot room bubbles", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const text = "starzum.com www.x.io x.co.kr https://example.com file.ts README.md deploy.sh notes.ai v1.0.259 e.g. person@example.com";
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
    onReply: () => {}, base: "/api/rooms/r1", label: "Crew", mine: (line) => line.author.kind === "host",
    lines: ["host", "person", "bot"].map((kind) => ({ id: kind, at: Date.now(), author: { kind, id: kind, name: kind }, text, files: [] })) as RoomLine[],
  }))));
  for (const kind of ["host", "person", "bot"]) {
    const links = [...host.querySelectorAll<HTMLAnchorElement>(`[data-mid="${kind}"] a`)];
    expect(links.filter((link) => !link.href.startsWith("mailto:")).map((link) => link.getAttribute("href"))).toEqual([
      "https://starzum.com", kind === "bot" ? "http://www.x.io" : "https://www.x.io", "https://x.co.kr", "https://example.com",
    ]);
  }
});

describe("room transcript reads like a 1:1 chat", () => {
  const day = 86_400_000;
  const line = (id: string, at: number, extra: Partial<RoomLine> = {}): RoomLine => ({ id, at, author: { kind: "person", id: "p1", name: "Mina" }, text: `text ${id}`, files: [], ...extra });
  async function show(lines: RoomLine[], onReply = vi.fn()) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, { onReply, lines, mine: () => false, base: "/api/rooms/r1", label: "Room" }))));
    return host;
  }

  it("carries the 1:1 message hooks, so skins, hairlines and Korean breaks reach every line", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      onReply: () => {}, base: "/api/rooms/r1", label: "Room", mine: (each) => each.author.kind === "host",
      lines: [
        line("own", Date.now(), { author: { kind: "host", id: "host", name: "Edward" } }),
        line("peer", Date.now()),
        line("bot", Date.now(), { author: { kind: "bot", id: "b1", name: "Wink" } }),
      ],
    }))));
    expect(["own", "peer", "bot"].map((id) => host.querySelector<HTMLElement>(`[data-mid="${id}"]`)!.dataset.orbitMessage)).toEqual(["user", "peer", "bot"]);
    for (const id of ["own", "peer", "bot"]) expect(host.querySelector(`[data-mid="${id}"] [data-orbit-message-body] > [data-orbit-message-content]`)).not.toBeNull();
  });

  it("puts a teammate's initials beside their name", async () => {
    const host = await show([line("m1", Date.now())]);
    const label = [...host.querySelectorAll<HTMLElement>("div")].find((each) => each.lastElementChild?.textContent === "Mina" && each.childElementCount === 2)!;
    expect(label.firstElementChild!.textContent).toBe("M");
  });

  it("greets an empty room with its name and members, like a fresh 1:1", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      onReply: () => {}, lines: [], mine: () => false, base: "/api/rooms/r1", label: "Room",
      empty: { name: "Design team", members: ["Edward", "민아"] },
    }))));
    const empty = host.querySelector<HTMLElement>("[data-room-empty]")!;
    expect(empty.textContent).toContain("Design team");
    expect(empty.textContent).toContain("Edward, 민아");
    expect(empty.querySelector("[data-room-picture]")).not.toBeNull();
  });

  it("copies and replies from the hover row", async () => {
    const onReply = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const host = await show([line("m1", Date.now())], onReply);
    await act(async () => host.querySelector<HTMLElement>('[data-mid="m1"] button[aria-label="Copy message"]')!.click());
    expect(writeText).toHaveBeenCalledWith("text m1");
    await act(async () => host.querySelector<HTMLElement>('[data-mid="m1"] button[aria-label="Reply to message"]')!.click());
    expect(onReply.mock.calls[0][0].id).toBe("m1");
  });

  it("shows the 1:1 timestamp with its full date tip", async () => {
    const host = await show([line("m1", Date.now())]);
    const stamp = host.querySelector<HTMLButtonElement>('[data-mid="m1"] button.tabular-nums')!;
    await act(async () => stamp.focus());
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  it("separates days like a 1:1 chat", async () => {
    const now = Date.now();
    const host = await show([line("a", now - 3 * day), line("b", now - 3 * day + 1000), line("c", now)]);
    expect(host.querySelectorAll("[data-day-separator]")).toHaveLength(2);
    expect(host.textContent).toContain("Today");
  });

  it.each(["cold", "cached"])("opens a %s joined room at the newest rows and reveals cached history before paging", async (open) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("Image", class { src = ""; });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const loadOlder = vi.fn<(beforeCommit: () => void) => void>();
    const picture = (id: string) => ({ id, name: id + ".png", bytes: 10, type: "image/png" });
    const history = Array.from({ length: 200 }, (_, i) => line(String(i), i));
    history[0].files = [picture("first")];
    history[199].files = [picture("last")];
    history[199].replyToId = "0";
    const render = (lines: RoomLine[]) => act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      lines, mine: () => false, base: "/api/joined/rooms/r1", label: "Room", onReply: () => {}, hasMore: true, loadOlder,
    }))));
    if (open === "cold") await render([]);
    await render(history);
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    const rows = () => pane.querySelectorAll("[data-mid]");
    expect(rows()).toHaveLength(TRANSCRIPT_TAIL_SIZE);
    const last = pane.querySelector<HTMLElement>('[data-mid="199"]')!;
    // Like a 1:1 chat, every row but the newest can be skipped while it is off screen.
    const settled = () => [...rows()].filter((row) => !row.parentElement!.hasAttribute("data-settled")).map((row) => row.getAttribute("data-mid"));
    expect(settled()).toEqual(["199"]);
    expect(last.textContent).toContain("text 0");
    await act(async () => last.querySelector<HTMLElement>('[aria-label="Preview attached image last.png"]')!.click());
    expect(document.querySelector("[data-viewer-previous]")).not.toBeNull();
    await act(async () => document.querySelector<HTMLElement>("[data-viewer-close]")!.click());
    await render([...history, line("200", 200)]);
    expect(pane.querySelector('[data-mid="199"]')).toBe(last);
    expect(settled()).toEqual(["200"]);
    const scrollUp = () => act(async () => {
      pane.scrollTop = 0;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    while (rows().length < 201) {
      const count = rows().length;
      await scrollUp();
      expect(rows().length).toBeGreaterThan(count);
      expect(loadOlder).not.toHaveBeenCalled();
    }
    await scrollUp();
    expect(loadOlder).toHaveBeenCalledOnce();
    await act(async () => loadOlder.mock.calls[0][0]());
    await render([line("older", -1), ...history, line("200", 200)]);
    expect(pane.querySelector('[data-mid="older"]')).not.toBeNull();
  });

  it("measures a short window's rows the same at the bottom and just above it", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const host = await show(Array.from({ length: TRANSCRIPT_TAIL_SIZE }, (_, i) => line(String(i), i)));
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    Object.defineProperties(pane, { scrollHeight: { value: 4000, configurable: true }, clientHeight: { value: 600, configurable: true } });
    const scroll = (top: number) => act(async () => {
      pane.dispatchEvent(Object.assign(new Event("wheel", { bubbles: true }), { deltaY: top - pane.scrollTop }));
      pane.scrollTop = top;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const measured = () => pane.hasAttribute("data-compact-transcript");
    await scroll(3400);
    const following = measured();
    await scroll(3280);
    expect(pane.style.overflowAnchor).toBe("auto");
    expect(measured()).toBe(following);
    await scroll(3400);
    expect(pane.style.overflowAnchor).toBe("none");
    expect(measured()).toBe(following);
  });

  it("opens room pictures in the shared viewer with next", async () => {
    vi.stubGlobal("Image", class { src = ""; });
    const picture = (id: string) => ({ id, name: `${id}.png`, bytes: 10, type: "image/png" });
    const host = await show([line("a", Date.now(), { text: "", files: [picture("one")] }), line("b", Date.now(), { text: "", files: [picture("two")] })]);
    await act(async () => host.querySelector<HTMLElement>('[data-mid="a"] [aria-label="Preview attached image one.png"]')!.click());
    expect(document.querySelector("[data-viewer-next]")).not.toBeNull();
  });

  it("jumps back to the latest line after scrolling up", async () => {
    const host = await show([line("a", Date.now()), line("b", Date.now())]);
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    let top = 500;
    Object.defineProperties(pane, {
      clientHeight: { get: () => 500 }, scrollHeight: { get: () => 1000 },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(500, value); } },
    });
    expect(host.querySelector("[data-jump-latest]")).toBeNull();
    const wheel = new Event("wheel", { bubbles: true });
    Object.defineProperty(wheel, "deltaY", { value: -100 });
    await act(async () => pane.dispatchEvent(wheel));
    top = 100;
    await act(async () => pane.dispatchEvent(new Event("scroll", { bubbles: true })));
    await act(async () => host.querySelector<HTMLElement>("[data-jump-latest]")!.click());
    expect(top).toBe(500);
    expect(host.querySelector("[data-jump-latest]")).toBeNull();
  });
});

describe("room activity jumps", () => {
  const line = (n: number, mine = false): RoomLine => ({
    id: "r" + n, at: n, author: mine ? { kind: "host", name: "Lee", id: "host" } : { kind: "bot", name: "Nova", id: "nova" },
    files: [], text: "Line " + n,
  });
  const room = async (joined: boolean, count: number) => {
    vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const jumpRef = { current: null as ((id: string | null) => void) | null };
    const loadOlder = vi.fn<(before: () => void, fail?: () => void) => void>();
    const lines = Array.from({ length: count }, (_, n) => line(n + 1));
    const render = () => act(async () => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
      lines: lines.slice(), mine: row => row.author.kind === "host", label: "Chat", onReply: vi.fn(), jumpRef, hasMore: true, loadOlder,
      base: joined ? "/api/joined/rooms/one" : "/api/rooms/one",
    }))));
    await render();
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    const rows = () => [...pane.querySelectorAll<HTMLElement>("[data-mid]")].map(row => Number(row.dataset.mid!.slice(1)));
    Object.defineProperties(pane, {
      clientHeight: { value: 300 },
      scrollHeight: { get: () => rows().length * 80 },
    });
    const scroll = (top: number) => act(async () => {
      pane.scrollTop = top;
      pane.dispatchEvent(new Event("scroll"));
    });
    const jump = (id: string | null) => act(async () => jumpRef.current!(id));
    return { pane, host, render, lines, jump, loadOlder, rows, scroll };
  };

  it.each([true, false])("follows the newest reply when rows settle on reopening (joined=%s)", async joined => {
    const { host, lines, render, jump } = await room(joined, 50);
    await jump("r1");
    await act(async () => root!.render(null));
    lines.push(line(51));
    await render();
    const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
    let top = 0;
    let height = 3000;
    Object.defineProperties(pane, {
      clientHeight: { value: 300 },
      scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(height - 300, value); } },
    });
    await act(async () => resize());
    expect(pane.querySelector("[data-mid=r51]")).not.toBeNull();
    expect(top).toBe(2700);
    // Native anchoring moves up when a row above shrinks as much as the reply below grows.
    if (pane.style.overflowAnchor !== "none") top -= 160;
    await act(async () => pane.dispatchEvent(new Event("scroll")));
    height += 80;
    lines.push(line(52));
    await render();
    expect(pane.querySelector("[data-mid=r52]")).not.toBeNull();
    expect(top).toBe(2780);
    expect(host.querySelector("[data-jump-latest]")).toBeNull();
  });

  it.each([true, false])("bounds an old jump and advances through every line to the end (joined=%s)", async joined => {
    const { pane, jump, rows, scroll } = await room(joined, 600);
    await jump("r1");
    expect(rows()[0]).toBe(1);
    expect(rows().length).toBeLessThanOrEqual(240);
    const seen = new Set(rows());
    while (rows().at(-1)! < 600) {
      const end = rows().at(-1)!;
      await scroll(pane.scrollHeight / 2);
      await scroll(pane.scrollHeight - pane.clientHeight);
      expect(rows()[0]).toBeLessThanOrEqual(end);
      expect(rows().at(-1)).toBeGreaterThan(end);
      expect(rows().length).toBeLessThanOrEqual(240);
      for (const id of rows()) seen.add(id);
    }
    expect(seen.size).toBe(600);
    await scroll(0);
    expect(rows()[0]).toBeLessThan(600 - TRANSCRIPT_TAIL_SIZE);
  });

  it("marks the full room row outside the contained bubble", async () => {
    const { pane, jump } = await room(true, 5);
    await jump("r2");
    const target = pane.querySelector<HTMLElement>("[data-mid=r2]")!;
    expect(target.classList.contains("ring-2")).toBe(true);
    expect(target.classList.contains("px-3")).toBe(true);
    expect(target.querySelector(".ring-2")).toBeNull();
  });

  it.each(["latest", "send"])("returns from an old jump to the live tail on %s", async how => {
    const { host, rows, jump, lines, render } = await room(true, 300);
    await jump("r1");
    expect(rows()).not.toContain(300);
    if (how === "latest") await act(async () => host.querySelector<HTMLElement>("[data-jump-latest]")!.click());
    else await jump(null);
    expect(rows().length).toBeLessThanOrEqual(TRANSCRIPT_TAIL_SIZE);
    if (how === "send") { lines.push(line(301, true)); await render(); }
    expect(rows().at(-1)).toBe(lines.length);
    expect(host.querySelector("[data-jump-latest]")).toBeNull();
  });

  it.each(["failure", "scroll", "latest", "send"])("drops a pending jump after %s even if the row later arrives", async how => {
    const { host, lines, jump, render, scroll, loadOlder } = await room(true, 5);
    if (how === "latest") {
      await scroll(150);
      await scroll(84);
    }
    await jump("r0");
    expect(loadOlder).toHaveBeenCalledOnce();
    if (how === "failure") await act(async () => loadOlder.mock.calls[0][1]?.());
    if (how === "scroll") await scroll(95);
    if (how === "latest") await act(async () => host.querySelector<HTMLElement>("[data-jump-latest]")!.click());
    if (how === "send") { await jump(null); lines.push(line(6, true)); await render(); }
    lines.unshift(line(0));
    await render();
    expect(document.activeElement?.getAttribute("data-mid")).not.toBe("r0");
    expect(host.querySelector("[data-mid=r0] .ring-2, [data-mid=r0].ring-2")).toBeNull();
  });
});

/** A group on a phone that shows ten of its rows. */
function phoneRoom(base: string, total: number) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const inTranscript = (px: (el: HTMLElement) => number) => function (this: HTMLElement) { return this.hasAttribute("data-orbit-transcript") ? px(this) : 0; };
  const phone = [
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList),
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(inTranscript(() => 700)),
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(inTranscript((el) => el.querySelectorAll("[data-mid]").length * 70)),
  ];
  const lines: RoomLine[] = Array.from({ length: total }, (_, i) => ({ id: "m" + i, at: i + 1, author: { kind: "host", id: "host", name: "Mora" }, text: "Parcel " + i, files: [] }));
  const jumpRef: { current: ((id: string | null) => void) | null } = { current: null };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const show = (count: number) => root!.render(createElement(I18nProvider, null, createElement(TeamRoomTranscript, {
    lines: lines.slice(0, count), mine: () => true, base, label: "Room", onReply: () => {}, jumpRef,
  })));
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-mid]")];
  return { host, jumpRef, show, rows, done: () => { for (const spy of phone) spy.mockRestore(); } };
}

it.each(["/api/rooms/r1", "/api/joined/rooms/r1"])("keeps what is on the phone screen mounted after a send in %s", async (base) => {
  const { host, jumpRef, show, rows, done } = phoneRoom(base, 31);
  await act(async () => show(30));
  const onScreen = rows().slice(-10);
  expect(onScreen).toHaveLength(10);
  await act(async () => { jumpRef.current!(null); show(31); });
  expect(host.querySelector('[data-mid="m30"]')).not.toBeNull();
  expect(onScreen.filter((el) => !el.isConnected).map((el) => el.dataset.mid)).toEqual([]);
  done();
});

it.each(["/api/rooms/r1", "/api/joined/rooms/r1"])("draws only a phone screen of rows after a send from far up in %s", async (base) => {
  const { host, jumpRef, show, rows, done } = phoneRoom(base, 101);
  await act(async () => show(100));
  await act(async () => jumpRef.current!("m8"));
  const before = new Set(rows());
  expect([...before].some((el) => el.dataset.mid === "m8")).toBe(true);
  await act(async () => { jumpRef.current!(null); show(101); });
  expect(host.querySelector('[data-mid="m100"]')).not.toBeNull();
  const fresh = rows().filter((el) => !before.has(el)).length;
  expect(fresh).toBeGreaterThanOrEqual(10);
  expect(fresh).toBeLessThanOrEqual(13);
  done();
});
