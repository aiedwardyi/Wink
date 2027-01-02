// The browser's locks for tests that open several windows: they share them, and a window that closes lets go of its own.
type Ask = { owner: symbol; run: (lock: { name: string } | null) => Promise<void> | void };
const queues = new Map<string, Ask[]>();

function leave(name: string, gone: (ask: Ask) => boolean) {
  const queue = queues.get(name)!;
  const rest = queue.filter((ask) => !gone(ask));
  queues.set(name, rest);
  if (rest[0] && rest[0] !== queue[0]) grant(name, rest[0]);
}

function grant(name: string, ask: Ask) {
  void Promise.resolve().then(async () => {
    if (queues.get(name)?.[0] !== ask) return;
    await ask.run({ name });
    leave(name, (each) => each === ask);
  });
}

/** Call before the window's modules load; the result closes the window. */
export function openWindowLocks(): () => void {
  const owner = Symbol("window");
  const request = async (name: string, { ifAvailable }: { ifAvailable?: boolean }, run: Ask["run"]) => {
    const ask = { owner, run };
    const queue = queues.get(name) ?? [];
    if (ifAvailable && queue.length) return void Promise.resolve().then(() => run(null));
    queues.set(name, [...queue, ask]);
    if (!queue.length) grant(name, ask);
  };
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return () => { for (const name of queues.keys()) leave(name, (ask) => ask.owner === owner); };
}

/** Plain http has no locks. */
export function removeWindowLocks(): void {
  queues.clear();
  Reflect.deleteProperty(navigator, "locks");
}
