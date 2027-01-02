// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { useRowsToPage } from "./thread-stream";

const live = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock("@/state/store", () => ({ useStreamSelect: (select: (stream: object) => unknown) => select({ streaming: { t1: live.text } }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("adds an App maker's running reply once its page link is whole, and never another chat's", async () => {
  const maker: Message[] = [{ id: "make", role: "user", kind: "text", text: "Make me something.", sendId: "app-maker-1", at: 1 }, { id: "pick", role: "user", kind: "text", text: "Pack", answersCard: "ideas", at: 2 }];
  const other: Message[] = [...maker, { ...maker[0]!, id: "u1", sendId: undefined }];
  const root = createRoot(document.createElement("div"));
  let rows: readonly Message[] = [];
  const Probe = ({ of }: { of: Message[] }) => { rows = useRowsToPage(of, "t1"); return null; };
  const read = async (text: string | undefined, of = maker) => {
    live.text = text;
    await act(async () => root.render(createElement(Probe, { of })));
    return rows.slice(of.length).map((row) => [row.id, row.text]);
  };
  const line = "Drawing a [pack](https://x.dev).\n[Your pack](<C:\\my work\\pack.html>)";
  expect(await read(undefined)).toEqual([]);
  expect(await read(line.slice(0, -2))).toEqual([]);
  expect(await read(line)).toEqual([["live-pick", line]]);
  const before = rows;
  expect(await read(line + " is ready. [Again](C:\\my\\pack.html)")).toEqual([["live-pick", line]]);
  expect(rows).toBe(before);
  expect(await read(line, [...maker, { ...maker[1]!, id: "more", answersCard: "size" }])).toEqual([["live-pick", line]]);
  expect(await read(line, other)).toEqual([]);
  await act(async () => root.unmount());
});
