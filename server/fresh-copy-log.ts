/** The log line for a client whose place in the live updates could not be honoured. It names no client: an address or id does not belong in the log. */
export function freshCopyLine(missed: number | null, offered: boolean, relay: boolean): string {
  const why = missed !== null ? `${missed} updates missed` : offered ? "its place is from another run" : "no place given";
  return `[live-events] sent a fresh copy: ${why}, ${relay ? "through the relay" : "not through the relay"}`;
}
