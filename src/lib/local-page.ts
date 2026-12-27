// A page a bot runs on its PC: this PC's server says where the page is, then the address this device can open.
import { z } from "zod";

import { relayStatusUrl } from "./devices-setup";
import { pcOffline } from "./open-file";

const saidSchema = z.object({ here: z.literal(true), pc: z.string(), url: z.string(), why: z.enum(["app", "pc", "net"]) }).partial();

/** What stands under the link: the page comes from `pc`, or why it did not. */
export interface PageLine {
  pc?: string;
  why?: "app" | "pc" | "net" | "unreached" | "offline";
}

/** Whether this device gets through. Not asked over the relay, where a browser may ask the person first. */
const reaches = (url: string) => !/^(?:localhost|127\.0\.0\.1|.+\.ts\.net)$/.test(location.hostname)
  || fetch(new URL("/.wink-open", url), { mode: "no-cors", cache: "no-store" }).then(() => true, () => false);

/** A lost answer looks the same whether the phone or the PC is cut off. Only the PC's own proxy (502: Wink is closed there) and the relay know it is the PC. */
async function lost(res: Response | null): Promise<"unreached" | "offline"> {
  const url = res ? null : relayStatusUrl();
  const status = url && await fetch(url, { cache: "no-store", credentials: "omit" }).then((answer) => answer.json()).catch(() => null);
  return res?.status === 502 || status?.online === false ? "offline" : "unreached";
}

/** Opens it where a web link opens on this device. Call it inside the tap. */
export async function openLocalPage(threadId: string, row: string, href: string, say: (line: PageLine | null) => void): Promise<void> {
  // A tab opened after the answer is no longer a tap's and gets blocked. Wink's own windows hand an address to the browser at any time.
  const inApp = Boolean(window.ogb) || /\bElectron\//.test(navigator.userAgent);
  const tab = inApp ? null : window.open("", "_blank");
  if (tab) tab.opener = null;
  const go = (url: string) => {
    say(null);
    if (window.ogb?.openExternal) void window.ogb.openExternal(url).catch(() => {});
    else if (tab) tab.location.href = url;
    else if (inApp) location.href = url;
    else window.open(url, "_blank", "noopener,noreferrer");
  };
  const fail = (line: PageLine) => {
    tab?.close();
    say(line);
  };
  say(window.ogb ? null : {});
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/local-page`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ row, href }),
  }).catch(() => null);
  if (!window.ogb && pcOffline(res)) return fail({ why: await lost(res) });
  if (!res?.ok || !res.body) return go(href);
  let pc: string | undefined;
  let text = "";
  const lines = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await lines.read().catch(() => ({ done: true, value: undefined }));
    text += value ?? "";
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const said = saidSchema.parse(JSON.parse(text.slice(0, end)));
      text = text.slice(end + 1);
      if (said.here) return go(href);
      if (said.pc) say({ pc: pc = said.pc });
      if (said.why) return fail({ pc, why: said.why });
      if (said.url) return await reaches(said.url) ? go(said.url) : fail({ pc, why: "net" });
    }
    if (done) return fail(window.ogb ? { pc, why: "pc" } : { why: await lost(null) });
  }
}
