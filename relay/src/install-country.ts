import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Reader, type CountryResponse } from "mmdb-lib";
import { peerAddress } from "./net-util.ts";

declare global {
  var WINK_COUNTRY_DB: string | undefined;
}

type RecordWithCode = CountryResponse & { country_code?: string };
let reader: Reader<RecordWithCode> | undefined;
try {
  const encoded = globalThis.WINK_COUNTRY_DB;
  const bytes = encoded === undefined
    ? readFileSync(createRequire(import.meta.url).resolve("@ip-location-db/geo-asn-country-mmdb/geo-asn-country.mmdb"))
    : Buffer.from(encoded, "base64");
  reader = new Reader<RecordWithCode>(bytes);
} catch {
  // Stats uploads still work without the database.
}

export function installCountry(peer?: string): string | undefined {
  const ip = peerAddress(peer);
  if (!reader || !isIP(ip)) return;
  try {
    const code = reader.get(ip)?.country_code;
    return code && /^[A-Z]{2}$/.test(code) ? code : undefined;
  } catch {
    return;
  }
}
