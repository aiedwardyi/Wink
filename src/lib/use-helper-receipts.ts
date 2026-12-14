import { useLayoutEffect, useMemo, useRef } from "react";
import type { HelperStatus } from "../../shared/helper-job";
import { keepsReceipt } from "./group-jobs";

type Seen = { scope?: string; receipts: ReadonlyMap<string, HelperStatus>; list?: HelperStatus[] };

/** A room's helper receipts, each the newest this view has seen, so a replayed older snapshot cannot reopen a finished helper. */
export function useHelperReceipts(helpers: readonly HelperStatus[] | undefined, scope: string | undefined) {
  const seen = useRef<Seen>({ receipts: new Map() });
  const next = useMemo<Seen>(() => {
    const before = seen.current.scope === scope ? seen.current.receipts : undefined;
    const receipts = new Map<string, HelperStatus>();
    for (const receipt of [...helpers ?? [], ...(helpers ?? []).flatMap(({ id }) => before?.get(id) ?? [])]) {
      const prior = receipts.get(receipt.id);
      if (!prior || !keepsReceipt(prior, receipt.at)) receipts.set(receipt.id, receipt);
    }
    return { scope, receipts, list: helpers && [...receipts.values()] };
  }, [helpers, scope]);
  useLayoutEffect(() => { seen.current = next; }, [next]);
  return next.list;
}
