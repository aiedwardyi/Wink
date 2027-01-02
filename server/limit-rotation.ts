import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { modelWindows } from "../shared/usage-limits.ts";
import { ordered } from "../shared/usage-order.ts";
import type { ModelSelection } from "./contracts.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import type { LimitWait } from "./limit-wait-store.ts";

export type Login = {
  id: string; base: string; engine: "claude" | "codex" | "grok" | "gemini" | "muse"; mainId?: string; generation: number;
  identity: string; loginKey: string; keyMode?: boolean; free?: boolean;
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
      const match = /^(claude|codex|grok|gemini|muse):([^@\s:]+@[^@\s:]+)$/i.exec(item);
      if (!match) return false;
      return match[1].toLowerCase() !== login.engine ||
        createHash("sha256").update(match[2].toLowerCase()).digest("hex") !== login.identity;
    });
  } catch { return false; }
}

export function orderedLogins(slots: Login[], orders: Record<string, string[]> = {}) {
  const bases = new Set(slots.map(slot => slot.base));
  return ordered([...bases], orders.engines, base => base).flatMap(base => ordered(slots.filter(slot => slot.base === base), orders[base], slot => slot.id));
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

export function nextEngines(chain: Chain, source: Login) {
  const bases = [...new Set(chain.slots.map(slot => slot.base))];
  const at = bases.indexOf(source.base);
  return [...bases.slice(at + 1), ...bases.slice(0, at)].filter(base => !chain.visited.has(base)).flatMap(base => {
    const list = chain.slots.filter(slot => slot.base === base);
    const main = list.findIndex(slot => slot.id === (slot.mainId ?? base));
    const start = Math.max(0, main);
    return [...list.slice(start), ...list.slice(0, start)].filter(slot =>
      !chain.attempted.has(alias(slot)) && (slot.engine !== "muse" || slot.id === slot.mainId));
  });
}

export { modelWindows };

export function planIncludesModel(plan: string | undefined, model: string, listed?: ReadonlySet<string>) {
  if (plan !== "free" || !/^(?:openai::)?gpt-/i.test(model)) return true;
  const id = model.replace(/^openai::/, "");
  return listed ? listed.has(id) : id === "gpt-6-luna" || id === "gpt-5.6-luna";
}

export function modelReport(report: RateLimitsReport | undefined, model: string) {
  const windows = modelWindows(report, model);
  if (!report || !windows || windows === report.windows) return report;
  return { ...report, windows: windows.map(w => ({ ...w, id: w.id.slice(w.id.indexOf(":") + 1) })) };
}

export interface Rotation {
  /** `refused` is the sign-in being left, which the provider's refusal must not hide. */
  snapshot(refused?: string, source?: Login): Login[];
  signedOut?(id: string): Login | undefined;
  login(id: string, refused?: boolean): Login | undefined;
  allowed(slot: Login): boolean;
  stopped?(slot: Login): boolean;
  eligible(slot: Login, row: LimitWait): boolean;
  canPromote?(slot: Login, botId: string, selection: LimitWait["selection"]): boolean;
  pastDue?(id: string): boolean;
  offers?(id: string, model: string): boolean;
  hasModelList?(id: string): boolean;
  runsPrevious?(id: string): boolean;
  planCatalog?(id: string): ReadonlySet<string> | undefined;
  stored?(id: string): RateLimitsReport | undefined;
  verify(slot: Login): Promise<boolean>;
  main(base: string): string;
  current(row: LimitWait, mainId?: string): boolean;
  control(row: LimitWait, target: Login): string;
  commit(id: string, guard: () => boolean): Promise<void>;
  label(slot: Login, row?: LimitWait): string;
}

export function isAstra(model?: string | null) {
  return model === CODEX_ASTRA.id || model === PREVIOUS_CODEX_ASTRA.id;
}

type Catalog = Pick<Rotation, "offers" | "hasModelList" | "runsPrevious">;

function listedAstra(catalog: Catalog, id: string) {
  if (catalog.runsPrevious?.(id)) return PREVIOUS_CODEX_ASTRA.id;
  if (catalog.hasModelList?.(id) === false) return;
  if (catalog.offers?.(id, CODEX_ASTRA.id)) return CODEX_ASTRA.id;
  if (catalog.offers?.(id, PREVIOUS_CODEX_ASTRA.id)) return PREVIOUS_CODEX_ASTRA.id;
}

export function astraBackups(slots: Login[], model: string | null | undefined, catalog: Catalog) {
  if (slots[0]?.engine !== "codex" || !isAstra(model) || !catalog.offers) return slots;
  const rank = (slot: Login) => {
    const listed = listedAstra(catalog, slot.id);
    return listed === CODEX_ASTRA.id ? 0 : listed ? 1 : 2;
  };
  return slots.map(slot => ({ slot, rank: rank(slot) })).sort((a, b) => a.rank - b.rank).map(item => item.slot);
}

export function waitChoice(catalog: Catalog, id: string, selection: ModelSelection) {
  if (!catalog.offers || !isAstra(selection.model)) return { selection, unlisted: false };
  const model = listedAstra(catalog, id);
  // Keep a 6.2 fallback local to the account that refused 6.3.
  return { selection: { ...selection, model: model ?? CODEX_ASTRA.id }, unlisted: !model };
}

export type Chain = {
  slots: Login[];
  attempted: Set<string>;
  visited: Set<string>;
  rejected?: { slot: Login; requestKey: string };
  previousAstra?: Login[];
  beforeGuess?: LimitWait;
  afterRelease?: () => void;
  destination?: { slot: Login; selection: ModelSelection; sameEngine: boolean; available(): boolean; started?: string; promoteFrom?: string };
  earliestReset?: number | null;
};
