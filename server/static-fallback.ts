import { basename } from "node:path";

export type MissingStaticResponse = { status: number; headers: Record<string, string>; body: string };

/** Windows opens the guest and pair pages by many names. Only the front check supplies their policies. */
export function staticName(pathname: string): string {
  const name = pathname.replace(/\.\./g, "");
  return pathname === "/" || /^(?:guest|pair)[.~]/i.test(basename(name)) ? "/index.html" : name;
}

/** What a missing static file answers. Null keeps the SPA fallback (the app shell). */
export function missingStaticResponse(pathname: string): MissingStaticResponse | null {
  if (!pathname.startsWith("/assets/")) return null;
  return { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" }, body: "not found" };
}
