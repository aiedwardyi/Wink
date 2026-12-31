// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ dispatch: vi.fn() }));

// oxlint-disable-next-line anti-slop/no-module-mocking -- records what the person is told; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useOptionalStoreDispatch: () => mock.dispatch }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- plain pre instead of loading shiki in tests.
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

import { ChatMarkdown } from "./ChatMarkdown";
import { applyLocale } from "@/lib/i18n";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const told = { type: "error", message: "Couldn't copy. Try again." };
const refused = async () => { throw new Error("denied"); };

afterEach(() => {
  vi.unstubAllGlobals();
  mock.dispatch.mockReset();
  Reflect.deleteProperty(window, "ogb");
  document.body.innerHTML = "";
});

async function mount(props: { text: string; threadId?: string }, writeText: ((text: string) => Promise<void>) | undefined) {
  vi.stubGlobal("navigator", { ...navigator, clipboard: writeText && { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(ChatMarkdown, props)));
  return { host, unmount: () => act(async () => root.unmount()) };
}

describe("copy from a reply", () => {
  it("names both copy buttons and both spoiler actions in Korean", async () => {
    applyLocale("ko");
    const { host, unmount } = await mount({ text: "```ts\n" + "x\n".repeat(20) + "```\n\n~~answer~~" }, undefined);
    try {
      expect(host.querySelectorAll('button[title="코드 복사"]')).toHaveLength(2);
      const reveal = host.querySelector<HTMLButtonElement>('button[aria-label="스포일러 보기"]')!;
      expect(reveal.title).toBe("스포일러 보기");
      await act(async () => reveal.click());
      expect(host.querySelector<HTMLButtonElement>('button[aria-label="스포일러 숨기기"]')?.title).toBe("스포일러 숨기기");
    } finally {
      await unmount();
      applyLocale("en");
    }
  });

  it.each([
    { name: "took", writeText: async () => {}, checked: true },
    { name: "refused", writeText: refused, checked: false },
    { name: "does not have", writeText: undefined, checked: false },
  ])("shows the check on a code block only for a copy the clipboard took: $name", async ({ writeText, checked }) => {
    const { host, unmount } = await mount({ text: "```ts\nconst x = 1;\n```" }, writeText);
    const button = host.querySelector<HTMLButtonElement>('button[title="Copy code"]')!;
    await act(async () => button.click());
    expect(Boolean(button.querySelector(".text-success"))).toBe(checked);
    expect(mock.dispatch.mock.calls).toEqual(checked ? [] : [[told]]);
    await unmount();
  });

  it.each([
    { from: "link", text: "[notes.txt](C:/w/notes.txt)" },
    { from: "card", text: "Here it is:\n[notes.txt](<C:\\w\\notes.txt>)", threadId: "t1" },
  ])("says so when the path of a file $from was not copied", async ({ text, threadId }) => {
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
    const { host, unmount } = await mount({ text, threadId }, refused);
    await act(async () => void host.querySelector("[data-file-link], [data-show-card]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const copyPath = [...document.querySelectorAll<HTMLElement>("[data-file-menu] [role=menuitem]")].find((item) => item.textContent === "Copy path")!;
    await act(async () => copyPath.click());
    expect(mock.dispatch.mock.calls).toEqual([[told]]);
    await unmount();
  });
});
