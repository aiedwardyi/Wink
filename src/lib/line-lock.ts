// A window keeps each line's lock until it finishes, closes or loses its link.
import { endingSend, lineEnds, unconfirmedSend, waitingChanges } from "./drafts";

const locks: LockManager | undefined = globalThis.navigator?.locks;
type Claim = { mine?: true; letGo: () => void };
/** The lines this window has or has asked for. */
const claims = new Map<string, Claim>();
let paused = false;
export const linesPaused = () => paused;

export function pauseLines(pause: boolean): void {
  paused = pause;
  if (pause) for (const id of claims.keys()) if (!endingSend(id)) letLineGo(id);
}

/** False on plain http from another device: a page there takes over what it finds when it loads, and nothing later. */
export const hasLineLocks = Boolean(locks);
let available: boolean | undefined;
export const needsClaim = (id: string) => hasLineLocks && available !== false && !claims.get(id)?.mine;
/** A browser that refuses locks or never answers even the first request must still let a new line leave. */
export const canFollowLine = (id: string) => hasLineLocks && (available ?? !claims.has(id));

/** True when the line is this window's. `whenFree`: false when another window has it, and called once that one has let go.
 * A line that is gone by then is let go of at once. */
export async function claimLine(sendId: string, whenFree?: () => void, lockId = sendId): Promise<boolean> {
  if (!locks) return true;
  if (paused && !endingSend(sendId)) return false;
  const known = claims.get(sendId);
  if (known) return Boolean(known.mine);
  let letGo = () => {};
  const ended = new Promise<void>((resolve) => { letGo = resolve; });
  // A fresh id is ours before the first storage write makes it visible.
  const claim: Claim = { letGo, mine: whenFree ? undefined : true };
  claims.set(sendId, claim);
  const ask = async (ifAvailable: boolean): Promise<boolean> => new Promise((answer, fail) => {
    locks.request("wink-line:" + lockId, { ifAvailable }, (lock) => {
      available = true;
      if (!lock || claims.get(sendId) !== claim) return answer(false);
      claim.mine = true;
      answer(true);
      return ended;
    }).catch(fail);
  });
  const drop = () => {
    available = false;
    if (claims.get(sendId) === claim) claims.delete(sendId);
    return false;
  };
  const free = await ask(Boolean(whenFree)).catch(drop);
  if (!whenFree) return free;
  const letGone = () => { if (unconfirmedSend(sendId) === null && !waitingChanges()[sendId]) letLineGo(sendId); };
  if (free) letGone();
  else if (claims.get(sendId) === claim) void ask(false).then((mine) => { if (mine) { letGone(); whenFree(); } }, drop);
  return free;
}

export function letLineGo(sendId: string): void {
  claims.get(sendId)?.letGo();
  claims.delete(sendId);
}
lineEnds.gone = letLineGo;
lineEnds.keep = (id) => void claimLine(id);
