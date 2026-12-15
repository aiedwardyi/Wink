// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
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
