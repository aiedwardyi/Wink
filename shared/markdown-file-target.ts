// A markdown link whose target is a file on this machine: bots hand over
// bot-created documents as absolute paths or file:// URLs. Web links stay
// ordinary anchors handled by the shell's window-open policy.
// A leading slash covers macOS and Linux; "C:\…" and "C:/…" cover Windows,
// where a file:// URL's pathname also arrives as "/C:/…".
export const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/;
const absolutePath = (value: string): string | null => {
  if (value.startsWith("/") && WINDOWS_PATH.test(value.slice(1))) return value.slice(1);
  if (value.startsWith("/") || WINDOWS_PATH.test(value)) return value;
  return null;
};

// hrefs arrive percent-encoded, so "C:\a" reaches us as "C:%5Ca"
export const decodeHref = (href: string): string => {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
};

export const localFilePath = (href?: string): string | null => {
  if (!href) return null;
  // URL schemes are case-insensitive, so FILE:// is as valid as file://
  if (/^file:\/\//i.test(href)) {
    try {
      return absolutePath(decodeURIComponent(new URL(href).pathname));
    } catch {
      return null;
    }
  }
  return absolutePath(decodeHref(href.replace(/[#?].*$/, "")));
};

// A bare relative target ("reps.py", "./notes.md", "..\x.txt") means a file in
// the writing bot's folder. As an anchor it would resolve against Orbit's own
// server and open a second Orbit window. "C:foo" reads as a scheme and stays an
// anchor, like any other non-file scheme.
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
export const isRelativeHref = (href: string): boolean => !SCHEME.test(href);

// Null when there is nothing to open: no known base, a #anchor / ?query, or a
// target that climbs out of the bot's folder.
export const resolveRelativePath = (href: string, base?: string | null): string | null => {
  const root = base ? absolutePath(base) : null;
  if (!root || /^[#?]/.test(href)) return null;
  let rel = href.replace(/[#?].*$/, "");
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* keep the raw target */
  }
  const win = WINDOWS_PATH.test(root);
  const drive = win ? `${root.slice(0, 2)}\\` : "/";
  const parts = root.slice(win ? 3 : 1).split(/[\\/]+/).filter(Boolean);
  const depth = parts.length;
  for (const seg of rel.split(/[\\/]+/)) {
    if (seg === "..") {
      if (parts.length === depth) return null;
      parts.pop();
    } else if (seg && seg !== ".") parts.push(seg);
  }
  return drive + parts.join(win ? "\\" : "/");
};

// The one rule for a link or picture naming a file on this machine: "web" for any
// other target, else the file's path, null where there is nothing to open.
// A picture at a root-relative address outside a system folder ("/api/…", "/avatars/…", the app's own), "//host/…" or any relative address is a web one; the file route serves none.
const FILE_PICTURE = /^\/(?:[a-zA-Z]:[\\/]|(?:Users|home|root|tmp|private|var|Volumes|mnt|media|opt|srv)\/)/;
export const fileTarget = (target: string, baseDir: string | null | undefined, localLinks: boolean, picture = false): "web" | { path: string | null; base?: string } => {
  if (picture && target.startsWith("/") && !FILE_PICTURE.test(target)) return "web";
  const path = localFilePath(target);
  if (!path && (picture || !isRelativeHref(target))) return "web";
  if (!localLinks) return { path: null };
  return path ? { path } : { path: resolveRelativePath(target, baseDir), base: baseDir ?? undefined };
};
