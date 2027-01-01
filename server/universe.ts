import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { opendir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { universeLanguage } from "../shared/app-maker.ts";

const words = { en: ["My universe", "Your universe is ready. Press the light:", "Who should be a star in it?"], ko: ["나만의 우주", "우주가 다 됐어요. 빛을 눌러 보세요:", "누구를 별로 띄울까요?"] };

const hashOf = (pickId: string) => createHash("sha256").update(pickId).digest();
// No change of the page touches its first block, so that tells it under any name.
const isTheirs = (html: string, hash: Buffer) => new RegExp(`id="first">[^<]*"seed":\\s*${hash.readUInt32BE()}\\b`).test(html);

/** Their page wherever it lies, the one they changed last, and a plain copy is no change; null when it can be one that did not open. */
export async function findUniverse(folder: string, pickId: string) {
  const [hash, todo, shut, pages] = [hashOf(pickId), [{ path: folder, page: false }], [] as (string | undefined)[], [] as { path: string; html: string; laid: boolean; blank: boolean; file: Stats }[]];
  for (const { path, page } of todo) {
    try {
      if (!page) for await (const entry of await opendir(path)) if (entry.isDirectory() ? !/^(?:node_modules|\.git)$/i.test(entry.name) : /\.html?$/i.test(entry.name)) todo.push({ path: join(path, entry.name), page: !entry.isDirectory() });
      const html = page ? await readFile(path, "utf8") : "";
      if (isTheirs(html, hash)) pages.push({ path, html, laid: /[\\/]universe-[0-9a-f]{8}\.html$/.test(path), blank: /id="fill">([^<]*)<.*id="first">\1</.test(html.replace(/\s/g, "")), file: await stat(path) });
    } catch (error) {
      shut.push((error as NodeJS.ErrnoException).code);
    }
  }
  const [last] = pages.sort((a, b) => Number(a.blank) - Number(b.blank) || b.file.mtimeMs - a.file.mtimeMs || a.file.birthtimeMs - b.file.birthtimeMs || Number(b.laid) - Number(a.laid));
  return (pages.find(({ html, laid, file }) => laid && html === last!.html && file.birthtimeMs < last!.file.birthtimeMs) ?? last)?.path ?? (shut.some((code) => code !== "ENOENT" && code !== "ENOTDIR") ? null : undefined);
}

/** One page for one pick, named after it, with what the chat says about it; `found` when it stands already. Nothing when it cannot be saved. */
export function layUniverse(folder: string, pickId: string, label: string, found?: string) {
  const lang = universeLanguage(label)!;
  const [name, ready, asks] = words[lang];
  const hash = hashOf(pickId);
  const block = { name, names: [], galaxy: "spiral", warmth: 0.5, dust: 0.6, crowd: 0.5, blackHoles: 0, seed: hash.readUInt32BE(), lang };
  // Another page can hold its place: then the next name is free.
  const places = [0, 4, 8].map((at) => join(folder, `universe-${hash.toString("hex", at, at + 4)}.html`));
  try {
    found ??= places.find((place) => existsSync(place) && isTheirs(readFileSync(place, "utf8"), hash));
    const path = found ?? places.find((place) => !existsSync(place))!;
    // The first block stays on one line, or an edit of the block at the top would match twice.
    if (!found) {
      const html = readFileSync(new URL("./universe.html", import.meta.url), "utf8").replace(/<title>[^<]*/, "<title>" + name)
        .replace(/id="fill">[^<]*/, () => 'id="fill">\n' + JSON.stringify(block, null, 2) + "\n").replace(/id="first">[^<]*/, () => 'id="first">' + JSON.stringify(block));
      closeSync(openSync(path, "wx"));
      try {
        writeFileSync(path, html);
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
    }
    const link = `[${name}](<${path}>)`;
    // A page older than the pick does not open by itself.
    return { link, there: Boolean(found), at: Math.floor(statSync(path).mtimeMs), line: ready + " " + link, card: { title: "Your bot has a question", subtitle: asks, options: [], askUser: true as const, staysOpen: true as const } };
  } catch (error) {
    return void console.warn("[universe] page not laid down:", error);
  }
}

/** What its bot does with the page; `told` once they answered something after the pick. */
export function universeNote(folder: string, pickId: string, label: string, told: boolean | undefined, found: string | null | undefined): string {
  const page = found === null ? undefined : layUniverse(folder, pickId, label, found);
  if (!page) return `They picked the universe, and its page could not be ${found === null ? "opened: a page in your folder is locked right now" : "saved in your folder: the disk may be full or the folder locked"}. Build nothing and link nothing. Say so in one short sentence in their language, then ask with one ask_user card what to do, with one choice, "Try again", in their language. End the turn with no_reply_needed.`;
  return `They picked the universe. Its finished page stands ready: ${page.link}. Build nothing, and never read, check or write the whole page. ` + (told && page.there
    ? "They now answer you. When their words name who should be a star, put those names in, as the comment at the top of the page says: read only its first 40 lines and change only the block there, in one edit. The open page shows them by itself. Then say in one short sentence who shines in it now, with that link in it. When they wish for a change of the page, with or without names, make that change in the same way and say in one short sentence what changed, with that link in it. When their words do neither, change nothing, do not ask again, and answer what they said in one short sentence."
    : `${told ? "If their last words want no page, link nothing and answer them in one short sentence instead. Otherwise write" : "Write"} only this line: "${page.line}" Then ask with one ask_user card without choices, in their language: "${words.en[2]}" End the turn with no_reply_needed.`);
}
