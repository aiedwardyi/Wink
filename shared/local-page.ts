/** A link to a page that a program on the writing PC serves there: `http://localhost:5173/board`. */
export function localPage(href: string): { host: string; port: number; path: string } | null {
  const [, host, port] = /^http:\/\/(localhost|127\.0\.0\.1):(\d{1,5})(?=[/?#]|$)/i.exec(href) ?? [];
  if (!host || !Number(port)) return null;
  try {
    const url = new URL(href);
    return { host: host.toLowerCase(), port: Number(port), path: url.pathname + url.search + url.hash };
  } catch {
    return null;
  }
}
