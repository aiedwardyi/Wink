// getwink.dev/<name>-<code>: asks the relay which PC the link leads to and hands over to that PC's own guest page.
import { readShortLink } from "../shared/link-name";
import { VISITOR_PAGE } from "../shared/visitors";
import { BUSY_MS, pause, type Wait } from "../src/guest/door";
import { followTheme } from "../src/guest/seat";
import { locale, say, waitWords } from "../src/guest/words";
import "../src/guest/guest.css";

const BASE = "app.getwink.dev";
const LABEL_RE = /^[a-z2-7]{16}$/;
const ANSWER_MS = 15_000;

type Way = { label: string; online: boolean } | "ended" | "off" | Wait;

const words = document.querySelector<HTMLElement>(".door-words")!;
const request = (url: string, more: RequestInit = {}) => fetch(url, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(ANSWER_MS), ...more });

function tell(text: string) {
  if (words.textContent !== text) words.textContent = text;
}

/** The last word on a link, with a line about Wink under it. */
function finish(text: string) {
  tell(text);
  const about = document.createElement("aside");
  about.className = "wink-card";
  const line = document.createElement("p");
  line.textContent = say("wink");
  const site = document.createElement("a");
  Object.assign(site, { href: `/?${locale === "ko" ? "lang=ko&" : ""}utm_source=guest-link`, target: "_blank", rel: "noopener noreferrer", textContent: say("see") });
  about.append(line, site);
  words.after(about);
}

async function ask(name: string, tag: string): Promise<Way> {
  try {
    const answer = await request(`https://relay.${BASE}/v1/links/${name}/${tag}`);
    if (answer.status === 404) return "ended";
    if (answer.status === 410) return "off";
    if (answer.status === 429) return "busy";
    const { label, online } = await answer.json() as { label?: unknown; online?: unknown };
    return answer.ok && typeof label === "string" && LABEL_RE.test(label) ? { label, online: online === true } : "away";
  } catch {
    return navigator.onLine === false ? "offline" : "away";
  }
}

/** A PC that just fell asleep is still online for the relay, and the browser would show its own error there. */
const answers = (page: string) => request(page, { mode: "no-cors" }).then(() => true, () => false);

/** The PC behind a link, for a guest who comes back while the relay is full. No secret in it. */
const way = {
  read(key: string) {
    try {
      const label = localStorage.getItem(key) ?? "";
      return LABEL_RE.test(label) ? label : null;
    } catch {
      return null;
    }
  },
  keep(key: string, label: string) {
    try {
      localStorage.setItem(key, label);
    } catch {}
  },
};

async function run(name: string, code: string) {
  const tag = code.slice(0, 2);
  const key = `wink-guest-way:${name}.${tag}`;
  tell(say("reach"));
  for (;;) {
    const found = await ask(name, tag);
    if (found === "off") return finish(say("switchedOff"));
    if (found === "ended") return finish(say("endedNobody"));
    const label = typeof found === "object" ? found.online && found.label : found === "busy" && way.read(key);
    const page = `https://${label}.${BASE}${VISITOR_PAGE}`;
    if (label && await answers(page)) {
      way.keep(key, label);
      return location.replace(`${page}#${name}.${code}`);
    }
    tell(waitWords(typeof found === "object" ? "away" : found));
    do await pause(BUSY_MS, new AbortController().signal);
    while (document.visibilityState === "hidden");
  }
}

document.documentElement.lang = locale;
followTheme();
window.addEventListener("hashchange", () => location.reload());
// A PC on 1.0.360 writes a # before the code.
const link = readShortLink(location.pathname.replace(/\/$/, "") + location.hash.replace("#", "-")) ?? readShortLink(location.pathname);
// No foreign page may put ours in a frame of its own.
if (window.top === window) {
  if (link) void run(link.name, link.code);
  else finish(say("halfLink"));
}
