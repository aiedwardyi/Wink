import { cardFile } from "../../shared/file-cards.ts";

const WEB = /\bhttps?:\/\/[^\s<>"'`]+/gi;
/** Where a full path starts, up to and with the slash after its root. */
const ROOT = new RegExp([
  String.raw`file:\/+(?:[a-z]:[\\/]+)?`,
  String.raw`(?:(?<!\\)\\{2,}[?.]\\+)?(?<![a-z0-9])[a-z]:[\\/]+`,
  String.raw`(?<![\w~/\\.:])[\\/]{2,}(?:[?.]\\+)?(?=[^\s\\/])`,
  String.raw`(?<![\w~/\\.])(?:~(?:[a-z][\w.-]*)?|\$(?:env:)?[a-z_]\w*|\$\{\w+\}|%\w+(?:\(x86\))?%)[\\/]+`,
  String.raw`(?<![\w~/\\.])[\\/](?:[a-z]|home|users|root|mnt|media|tmp|var|etc|opt|usr|srv|run|dev|proc|sys|boot|bin|sbin|lib|lib64|snap|nix|cygdrive|private|volumes|applications|library|system|network|storage|sdcard|workspaces?)[\\/]+`,
  String.raw`(?<![\p{L}\p{M}\p{N}_~/\\.])[\\/](?=[^\s\\/][^\\/:"<>|\r\n]*[\\/])`,
].join("|"), "giu");
const PART = /[^\\/:*?"<>|`\r\n\t]+/y;
const SLASHES = /[\\/]+/y;

function namedFile(part: string): boolean {
  const name = part.replace(/[\])'’”]+$/, "");
  return cardFile(name) || /\.(?:md|[jt]sx?)$/i.test(name);
}

/** Only break a path for a clear second phrase, never for a dot or space alone. */
function separateWords(part: string, rest: string): boolean {
  const relative = / (?:and|or) (\.{1,2}|src)$/i.exec(part);
  if (relative && namedFile(part.slice(0, relative.index))) return relative[1]!.startsWith(".") || /^[\w.-]+\.\w+(?=$|[\s.,;!?])/.test(rest);
  return /\.[a-z0-9]+[을를] [가-힣]+$/i.test(part) && /^[가-힣]+[.!?…]*(?:$|\s)/.test(rest);
}

function lastParts(text: string): string {
  const roots = [...text.matchAll(ROOT)];
  let out = "";
  let from = 0;
  for (let at = 0; at < roots.length; at++) {
    const root = roots[at]!;
    if (root[0] === "/" && /\broutes? (?:\/[\w/-]+ (?:and|or) )?$/i.test(text.slice(0, root.index)) && /^\/[\w/-]+(?=\s|$)/.test(text.slice(root.index))) continue;
    let end = root.index + root[0].length;
    let folder = "";
    for (;;) {
      PART.lastIndex = end;
      const part = PART.exec(text)?.[0];
      const next = roots[at + 1];
      if (!part || (next && next.index > end && next.index < end + part.length)) break;
      if (next?.index === end + part.length) {
        if (/(?:[,;]|\s(?:and|or|[&+→-]))\s+['‘“([]?$/i.test(part)) break;
        if (next[0].length > 1 && namedFile(part.trimEnd())) break;
      }
      SLASHES.lastIndex = end + part.length;
      const slashes = SLASHES.exec(text)?.[0];
      if (!slashes || (slashes === "/" && separateWords(part, text.slice(SLASHES.lastIndex)))) break;
      if (next && next.index < SLASHES.lastIndex) at++;
      folder = part;
      end = SLASHES.lastIndex;
    }
    const directory = /\b(?:folder|directory) $/i.test(text.slice(0, root.index)) && /^[ \t]+\S/.test(text.slice(end));
    out += text.slice(from, root.index) + (directory ? folder : "");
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
  return tail.search(ROOT) >= 0 ? link.slice(0, at) : link;
}

export function hideFolders(masked: string): string {
  if (!/[\\/]/.test(masked)) return masked;
  let out = "";
  let from = 0;
  for (const link of masked.matchAll(WEB)) {
    out += lastParts(masked.slice(from, link.index)) + webAddress(link[0]);
    from = link.index + link[0].length;
  }
  return out + lastParts(masked.slice(from));
}
