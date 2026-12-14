import type { Page } from "playwright";
import type { ModelSelection } from "../../../src/state/store-types.ts";
import { buildNativeShell } from "../chat/shell-build.ts";

export async function createDisplay(selection: ModelSelection) {
  const bundle = await buildNativeShell();
  return async ({ page, host, threadId }: {page: Page; host: {url: string}; threadId: string}) => {
    const url = new URL(host.url);
    if (url.origin !== "http://127.0.0.1:" + url.port || !url.port || url.search || url.hash ||
        !url.pathname.endsWith("/" + encodeURIComponent(threadId)) || page.url() !== "about:blank") {
      throw new Error("Expected the assigned native page");
    }
    const options = JSON.stringify({ labMode: "native", url: host.url, threadId, name: "Wink", selection });
    // Reload creates a new root. Wait for T3's own chat column before slotting it into Wink.
    await page.addInitScript({ content:
      "if (window === top && location.href === " + JSON.stringify(host.url) + ") {\n" +
      "document.addEventListener('DOMContentLoaded', () => {\n" +
      "const ready = () => document.querySelector('body > #root[data-wink-inner] [data-chat-column]');\n" +
      "const attach = () => { if (!ready()) return; observer.disconnect();\n" +
      bundle + "\nWinkDisplay.mountNativeShell(" + options + "); };\n" +
      "const observer = new MutationObserver(attach);\n" +
      "observer.observe(document.body, { childList:true, subtree:true, attributes:true, " +
      "attributeFilter:['data-wink-inner','data-chat-column'] }); attach();\n" +
      "}, {once:true}); }\n",
    });
  };
}
