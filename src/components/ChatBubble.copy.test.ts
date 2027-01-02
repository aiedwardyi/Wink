// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ dispatch: vi.fn() }));

// oxlint-disable-next-line anti-slop/no-module-mocking -- records what the button reports; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useOptionalStoreDispatch: () => mock.dispatch }));

import { CopyButton } from "./ChatBubble";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  mock.dispatch.mockReset();
  document.body.innerHTML = "";
});

async function click(writeText: (() => Promise<void>) | undefined) {
  vi.stubGlobal("navigator", { ...navigator, clipboard: writeText && { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(CopyButton, { text: "hello" })));
  await act(async () => host.querySelector("button")!.click());
  const checked = Boolean(host.querySelector(".text-success"));
  await act(async () => root.unmount());
  return checked;
}

describe("CopyButton", () => {
  it("shows the check once the clipboard took the text", async () => {
    expect(await click(async () => {})).toBe(true);
    expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { name: "refused", writeText: async () => { throw new DOMException("denied", "NotAllowedError"); } },
    { name: "missing", writeText: undefined },
  ])("reports a copy the clipboard $name instead of a check", async ({ writeText }) => {
    expect(await click(writeText)).toBe(false);
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "error", message: "Couldn't copy. Try again." });
  });
});
