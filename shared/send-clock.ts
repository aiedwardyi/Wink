let server: { at: number; since: number } | undefined;
let ahead = 0;
/** How far both wall clocks had moved against their steady ones at the last sample. */
let moved = 0;

/** The server's clock off this window's live stream, counted on by elapsed time: a send stamped by it is one the server never caps, so the line never moves when the server answers. `serverMoved` is how far the server's clock was set since it started, `asked` when this device opened the stream a hello answers. */
export function noteServerTime(at?: number, serverMoved = 0, asked = 0): void {
  const now = Date.now();
  const read = at === undefined ? 0 : now - at;
  const step = now - performance.now() - serverMoved - moved;
  moved += step;
  // A late sample reads further ahead too: only a steady clock, or a stamp older than its question, shows a changed clock.
  if (!server || !at || read < ahead || ahead < asked - at) ahead = read;
  // a sleep stops the steady clock as well, and then the sample does not read as far ahead
  else if (step > 0 && read - ahead > step - 1_000) ahead += step;
  server = at === undefined ? undefined : { at, since: performance.now() };
}

/** A moment of this device on the server's clock. Unlike sendClock it holds still when a sample is late and runs on while a phone sleeps. */
export const serverTime = (now = Date.now()): number => now - ahead;

function serverNow(clock: { at: number; since: number }): number {
  return Math.floor(clock.at + performance.now() - clock.since);
}

/** A send is newer than the newest row on screen, whatever this device's clock says; the server caps a sent time by the same rule, so both agree. */
export function sendClock(messages: readonly { at: number; actedAt?: number; waited?: boolean }[] = [], now = server ? serverNow(server) : Date.now()): number {
  let newest = 0;
  for (const row of messages) newest = Math.max(newest, row.at, row.waited ? 0 : row.actedAt ?? 0);
  return Math.max(now, newest + 1);
}
