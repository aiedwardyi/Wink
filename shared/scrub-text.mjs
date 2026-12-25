const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "(?: |%20)");
// oxlint-disable-next-line no-control-regex -- pane tails carry terminal escapes
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// oxlint-disable-next-line no-control-regex -- keeps tab and newline
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_RE = /\b([a-z][a-z0-9+.-]*):\/\/([^\s/?#'"<>`)\]]+)([^\s'"<>`)\]]*)/gi;
const FILE_SHARE_URL = /\bfile:\/\/(?!\/[^/])[^\s'"<>`)\]]+/gi;
const HEX = /\b[0-9a-fA-F]{32,}\b/g;
const BASE64 = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const marker = (chars) => `«redacted ${chars} chars»`;

// A drive, a network share, or a mounted disk.
const ROOT = String.raw`(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]+|(?<![\w.:~»@)\\/-])(?:\\{2,}|//)(?!\.[\\/])(?=[^\\/\s]+[\\/])|(?<![\w.~»-])/(?:mnt|Volumes|media|run/media)/+)`;
// A folder may hold spaces; a file name followed by plain words ends the path, so the error text after it stays.
const FOLDERS = String.raw`(?:(?:(?!\.[A-Za-z][A-Za-z0-9]{1,4} +[a-z])[^\\/:*?"<>|\r\n])+[\\/]+)*`;
const WORD = String.raw`[^\s\\/:*?"<>|'),;\]}]*`;
const LAST = String.raw`(?:[^\\/:*?"<>|\r\n]*?\.[A-Za-z][A-Za-z0-9]{0,7}(?!\w|\.\w)|${WORD}(?: +[\p{Lu}\p{Lo}\p{N}]${WORD})*)`;
const PATH = new RegExp(ROOT + FOLDERS + LAST, "gu");
const QUOTED_PATH = new RegExp(String.raw`(["'\x60])${ROOT}(?:(?!\1(?:[\s,;:)\]}.>]|$))[^\r\n])*\1`, "gu");

const folder = (path) => {
  const parts = path.split(/[\\/]+/).filter(Boolean).map(escape);
  return parts.length ? new RegExp(`${/^[\\/]/.test(path) ? "[\\\\/]" : ""}${parts.join("[\\\\/]+")}(?![\\w.-])`, "gi") : null;
};

export function scrubText(text, ctx, redact) {
  let out = text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROLS, "");
  out = redact(out);
  const app = folder(ctx.app ?? "");
  if (app) out = out.replace(app, "«app»");
  const home = folder(ctx.home);
  if (home) out = out.replace(home, "~");
  if (ctx.user.length >= 2) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escape(ctx.user)}(?![A-Za-z0-9])`, "gi"), "«user»");
  out = out.replace(FILE_SHARE_URL, "file://«path»");
  // URLs before emails, or user:pw@host reads as an email.
  out = out.replace(URL_RE, (_match, scheme, host, rest) => `${scheme}://${host.slice(host.lastIndexOf("@") + 1)}${rest ? "/…" : ""}`);
  out = out.replace(QUOTED_PATH, (match, quote) => `${quote}«path»${/(?::\d+){1,2}(?=.$)/.exec(match)?.[0] ?? ""}${quote}`);
  out = out.replace(PATH, "«path»");
  out = out.replace(EMAIL, "«email»");
  out = out.replace(HEX, (m) => marker(m.length));
  return out.replace(BASE64, (m) => (/\d/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) ? marker(m.length) : m));
}
