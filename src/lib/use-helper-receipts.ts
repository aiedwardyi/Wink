import { useLayoutEffect, useMemo, useRef } from "react";
import type { HelperStatus } from "../../shared/helper-job";
import { keepsReceipt } from "./group-jobs";

// Remember finishes beyond the room's 20 visible rows without keeping departed jobs on screen.
const FINISH_LIMIT = 200;
type Seen = { scope?: string; receipts: ReadonlyMap<string, HelperStatus>; finished: ReadonlyMap<string, HelperStatus>; list?: HelperStatus[] };

/** A room's helper receipts, each the newest this view has seen, so a replayed older snapshot cannot reopen a finished helper. */
export function useHelperReceipts(helpers: readonly HelperStatus[] | undefined, scope: string | undefined) {
  const seen = useRef<Seen>({ receipts: new Map(), finished: new Map() });
  const next = useMemo<Seen>(() => {
    const before = seen.current.scope === scope ? seen.current : undefined;
    const finished = new Map(before?.finished);
    const receipts = new Map<string, HelperStatus>();
    for (const receipt of helpers ?? []) {
      const prior = receipts.get(receipt.id);
      if (!prior || !keepsReceipt(prior, receipt.at)) receipts.set(receipt.id, receipt);
    }
    for (const [id, current] of receipts) {
      const prior = finished.get(id) ?? before?.receipts.get(id);
      if (prior && !keepsReceipt(current, prior.at)) receipts.set(id, prior);
      if (current.state === "done" || current.state === "failed" || current.state === "cancelled") finished.set(id, current);
    }
    for (const id of finished.keys()) {
      if (finished.size <= FINISH_LIMIT) break;
      finished.delete(id);
    }
    return { scope, receipts, finished, list: helpers && [...receipts.values()] };
  }, [helpers, scope]);
  useLayoutEffect(() => { seen.current = next; }, [next]);
  return next.list;
}
