// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { stayInThread } from "./t3-screen";
import { focusChatResult } from "./chat-result";

afterEach(() => document.body.replaceChildren());

function fixture() {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!;
  const row = doc.createElement("div");
  row.dataset.messageId = "saved-match";
  row.scrollIntoView = vi.fn();
  return { doc, row };
}

it("lands on the selected saved message after the conversation opens", async () => {
  const { doc, row } = fixture();
  const landed = vi.fn();
  const cancel = focusChatResult(doc, "match", landed);
  doc.body.append(row);
  await vi.waitFor(() => expect(landed).toHaveBeenCalledOnce());
  expect(row.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  cancel();
});

it("matches a live message by thread and message id, never by repeated text", async () => {
  const { doc, row } = fixture();
  row.dataset.messageId = "duplicate";
  const target = row.cloneNode() as HTMLElement;
  target.dataset.messageId = "match";
  target.scrollIntoView = vi.fn();
  doc.body.append(row, target);
  const thread = decodeURIComponent(doc.location.pathname.split("/").at(-1)!);
  const id = createHash("sha256").update(JSON.stringify([thread, "match"])).digest("hex");
  const cancel = focusChatResult(doc, id, vi.fn());
  await vi.waitFor(() => expect(target.scrollIntoView).toHaveBeenCalledOnce());
  expect(row.scrollIntoView).not.toHaveBeenCalled();
  cancel();
});

it("asks the page's list for a result whose row is not mounted", async () => {
  const { doc, row } = fixture();
  const viewport = doc.body.appendChild(doc.createElement("div"));
  viewport.dataset.assistantCitationViewport = "true";
  const list = viewport.appendChild(doc.createElement("div"));
  list.className = "messages-timeline-scroll";
  const onSelect = vi.fn(() => { list.append(row); });
  const onLoadEarlier = vi.fn(() => show(["saved-match", "saved-last"], false));
  function show(ids: string[], hasMoreHistory: boolean) {
    Object.assign(viewport, { __reactProps$test: { children: [
      { props: { data: ids.map(id => ({ kind: "message", message: { id } })),
        ListHeaderComponent: { props: { children: [{ props: { hasMoreHistory, loading: false, onLoadEarlier } }] } } } },
      { props: { items: ids.map((_, rowIndex) => ({ rowIndex })), onSelect } },
    ] } });
  }
  show(["saved-last"], true);
  const landed = vi.fn();
  const cancel = focusChatResult(doc, "match", landed);
  await vi.waitFor(() => expect(landed).toHaveBeenCalledOnce());
  expect(onLoadEarlier).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith({ rowIndex: 0 });
  expect(row.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  cancel();
});

it("keeps the search result in view when the saved reading position loads", async () => {
  const { doc, row } = fixture();
  const screen = "/api/t3/screen/search/thread/";
  const key = "wink:position:" + screen;
  Object.defineProperty(doc, "location", { value: new URL("/lab/thread", location.href) });
  doc.documentElement.dataset.winkScreen = screen;
  sessionStorage.setItem(key, JSON.stringify({ id: "saved-earlier", offset: 0 }));
  const stop = stayInThread(doc, "thread");
  const list = doc.createElement("div");
  list.className = "messages-timeline-scroll";
  const earlier = list.appendChild(doc.createElement("div"));
  earlier.dataset.messageId = "saved-earlier";
  earlier.getBoundingClientRect = () => DOMRect.fromRect({ y: 100 - list.scrollTop, height: 50 });
  row.scrollIntoView = () => { list.scrollTop = 500; };
  list.append(row);
  const landed = vi.fn();
  const cancel = focusChatResult(doc, "match", landed);
  try {
    doc.body.append(list);
    await vi.waitFor(() => expect(landed).toHaveBeenCalledOnce());
    // Restoration waits for three identical measurements after initial positioning.
    for (let i = 0; i < 6; i++) await new Promise(resolve => requestAnimationFrame(resolve));
    expect(list.scrollTop).toBe(500);
  } finally {
    cancel();
    stop();
    sessionStorage.removeItem(key);
  }
});

it.each(["wheel", "keydown"])("cancels a pending search jump on %s", async type => {
  const { doc, row } = fixture();
  const landed = vi.fn();
  const cancel = focusChatResult(doc, "match", landed);
  try {
    doc.body.dispatchEvent(new Event(type, { bubbles: true }));
    doc.body.append(row);
    for (let i = 0; i < 3; i++) await new Promise(resolve => doc.defaultView!.requestAnimationFrame(resolve));
    expect(row.scrollIntoView).not.toHaveBeenCalled();
    expect(landed).not.toHaveBeenCalled();
  } finally { cancel(); }
});

it("abandons pending jumps on a chat switch", async () => {
  const { doc, row } = fixture();
  const cancel = focusChatResult(doc, "match", vi.fn());
  cancel();
  doc.body.append(row);
  await Promise.resolve();
  expect(row.scrollIntoView).not.toHaveBeenCalled();
});

it("waits for the opening scroll before landing on a result", async () => {
  const { doc, row } = fixture();
  doc.body.append(row);
  const order: string[] = [];
  const cancel = focusChatResult(doc, "match", () => order.push("result"));
  doc.defaultView!.requestAnimationFrame(() => order.push("opening"));
  await vi.waitFor(() => expect(order).toHaveLength(2));
  expect(order).toEqual(["opening", "result"]);
  cancel();
});
