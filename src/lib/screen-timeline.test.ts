// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { screenTimeline } from "./screen-timeline";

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
  function show(ids: string[], more = false, currentIndex = 0) {
    const data = ids.flatMap(id => [{ kind: "event" }, { kind: "message", message: { id } }]);
    const items = ids.map((id, i) => ({ id: "message:" + id, rowIndex: i * 2 + 1 }));
    const header = { props: { hasMoreHistory: more, loading: false, onLoadEarlier: earlier } };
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

it("corrects the old page anchor when a jump loads earlier turns", async () => {
  const { timeline, show, earlier, select, list } = page([]);
  show(["saved-tail"], true);
  timeline.jump("first");
  expect(earlier).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  show(["saved-middle", "saved-tail"], true);
  await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(2));
  show(["saved-first", "saved-middle", "saved-tail"]);
  const row = list.appendChild(document.createElement("div"));
  row.dataset.messageId = "saved-first";
  list.scrollTop = 400;
  row.getBoundingClientRect = () => new DOMRect(0, 224 - list.scrollTop, 200, 40);
  await vi.waitFor(() => expect(select).toHaveBeenCalledWith(expect.objectContaining({ rowIndex: 1 })));
  await vi.waitFor(() => expect(list.scrollTop).toBe(200));
  expect(select).toHaveBeenCalledOnce();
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
