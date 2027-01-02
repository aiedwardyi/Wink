import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { isWinkCookie, WINK_COOKIES } from "./wink-cookies.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/** Cookies a source sets whose name does not come from the list. */
function strangers(source: string): string[] {
  const listed = (start: string) => {
    const [, name = "", key] = /^\$\{(\w+)(?:\.(\w+))?\}/.exec(start) ?? [];
    return key ? name === "WINK_COOKIES" && key in WINK_COOKIES : new RegExp(`const ${name} = WINK_COOKIES\\.(?:${Object.keys(WINK_COOKIES).join("|")});`).test(source);
  };
  const set = [...source.matchAll(/["'`]([^"'`\n]*?=[^"'`\n]*?;\s*(?:path|max-age|expires|httponly|secure|samesite)\b)/gi), ...source.matchAll(/["']set-cookie["']\]?\s*[:=,]\s*\[?\s*["'`]([^"'`\n]*)/gi)];
  return set.map(([, start = ""]) => start).filter((start) => !listed(start));
}

it("keeps every cookie the server sets on the one list the gate of a page goes by", () => {
  const found = readdirSync(HERE, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.(?:ts|mjs)$/.test(path) && !/\.test\.|testing[\\/]|node_modules/.test(path))
    .flatMap((path) => strangers(readFileSync(join(HERE, path), "utf8")).map((start) => `${path}: ${start}`));
  expect(found, "a page a bot runs could read or set this cookie: add its name to WINK_COOKIES in server/wink-cookies.ts and build it from there").toEqual([]);
  expect(strangers('res.setHeader("set-cookie", `wink_new=${id}; Path=/; HttpOnly`)')).not.toEqual([]);
  expect(strangers('send(res, 200, {}, { "set-cookie": "wink_new=1" })')).not.toEqual([]);
  expect(strangers('const NEW = "wink_new"; const cookie = `${NEW}=1; Path=/`;')).not.toEqual([]);
});

it("knows Wink's cookies, also behind a name left empty", () => {
  for (const pair of ["__Host-wink_phone=a", " orbit_remote = a", "__Host-wink_page_18443=a; Path=/", "=orbit_remote=a", "__Host-wink_gpair"]) expect([pair, isWinkCookie(pair)]).toEqual([pair, true]);
  for (const pair of ["_xsrf=orbit_remote", "orbit_remote2=a", "__Host-wink_page_size=9", "session=a=b", ""]) expect([pair, isWinkCookie(pair)]).toEqual([pair, false]);
});
