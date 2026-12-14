import type { Page } from "playwright";
import type { ModelSelection } from "../../../src/state/store-types.ts";
import { buildNativeShell } from "../chat/shell-build.ts";
import { threadUrl, type bindThread } from "../inner/mount.ts";

export async function createDisplay(selection: ModelSelection) {
  const bundle = await buildNativeShell();
  return async ({ page, host, threadId }: {page: Page; host: ReturnType<typeof bindThread>; threadId: string}) => {
    if (host.url !== threadUrl(host.origin, host.environmentId, threadId) || page.url() !== "about:blank") {
      throw new Error("Expected the assigned native page");
    }
    // T3's capture listener can open its picker even when the stock trigger is hidden.
    await page.addInitScript(url => {
      if (window !== top || location.href !== url) return;
      window.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || !event.ctrlKey || !event.shiftKey || event.altKey ||
            event.metaKey || !["KeyM", "KeyE"].includes(event.code) || location.href !== url) return;
        const chip = document.querySelector('#root[data-wink-inner] [data-wink-picker] button:has([data-model-label])');
        if (!chip) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat || chip.closest("[inert]")) return;
        window.dispatchEvent(new Event(chip.ariaExpanded === "true" ? "orbit:close-model-picker" : "orbit:open-model-picker"));
      }, true);
    }, host.url);
    const options = JSON.stringify({ labMode: "native", url: host.url, environmentId: host.environmentId,
      threadId, name: "Wink", selection });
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
