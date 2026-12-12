import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { ordered } from "../shared/usage-order.ts";
import type { ModelSelection } from "./contracts.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import type { LimitWait } from "./limit-wait-store.ts";

export type Login = {
  id: string; base: string; engine: "claude" | "codex"; generation: number;
  identity: string; loginKey: string;
};

export function alias(login: Login) { return login.engine + ":" + login.identity; }

export function sameLogin(a: Login, b?: Login) {
  return !!b && a.id === b.id && a.base === b.base && a.generation === b.generation &&
    a.loginKey === b.loginKey && alias(a) === alias(b);
}

const reservations = z.array(z.string().trim());

// Read locally at each boundary. Never put addresses in the wait, a log or a wire row.
export function permitted(dir: string, login: Login): boolean {
  try {
    const file = join(dir, "reserved-logins.json");
    if (!lstatSync(file, { throwIfNoEntry: false })) return true;
    const list = reservations.parse(JSON.parse(readFileSync(file, "utf8").trim()));
    return list.every(item => {
      const match = /^(claude|codex):([^@\s:]+@[^@\s:]+)$/i.exec(item);
      if (!match) return false;
      return match[1].toLowerCase() !== login.engine ||
        createHash("sha256").update(match[2].toLowerCase()).digest("hex") !== login.identity;
    });
  } catch { return false; }
}

export function orderedLogins(slots: Login[], orders: Record<string, string[]> = {}) {
  const bases = new Set(slots.map(slot => slot.base));
  return [...bases].flatMap(base => ordered(slots.filter(slot => slot.base === base), orders[base], slot => slot.id));
}

export function successors(slots: Login[], source: Login, attempted: Set<string>) {
  const list = slots.filter(slot => slot.base === source.base);
  const at = list.findIndex(slot => sameLogin(source, slot));
  if (at < 0) return [];
  const seen = new Set(attempted);
  return [...list.slice(at + 1), ...list.slice(0, at)].filter(slot => {
    if (seen.has(alias(slot))) return false;
    seen.add(alias(slot));
    return true;
  });
}

export interface Rotation {
  snapshot(): Login[];
  login(id: string): Login | undefined;
  allowed(slot: Login): boolean;
  eligible(slot: Login, row: LimitWait): boolean;
  stored?(id: string): RateLimitsReport | undefined;
  verify(slot: Login): Promise<boolean>;
  current(row: LimitWait): boolean;
  control(row: LimitWait, target: Login, beforeRekey?: boolean): string;
  commit(id: string, guard: () => boolean): Promise<void>;
  label(slot: Login): string;
}

export type Chain = {
  slots: Login[];
  attempted: Set<string>;
  handedOff: boolean;
  transition?: { from: LimitWait; controlKey: string };
  destination?: { slot: Login; selection: ModelSelection; sameEngine: boolean; started?: string };
};
