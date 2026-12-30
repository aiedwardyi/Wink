// Wrong codes of short guest links. Counted for each address by itself, so nobody can use up somebody else's tries.
// Right ones are never counted: a guest who taps a link notices nothing.
import { steadyNow } from "../../shared/steady-time.ts";
import { sha256 } from "../phone-devices.ts";

const HOUR = 60 * 60_000;
const PER_HOUR = 5;
const ENTRIES_MAX = 65_536;

/** A provider hands one customer a whole IPv6 /48. */
const network = (address: string) => (address.endsWith("::/64") ? address.split(":").slice(0, 3).join(":") : address);
/** One of 4,096 numbers for a name: made-up names count too and must not fill the memory. */
const keyOf = (name: string, address: string) => `${sha256(name).slice(0, 3)} ${network(address)}`;

export class LinkTries {
  /** The one that was wrong last stands last. */
  private readonly wrongs = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = steadyNow) {
    this.now = now;
  }

  /** Asked before the code is looked at, so a blocked address cannot tell a right one from a wrong one. */
  may(name: string, address: string): boolean {
    return this.recent(keyOf(name, address)).length < PER_HOUR;
  }

  wrong(name: string, address: string): void {
    const key = keyOf(name, address);
    const times = [...this.recent(key), this.now()];
    this.wrongs.delete(key);
    this.wrongs.set(key, times);
    for (const [old, at] of this.wrongs) {
      if (this.wrongs.size <= ENTRIES_MAX && at.at(-1)! > this.now() - HOUR) break;
      this.wrongs.delete(old);
    }
  }

  private recent(key: string): number[] {
    return (this.wrongs.get(key) ?? []).filter((at) => at > this.now() - HOUR);
  }
}
