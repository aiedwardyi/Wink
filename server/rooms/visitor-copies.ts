import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";

import { visitorPageFile, visitorSite, type VisitorPreview } from "../../shared/visitors.ts";
import { webLinks } from "../../src/lib/web-links.ts";
import { previewPid } from "../page-program.ts";
import { roomEntriesById, roomEntry } from "./db.ts";
import { roomFile } from "./files.ts";
import type { VisitorBridge } from "./visitor-media.ts";
import { shownPictures } from "./visitor-pictures.ts";
import { visitorText } from "./visitor-text.ts";
import { mayRead, openVisitorWindow, type Visitor } from "./visitors.ts";

type Drawing = (string | { text: string } | null)[];
export type Draw = (botId: string, cwd: string, href: string, signal: AbortSignal) => Promise<Drawing | undefined>;

export function projectPage(bridge?: VisitorBridge): Draw {
  return async (botId, cwd, href, signal) => {
    const desktop = bridge?.();
    if (!desktop || !cwd) return;
    const url = new URL(href);
    if (url.hostname.startsWith("192.") && !Object.values(networkInterfaces()).flat().some((each) => each?.address === url.hostname)) return;
    const port = Number(url.port || 80);
    const pid = await previewPid(port);
    if (!pid || signal.aborted) return;
    const response = await fetch(desktop.url + "/v1/guest/copy", {
      method: "POST", headers: { authorization: "Bearer " + desktop.token }, redirect: "error", signal,
      body: JSON.stringify({ botId, cwd, href, pid }),
    });
    if (!response.ok) return;
    const page = await response.json() as Drawing;
    if (!signal.aborted && pid === await previewPid(port)) return page;
  };
}

const mask = (text: string) => visitorText(text).replace(/[\w.!#$%&'*+/=?^_{|}~-]+@[\w-]+(?:\.[\w-]+)+/gi, "••••");
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// An inline style change can split a key across two text nodes.
function packed(drawing: Drawing) {
  let words: { text: string }[] = [];
  const finish = () => {
    const joined = words.map((word) => word.text).join("");
    const masked = mask(joined);
    for (const word of words) word.text = mask(word.text);
    if (masked !== joined && masked !== words.map((word) => word.text).join("")) {
      words[0]!.text = masked;
      for (const word of words.slice(1)) word.text = "";
    }
    words = [];
  };
  for (const item of drawing) {
    if (item === null || (typeof item === "string" && /<\/(?:p|div|section|li|h[1-6]|tr)>/.test(item))) finish();
    else if (typeof item !== "string") words.push(item);
  }
  finish();
  return drawing.map((item) => item == null ? "" : typeof item === "string" ? item : escape(item.text)).join("");
}

interface Copy {
  roomId: string;
  link: string;
  botId: string;
  cwd: string;
  href: string;
  lines: Set<string>;
  id: string;
  file?: string;
  html?: string;
  at?: number;
  running?: AbortController;
  again?: boolean;
}

const copies = new Map<string, Copy>();

export function forgetCopies(roomId?: string) {
  for (const [id, copy] of copies) {
    if (roomId && copy.roomId !== roomId) continue;
    copies.delete(id);
    copy.running?.abort();
  }
}

function visible(copy: Copy, visitor: Visitor) {
  if (visitor.roomId !== copy.roomId || openVisitorWindow(copy.roomId)?.id !== copy.link) return [];
  return [...copy.lines].filter((line) => {
    const entry = roomEntry(copy.roomId, line);
    return entry && mayRead(visitor, entry);
  });
}

export function guestCopy(visitor: Visitor, id: string) {
  const copy = copies.get(id);
  return copy && !copy.file && visible(copy, visitor).length ? copy.html : undefined;
}

export function previewsFor(visitor: Visitor): VisitorPreview[] {
  return [...copies.values()].flatMap((copy) => {
    if (copy.file && !roomFile(copy.roomId, copy.file)) return [];
    return visible(copy, visitor).map((line) => ({
      line, href: copy.href, id: copy.file ?? copy.id,
      ...(copy.at ? { at: copy.at } : copy.running && { preparing: true }),
    }));
  });
}

async function renew(copy: Copy, draw: Draw, notify: () => void) {
  if (copy.running) {
    copy.again = true;
    return;
  }
  const current = () => copies.get(copy.id) === copy && !copy.file && openVisitorWindow(copy.roomId)?.id === copy.link;
  while (current()) {
    copy.again = false;
    const pending = copy.running = new AbortController();
    notify();
    try {
      const drawing = await draw(copy.botId, copy.cwd, copy.href, pending.signal);
      if (!current()) return;
      if (drawing?.length) {
        copy.html = packed(drawing);
        copy.at = Date.now();
      }
    } catch {
      // A failed refresh leaves the last good page and its date together.
    } finally {
      copy.running = undefined;
    }
    if (!copy.again) break;
  }
  notify();
}

export async function copyTurn(roomId: string, botId: string, cwd: string, lines: string[], changed: boolean, draw: Draw, notify: () => void) {
  const link = openVisitorWindow(roomId);
  if (!link) return;
  const project = [...copies.values()].filter((copy) => copy.roomId === roomId && copy.link === link.id && copy.cwd === cwd);
  const updates = new Set(changed ? project : []);
  const entries = [...roomEntriesById(roomId, lines).values()].filter((entry) =>
    entry.author.kind === "bot" && entry.author.id === botId && !entry.author.owner && !entry.unshared && mayRead({ roomId, since: link.since }, entry));
  const links = entries.flatMap((entry) => webLinks(visitorText(entry.text)).flatMap(({ href }) => {
    const site = visitorSite(href);
    return site ? [{ line: entry.id, href: site }] : [];
  }));
  const pages = links.length ? entries.flatMap((entry) => [...entry.files ?? [], ...shownPictures(roomId, entry)]).filter(visitorPageFile) : [];
  const shared = pages.length === 1 && new Set(links.map(({ href }) => href)).size === 1 ? pages[0] : undefined;
  for (const { line, href } of links) {
    let copy = project.find((each) => each.href === href && each.botId === botId);
    if (!copy) {
      copy = { roomId, botId, cwd, href, link: link.id, id: "copy-" + randomUUID(), lines: new Set() };
      project.push(copy);
      copies.set(copy.id, copy);
    }
    copy.lines.add(line);
    if (shared) {
      copy.file = shared.id;
      copy.running?.abort();
      copy.html = undefined;
      copy.at = undefined;
    }
    updates.add(copy);
  }
  await Promise.all([...updates].map((copy) => copy.file ? notify() : renew(copy, draw, notify)));
}
