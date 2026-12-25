import os from "node:os";

// Server start counts as the first wake.
const wakes = [Date.now()];
const LATE_MS = 60_000;
let lastTick: number | undefined;
let resumedAt: number | undefined;
let awakeFrom = performance.now();

/** A tick over a minute late means the PC slept; the wake is dated one interval early since the tick can trail it. */
export function lateTick(due: number, intervalMs: number, now: number): boolean {
  if (now - due <= LATE_MS) return false;
  resumedAt = now;
  wakes.push(now - intervalMs);
  return true;
}

export function wakeClock(intervalMs: number): (now?: number) => void {
  let last: number | undefined;
  return (now = Date.now()) => {
    if (last !== undefined) {
      if (now < last || now - last > 2 * intervalMs) awakeFrom = performance.now();
      lateTick(last + intervalMs, intervalMs, now);
      lastTick = now;
    }
    last = now;
  };
}

/** Since when this PC has been awake without a break, on performance.now(); a whole tick left out is one, however short. */
export const awakeSince = (): number => awakeFrom;

// An on-demand read can skip many intervals while the server's regular clocks keep ticking.
export function awakeInterval(from: number, to: number, intervalMs: number): boolean {
  if (resumedAt !== undefined && resumedAt > from && resumedAt <= to) return false;
  if (to - from <= intervalMs + LATE_MS) return true;
  return lastTick !== undefined && lastTick <= to && to - lastTick <= LATE_MS;
}

let addresses = "";
/** This PC's addresses, which change with its Wi-Fi, cable or VPN; an open connection does not survive that. */
export function networkAddresses(): string {
  try {
    addresses = Object.values(os.networkInterfaces()).flat()
      .flatMap((entry) => (entry && !entry.internal && !entry.address.startsWith("fe80:") ? [entry.address] : [])).sort().join();
  } catch {
    // the read can fail while a network changes; the last known addresses stand
  }
  return addresses;
}

export function soonAfterWake(at: number, windowMs: number): boolean {
  return wakes.some((start) => at >= start && at - start <= windowMs);
}
