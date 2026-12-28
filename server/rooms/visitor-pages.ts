import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

import { VISITOR_DOOR, visitorPageFile } from "../../shared/visitors.ts";
import { htmlPolicy, SHARED_PAGE_MAX } from "../linked-files.ts";
import { openSite } from "../page-site.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { roomFile, roomFilePath } from "./files.ts";
import { guestCopy } from "./visitor-copies.ts";
import { ADDRESS_MS, mayOpen } from "./visitor-files.ts";
import { visitorById, type Visitor } from "./visitors.ts";

const pages = new Map<string, { visitor: string; file: string; until: number }>();

function readable(visitor: Visitor, id: string) {
  const file = mayOpen(visitor, id);
  if (!file || !visitorPageFile(file)) return;
  const kept = roomFile(visitor.roomId, id);
  return kept && visitorPageFile(kept) ? kept : undefined;
}

export function pageAddress(visitor: Visitor, id: string): string | null {
  if (!guestCopy(visitor, id) && !readable(visitor, id)) return null;
  const now = steadyNow();
  for (const [key, page] of pages) if (page.until <= now) pages.delete(key);
  const token = randomBytes(32).toString("base64url");
  pages.set(token, { visitor: visitor.id, file: id, until: now + ADDRESS_MS });
  return `${VISITOR_DOOR}page/${token}/`;
}

export function pageGuest(token: string) {
  const page = pages.get(token);
  return page && page.until > steadyNow() ? visitorById(page.visitor) : null;
}

export async function serveVisitorPage(req: IncomingMessage, res: ServerResponse, token: string): Promise<boolean> {
  const visitor = pageGuest(token);
  const page = pages.get(token);
  if (!visitor || !page) return false;
  const headers = {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "content-security-policy": htmlPolicy(req, "data:"),
  };
  const copy = guestCopy(visitor, page.file);
  if (copy) {
    res.writeHead(200, { ...headers, "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" });
    res.end(copy);
    return true;
  }
  const file = readable(visitor, page.file);
  if (!file) return false;
  const handle = await open(roomFilePath(visitor.roomId, file.id), "r").catch(() => null);
  if (!handle) return false;
  try {
    const bytes = file.bytes <= SHARED_PAGE_MAX ? await handle.readFile() : null;
    if (res.destroyed || !pageGuest(token) || !readable(visitor, page.file)) return false;
    res.writeHead(200, headers);
    if (bytes) res.end(openSite(bytes)?.main ?? bytes);
    else await pipeline(handle.createReadStream(), res);
    return true;
  } finally {
    await handle.close();
  }
}
