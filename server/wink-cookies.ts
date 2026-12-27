/** Every cookie Wink sets. A page a bot runs shares Wink's hostname, so its gate lets none of these through. */
export const WINK_COOKIES = { phone: "__Host-wink_phone", googlePair: "__Host-wink_gpair", remote: "orbit_remote", page: "__Host-wink_page_" } as const;

const NAMES = new Set<string>(Object.values(WINK_COOKIES));

/** Whether `name=value` is Wink's. A browser sends a cookie without a name as its bare value, which then reads like a named one. */
export const isWinkCookie = (pair: string): boolean => NAMES.has(pair.replace(/^[\s=]+/, "").split(/[=;]/)[0]!.trim().replace(/(?<=_)\d+$/, ""));
