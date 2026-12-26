// A line on its way to the PC belongs to the window it was typed in, until that window is gone: the window holds a lock
// named by the line's sendId, and the browser lets go of it when the window closes, crashes or reloads.
import { lineEnds, unconfirmedSend, waitingChanges } from "./drafts";

const locks: LockManager | undefined = globalThis.navigator?.locks;
type Claim = { mine?: true; letGo: () => void };
/** The lines this window has or has asked for. */
const claims = new Map<string, Claim>();

/** False on plain http from another device: a page there takes over what it finds when it loads, and nothing later. */
export const hasLineLocks = Boolean(locks);

/** True when the line is this window's. `whenFree`: false when another window has it, and called once that one has let go.
 * A line that is gone by then is let go of at once. */
export async function claimLine(sendId: string, whenFree?: () => void): Promise<boolean> {
  if (!locks) return true;
  const known = claims.get(sendId);
  if (known) return Boolean(known.mine);
  let letGo = () => {};
  const ended = new Promise<void>((resolve) => { letGo = resolve; });
  const claim: Claim = { letGo };
  claims.set(sendId, claim);
  const ask = async (ifAvailable: boolean): Promise<boolean> => new Promise((answer, fail) => {
    locks.request("wink-line:" + sendId, { ifAvailable }, (lock) => {
      if (!lock || claims.get(sendId) !== claim) return answer(false);
      claim.mine = true;
      answer(true);
      return ended;
    }).catch(fail);
  });
  const drop = () => {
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
