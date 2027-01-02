// The short guest link, https://getwink.dev/<name>-<code>. The name part is made from the group's name.

import { TRUSTED_KOREAN, TRUSTED_WORDS } from "./trusted-words.ts";

export const GUEST_SITE = "https://getwink.dev";

const NAME_MIN = 3;
export const LINK_NAME_MAX = 32;
const SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** What follows the last hyphen: two characters the relay may know, six it never gets. */
export const LINK_CODE_LENGTH = 8;
export const LINK_CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const LINK_TAG_RE = /^[2-9a-hjkmnp-z]{2}$/;
export const LINK_CODE_RE = /^[2-9a-hjkmnp-z]{8}$/;
export const GUEST_SHORT_LINK_RE = /^https:\/\/getwink\.dev\/[a-z0-9-]{3,32}-[2-9a-hjkmnp-z]{8}$/;

/** First parts of addresses on getwink.dev that are, or may become, pages of the site. A real page wins over a link there, so no link takes one. */
export const SITE_PAGES: ReadonlySet<string> = new Set([
  "about", "account", "admin", "api", "app", "assets", "astra", "blog", "changelog", "contact", "docs", "download", "evals", "favicon", "features", "guest", "help",
  "index", "join", "legal", "login", "logout", "news", "og-halo", "pair", "press", "pricing", "privacy", "redo", "releases", "robots", "security", "settings", "signin",
  "signup", "sitemap", "status", "support", "terms", "wink", "www",
]);

/** Addresses of the site that joined after the first links. No new link takes one, and one that is out keeps it. */
const LATER_PAGES: ReadonlySet<string> = new Set(["classic", "github"]);

// Revised Romanization of Korean, in Unicode's order of the parts of a syllable.
const FIRST = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const MIDDLE = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const LAST = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];

function syllable(letter: string): string {
  const at = letter.charCodeAt(0) - 0xac00;
  return FIRST[Math.floor(at / 588)]! + MIDDLE[Math.floor((at % 588) / 28)]! + LAST[at % 28]!;
}

export const isLinkName = (name: string): boolean => name.length >= NAME_MIN && name.length <= LINK_NAME_MAX && SHAPE.test(name) && !SITE_PAGES.has(name);

/** Hangul in Latin letters, and only small letters, digits and single hyphens left. */
const plain = (text: string) => text.normalize("NFC").replace(/[가-힣]/g, syllable).normalize("NFKD").toLowerCase()
  .replace(/[\p{M}'’]/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const isTrusted = (part: string) => TRUSTED_WORDS.includes(part) || TRUSTED_KOREAN.some((word) => plain(word) === part);

/** What a new link may be called. A link that is out keeps its name when a word joins the list. */
export const mayNameLink = (name: string): boolean =>
  isLinkName(name) && !LATER_PAGES.has(name) && !name.split("-").some((part) => isTrusted(part) || isTrusted(part.replaceAll("0", "o").replaceAll("1", "l")));

function cut(name: string): string {
  if (name.length <= LINK_NAME_MAX) return name;
  const end = name.lastIndexOf("-", LINK_NAME_MAX);
  return name.slice(0, end >= NAME_MIN ? end : LINK_NAME_MAX);
}

/** Always a name mayNameLink takes. */
export function linkName(text: string): string {
  const name = cut(plain(text)) || "group";
  return [name, `${name}-group`].find(mayNameLink) ?? "group";
}

export const shortLink = (name: string, code: string) => `${GUEST_SITE}/${name}-${code}`;

/** The name and the code in the path of a short link, typed by hand too. What a chat takes into the link behind them does not count, like a full stop, a Korean ending or one slash. */
export function readShortLink(path: string): { name: string; code: string } | null {
  const [, name = "", code = ""] = /^\/([a-z0-9-]+)-([2-9a-hjkmnp-z]{8})(?![a-z0-9-])[^/]*\/?$/.exec(path.toLowerCase()) ?? [];
  return isLinkName(name) ? { name, code } : null;
}
