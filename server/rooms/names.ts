// Team room names: unique per room across the host, its bots and people.
import { cutText } from "../group-steps.ts";

export const NAME_MAX = 40;

/** The comparison form, how a name reads: no invisible characters, one form of each letter, no capitals. */
const normalized = (name: string) => name.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").trim();
const nameKey = (name: string) => normalized(name).toLowerCase();

// Compare appearances only when a guest picks a name. Keep the spelling for display and mentions.
const alike = new Map([
  "aаα", "bвβь", "cсϲςσ", "dԁ", "eеεє", "fғϝ", "gɡԍ", "hнηһ", "iіιӏlı", "jјϳ",
  "kкκ", "mмμ", "nΝп", "o0оο", "pрρ", "qԛ", "sѕ", "tтτ", "uυ", "vνѵ", "wԝω", "xхχ", "yΥуү", "zζ",
].flatMap((letters) => [...letters].map((letter) => [letter, letters[0]!] as const)));

const guestKey = (value: string) => [...normalized(value).replace(/\s+/g, " ")].map((char) => alike.get(char) ?? alike.get(char.toLowerCase()) ?? char.toLowerCase()).join("");

/** "Edwаrd" reads as "Edward" and "lan" as "Ian", but "Nell" is not "Neil" and "Lan" is not "Ian". */
const readsAs = (name: string, other: string) => {
  const [a, b] = [name, other].map((value) => normalized(value).replace(/\s+/g, " ").replace(/[IІΙӀ]/g, "I").replace(/ӏ/g, "l").replace(/[^ILl\s]+/g, (rest) => guestKey(rest))) as [string, string];
  return a.toLowerCase() === b.toLowerCase() || a.replaceAll("I", "l") === b.replaceAll("I", "l");
};

export function guestNameTaken(name: string, taken: readonly string[]): boolean {
  const key = guestKey(name);
  const exact = nameKey(name);
  return taken.some((other) => nameKey(other) === exact || guestKey(other) === key);
}

/** The stored form, or why it can't be one. */
export function checkedRoomName(value: unknown, taken: readonly string[]): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: "name must be text" };
  const name = value.normalize("NFC").trim();
  if (!nameKey(name) || [...name].length > NAME_MAX) return { ok: false, error: `name must be 1-${NAME_MAX} characters` };
  // < keeps a tag such as <attached-image path=...> out of the room lines bots read
  if (/[@<\r\n]/.test(name)) return { ok: false, error: "name can't contain @, < or a line break" };
  const key = nameKey(name);
  if (key === "everyone") return { ok: false, error: "that name is reserved" };
  if (taken.some((other) => nameKey(other) === key)) return { ok: false, error: "someone in this room already has that name" };
  return { ok: true, name };
}

/** Letters, digits and spaces: a guest's name can't hide a character, wear a "(guest)" of its own or mix alphabets to look like a teammate's. */
export function plainName(value: string): string | null {
  const name = value.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (!/^(?:[\p{L}\p{N}]\p{M}{0,3}|[ .,'’&-])+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) return null;
  const mixed = name.split(/[^\p{L}\p{M}]+/u).some((word) => /\p{Script=Latin}/u.test(word)
    && /(?![\p{Script=Latin}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Common}])\p{L}/u.test(word));
  return mixed ? null : name;
}

/** Someone joining by the room code never types a name: theirs, made to fit, numbered once taken. */
export function joinerName(value: unknown, taken: readonly string[]): string {
  const typed = typeof value === "string" ? value.normalize("NFC").replace(/[@<\r\n]/g, "").trim() : "";
  const own = cutText(typed, [...typed].slice(0, NAME_MAX - 4).join("").length).trim();
  const base = nameKey(own) ? own : "Guest";
  for (let n = 1; ; n++) {
    const checked = checkedRoomName(n === 1 ? base : `${base} ${n}`, taken);
    if (checked.ok && !taken.some((other) => readsAs(checked.name, other))) return checked.name;
  }
}

/** The first name in `names` that collides with another in it or in `taken`. */
export function nameClash(names: readonly string[], taken: readonly string[] = []): string | null {
  const seen = new Set(taken.map(nameKey));
  for (const name of names) {
    const key = nameKey(name.normalize("NFC").trim());
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return null;
}
