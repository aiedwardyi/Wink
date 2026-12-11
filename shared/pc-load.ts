/** A PC's load reading describes it for at most three minutes. */
export const PC_LOAD_STALE_MS = 3 * 60_000;

export const freshLoad = <T extends { at: number }>(load: T | undefined, now: number) =>
  load && now - load.at <= PC_LOAD_STALE_MS ? load : undefined;
