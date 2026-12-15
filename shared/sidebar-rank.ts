import { z } from "zod";

/** Ordered as ASCII on every host, independent of the browser's locale. */
const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const rankSchema = z.string().regex(/^[0-9A-Za-z]{1,32}$/);

// Reserve the shape of a migration key so even a previously disconnected
// host can publish it at the minimum timestamp without storing extra state.
export const seedRank = (position: number) => "V" + position.toString(36).padStart(6, "0") + "S";
export const isSeedRank = (rank: string) => (/^V[0-9a-z]{6}S$/.test(rank) || rank.endsWith("0S"));

export const seedRankSchema = rankSchema.refine(isSeedRank);

export function rankBetween(left = "", right?: string): string | undefined {
  if (right !== undefined && left >= right) return;
  let prefix = "";
  for (let i = 0; i < 32; i++) {
    if (prefix === right) return;
    const low = digits.indexOf(left[i] ?? "0");
    const high = right === undefined ? digits.length : digits.indexOf(right[i]!);
    if (high - low > 1) {
      const key = prefix + digits[Math.floor((low + high) / 2)];
      if (!isSeedRank(key)) return key;
      return i < 31 ? key + "V" : undefined;
    }
    prefix += digits[low];
    if (high > low) right = undefined;
  }
}
