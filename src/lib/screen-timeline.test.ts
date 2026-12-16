// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { screenTimeline, watchPosition } from "./screen-timeline";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function page(ids: string[]) {
  const viewport = document.createElement("div");
  viewport.dataset.assistantCitationViewport = "true";
  document.body.append(viewport);
  const list = document.createElement("div");
  list.className = "messages-timeline-scroll";
  viewport.append(list);
  const select = vi.fn();
  const earlier = vi.fn();
  const end = document.createElement("button");
  end.dataset.scrollToEnd = "true";
  viewport.append(end);
  function show(ids: string[], more = false, currentIndex = 0, gaps: { cursor: string; seamItemId: string }[] = []) {
    const data = ids.flatMap(id => [{ kind: "event" }, { kind: "message", message: { id } }]);
    const items = ids.map((id, i) => ({ id: "message:" + id, rowIndex: i * 2 + 1 }));
    const header = { props: { hasMoreHistory: more, loading: false, onLoadEarlier: earlier, gaps } };
    Object.assign(viewport, { __reactProps$test: { children: [
      null, { props: { data, ListHeaderComponent: { props: { children: [null, header, null] } } } },
      { props: { items, currentIndex, onSelect: select } },
    ] } });
  }
  show(ids);
  return { viewport, list, show, select, earlier, end, timeline: screenTimeline(list, "page") };
}

it("uses the page's row index for both saved and new messages without secure-context APIs", () => {
  vi.stubGlobal("crypto", {});
  const { show, timeline, select } = page(["saved-old", "new"]);
  const id = createHash("sha256").update(JSON.stringify(["page", "new"])).digest("hex");
  expect(timeline.current()).toBe("old");
  timeline.jump("old");
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ rowIndex: 1 }));
  show(["saved-old", "new"], false, 1);
  expect(timeline.current()).toBe(id);
  timeline.jump(id);
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ rowIndex: 3 }));
});

it("reads the mounted turn in a gap between rows while the page still reports the old turn", () => {
  const ids = ["saved-old", "saved-here", "saved-next"];
  const { timeline, list, show } = page(ids);
  list.getBoundingClientRect = () => new DOMRect(0, 100, 600, 700);
  function mount(id: string, top: number) {
    const row = list.appendChild(document.createElement("div"));
    row.dataset.messageId = id;
    row.dataset.messageRole = "user";
    row.getBoundingClientRect = () => new DOMRect(0, top, 500, 60);
    return row;
  }
  mount("saved-next", 275);
  const current = mount("saved-here", 35);
  mount("saved-old", -40425);
  expect(timeline.current()).toBe("here");
  current.getBoundingClientRect = () => new DOMRect(0, 131, 500, 88.75);
  expect(timeline.current()).toBe("here");
  current.remove();
  show(ids, false, 1);
  expect(timeline.current()).toBe("here");
});

it("holds the highlighted words inside a long paste and releases them on a new query", () => {
  const { list } = page(["saved-paste"]);
  Object.defineProperty(list, "clientHeight", { value: 820 });
  list.scrollTop = 2400;
  const row = list.appendChild(document.createElement("div"));
  row.dataset.messageId = "saved-paste";
  row.textContent = "search here";
  row.getBoundingClientRect = () => new DOMRect(0, 151 - list.scrollTop, 600, 4000);
  const range = document.createRange();
  range.selectNodeContents(row);
  range.setStart(row.firstChild!, 0);
  let offset = 2997;
  range.getBoundingClientRect = () => new DOMRect(0, offset - list.scrollTop, 40, 16);
  const active = new Set<Range>();
  const win = document.defaultView!;
  const css = win.CSS;
  const original = Object.getOwnPropertyDescriptor(win, "CSS");
  Object.defineProperty(win, "CSS", { configurable: true, value: css });
  Object.defineProperty(css, "highlights", { configurable: true, value: new Map([["t3-thread-find-active", active]]) });
  const bar = document.body.appendChild(document.createElement("input"));
  bar.dataset.threadFindBar = "";
  const stop = watchPosition(list);
  try {
    bar.dispatchEvent(new Event("input", { bubbles: true }));
    active.add(range);
    list.dispatchEvent(new Event("scroll"));
    offset += 356;
    list.dispatchEvent(new Event("scroll"));
    expect(range.getBoundingClientRect().top).toBe(597);
    bar.dispatchEvent(new Event("input", { bubbles: true }));
    list.dispatchEvent(new Event("scroll"));
    list.scrollTop = 800;
    list.dispatchEvent(new Event("scroll"));
    expect(list.scrollTop).toBe(800);
  } finally {
    stop();
    Reflect.deleteProperty(css, "highlights");
    if (original) Object.defineProperty(win, "CSS", original);
    else Reflect.deleteProperty(win, "CSS");
  }
});

it("keeps a selected message through measurement and recycling until the reader scrolls", () => {
  const { list, timeline, show, select } = page(["saved-first", "saved-next"]);
  const stop = watchPosition(list);
  try {
    let top = 24;
    const row = list.appendChild(document.createElement("div"));
    row.dataset.messageId = "saved-first";
    row.getBoundingClientRect = () => new DOMRect(0, top - list.scrollTop, 200, 40);
    timeline.jump("first");
    top += 320;
    list.dispatchEvent(new Event("scroll"));
    expect(list.scrollTop).toBe(320);
    row.remove();
    show(["saved-older", "saved-first", "saved-next"]);
    list.dispatchEvent(new Event("scroll"));
    expect(select).toHaveBeenLastCalledWith({ rowIndex: 3 });
    list.append(row);
    top += 800;
    list.dispatchEvent(new Event("scroll"));
    expect(list.scrollTop).toBe(1120);
    list.dispatchEvent(new Event("wheel"));
    list.scrollTop += 81;
    list.dispatchEvent(new Event("scroll"));
    expect(list.scrollTop).toBe(1201);
  } finally {
    stop();
  }
});

it("corrects the old page anchor when a jump loads earlier turns", async () => {
  const { timeline, show, earlier, select, list } = page([]);
  show(["saved-tail"], true);
  timeline.jump("first");
  expect(earlier).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  show(["saved-middle", "saved-tail"], true);
  await new Promise(resolve => requestAnimationFrame(resolve));
  expect(earlier).toHaveBeenCalledOnce();
  expect(earlier).toHaveBeenCalledWith("saved-first");
  show(["saved-first", "saved-middle", "saved-tail"]);
  const row = list.appendChild(document.createElement("div"));
  row.dataset.messageId = "saved-first";
  list.scrollTop = 400;
  row.getBoundingClientRect = () => new DOMRect(0, 224 - list.scrollTop, 200, 40);
  await vi.waitFor(() => expect(select).toHaveBeenCalledWith(expect.objectContaining({ rowIndex: 1 })));
  await vi.waitFor(() => expect(list.scrollTop).toBe(200));
  expect(select).toHaveBeenCalledOnce();
});

it("requests a linked turn directly even when only an internal gap remains", () => {
  const { timeline, show, earlier, list } = page([]);
  show(["saved-first", "saved-last"], false, 0, [{ cursor: "missing", seamItemId: "saved-last" }]);
  list.ownerDocument.winkRows = new Map([["linked", { id: "target" }]]);
  timeline.jump("target");
  expect(earlier).toHaveBeenCalledWith("linked");
  timeline.cancel();
  delete list.ownerDocument.winkRows;
});

it("loads the approaching side of a gap and ignores gaps crossed on the way to the live end", () => {
  const { list, show } = page([]);
  show(["saved-a", "saved-b", "saved-y", "saved-z"], false, 0, [{ cursor: "gap", seamItemId: "saved-y" }]);
  Object.defineProperties(list, { clientHeight: { value: 600 }, scrollHeight: { value: 2400 } });
  const row = list.appendChild(document.createElement("div"));
  row.dataset.messageRole = "user";
  row.getBoundingClientRect = () => new DOMRect(0, 10, 240, 60);
  const direction = () => list.ownerDocument.winkHistoryAfter!("gap");
  row.dataset.messageId = "saved-a";
  expect(direction()).toBe("saved-b");
  row.dataset.messageId = "saved-z";
  expect(direction()).toBeUndefined();
  list.scrollTop = 1800;
  expect(direction()).toBeNull();
});

it("requests an instant jump only for the selection and restores the frame even on failure", () => {
  const { timeline, select } = page(["saved-one"]);
  const media = window.matchMedia;
  select.mockImplementation(() => {
    expect(window.matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    expect(window.matchMedia("(max-width: 10px)").matches).toBe(false);
    throw new Error("List closed");
  });
  expect(() => timeline.jump("one")).toThrow("List closed");
  expect(window.matchMedia).toBe(media);
});

it("latest and a chat switch both cancel a pending jump", () => {
  vi.useFakeTimers();
  try {
    const { timeline, show, end, select } = page([]);
    const click = vi.spyOn(end, "click");
    show(["saved-tail"], true);
    timeline.jump("first");
    timeline.latest();
    expect(click).toHaveBeenCalledOnce();
    timeline.jump("first");
    timeline.cancel();
    show(["saved-first", "saved-tail"]);
    vi.runAllTimers();
    expect(select).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
