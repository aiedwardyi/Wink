// What a guest reads of a line: a full path keeps only its last part, keys, tokens and group codes are masked.
import { redactSecretsInText } from "../../shared/redact.ts";
import { liveShortCodes } from "./invites.ts";

const WEB = /\bhttps?:\/\/[^\s<>"'`]+/gi;
/** Where a full path starts, up to and with the slash after its root. */
const ROOT = new RegExp([
  String.raw`file:\/+(?:[a-z]:[\\/]+)?`,
  String.raw`(?:\\{2,}[?.]\\+)?(?<![a-z0-9])[a-z]:[\\/]+`,
  String.raw`(?<![\\\w])\\{2,}(?:[?.]\\+)?(?=[\w.$-]+\\)`,
  String.raw`(?<![\w~/\\.:])\/{2}(?=[\w.$-]+\/)`,
  String.raw`(?<![\w~/\\.])(?:~(?:[a-z][\w.-]*)?|\$(?:env:)?[a-z_]\w*|\$\{\w+\}|%\w+(?:\(x86\))?%)[\\/]+`,
  String.raw`(?<![\w~/\\.])\/(?:[a-z]|home|users|root|mnt|media|tmp|var|etc|opt|usr|srv|run|dev|proc|sys|boot|bin|sbin|lib|lib64|snap|nix|cygdrive|private|volumes|applications|library|system|network|storage|sdcard|workspaces?)\/+`,
].join("|"), "gi");
const PART = /(?:[^\\/:*?"<>|`()\r\n\t]|\([^()\\/\r\n]*\))+/y;
const SLASHES = /[\\/]+/y;
/** A file's ending with more words behind it: "a.txt and src/" is two things. */
const ENDED = /\.[a-z][a-z0-9]{0,9}(?![\w.-])/i;

function lastParts(text: string): string {
  const roots = [...text.matchAll(ROOT)];
  let out = "";
  let from = 0;
  for (const [at, root] of roots.entries()) {
    if (root.index < from) continue;
    const next = roots[at + 1]?.index ?? text.length;
    let end = root.index + root[0].length;
    let folder = "";
    for (;;) {
      PART.lastIndex = end;
      const part = PART.exec(text)?.[0];
      if (!part || part.trim() !== part || (next > end && next < end + part.length)) break;
      SLASHES.lastIndex = end + part.length;
      const slashes = SLASHES.exec(text)?.[0];
      if (!slashes || (slashes.startsWith("/") && ENDED.test(part))) break;
      folder = part;
      end = SLASHES.lastIndex;
    }
    const goesOn = end < text.length && !/[\s"'`()<>|*?:,;!\]]/.test(text[end]!);
    out += text.slice(from, root.index) + (goesOn ? "" : folder || root[0]);
    from = end;
  }
  return out + text.slice(from);
}

/** A web address stays, but not a local path it carries behind the ?. */
function webAddress(link: string): string {
  const at = link.search(/[?#]/);
  if (at < 0) return link;
  let tail = link.slice(at + 1);
  try {
    tail = decodeURIComponent(tail);
  } catch {}
  ROOT.lastIndex = 0;
  return ROOT.test(tail) ? link.slice(0, at) : link;
}

const SHORT_CODE = /(?<![A-Za-z0-9])[2-9A-HJ-NP-Z]{6}(?:[2-9A-HJ-NP-Z]{2})?(?![A-Za-z0-9])/gi;

export function visitorText(text: string): string {
  let codes: Set<string> | undefined;
  const masked = redactSecretsInText(text).replace(SHORT_CODE, (code) => ((codes ??= liveShortCodes()).has(code.toUpperCase()) ? "«group code»" : code));
  let out = "";
  let from = 0;
  for (const link of masked.matchAll(WEB)) {
    out += lastParts(masked.slice(from, link.index)) + webAddress(link[0]);
    from = link.index + link[0].length;
  }
  return out + lastParts(masked.slice(from));
}
