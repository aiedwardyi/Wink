export function createStartupTiming(options: {
  now?: () => number;
  write?: (line: string) => void;
  fallbackMs?: number;
  main?: Record<string, number>;
} = {}) {
  const now = options.now ?? (() => process.uptime() * 1000);
  const write = options.write ?? console.log;
  const spans: Record<string, number> = { ...options.main };
  const tasks = new Map<string, Promise<unknown>>();
  let release!: () => void;
  const painted = new Promise<void>((resolve) => { release = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = 0;
  let lookups = 0;
  let lists = 0;
  let due = false;
  let serving = false;
  let released = false;
  let logged = false;
  let closed = false;
  let errors = 0;
  let done: ((values: Record<string, number>) => void) | undefined;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });

  const finish = (force = false) => {
    if ((!serving && !force) || !released) return;
    if (!closed && pending === lookups) settle();
    if ((!force && pending) || logged) return;
    logged = true;
    const values = Object.fromEntries(Object.entries({ ...spans, ...(pending ? { pending, closedAt: now() } : { checksReady: now() }), errors })
      .filter(([, value]) => Number.isFinite(value))
      .map(([key, value]) => [key, Math.round(value)]));
    write(`startup ${JSON.stringify(values)}`);
    done?.(values);
  };
  const mark = (name: string) => { spans[name] = now(); };
  const measure = <T>(name: string, work: () => T): T => {
    const start = now();
    try { return work(); }
    finally { spans[name] = (spans[name] ?? 0) + now() - start; }
  };
  const track = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    pending++;
    const start = now();
    try { return await work(); }
    finally {
      spans[name] = (spans[name] ?? 0) + now() - start;
      pending--;
      finish();
    }
  };
  const paint = (timings?: { firstResponse?: number; chatPaint?: number }) => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    Object.assign(spans, timings);
    mark("paintReceived");
    release();
    queueMicrotask(() => finish());
  };
  const fallBack = () => {
    if (released) return;
    spans.paintTimeout = 1;
    paint();
  };
  const armFallback = () => {
    timer = setTimeout(() => {
      if (!lists || due) return fallBack();
      due = true;
      armFallback();
    }, options.fallbackMs ?? 5_000);
    timer.unref?.();
  };
  return {
    /** Runs once with the spans the startup line logs. */
    onDone(listener: (values: Record<string, number>) => void): void { done = listener; },
    mark,
    measure,
    track,
    paint,
    /** A chat list being read: no page can paint before it, so a fallback due meanwhile comes with its end, or after its own time once more. */
    async listing<T>(work: Promise<T>): Promise<T> {
      lists++;
      try { return await work; }
      finally {
        lists--;
        if (due) fallBack();
      }
    },
    /** `lookup`: only asks the internet, so settled() does not wait for it. */
    afterPaint(name: string, work: () => Promise<unknown>, kind?: "lookup"): void {
      pending++;
      if (kind) lookups++;
      const task = painted.then(async () => {
        const start = now();
        try { if (!closed) return await work(); }
        catch (error) { errors++; throw error; }
        finally {
          spans[name] = now() - start;
          pending--;
          if (kind) lookups--;
          finish();
        }
      });
      tasks.set(name, task);
      void task.catch(() => console.error(`startup task failed: ${name}`));
    },
    /** Work already running that the server did not wait for before it answered. */
    background(name: string, work: Promise<unknown>): void { tasks.set(name, track(name, () => work)); },
    /** Every after-paint job but the lookups has finished; never resolves when startup closed first. */
    settled(): Promise<void> { return settled; },
    waitFor(name: string): Promise<unknown> {
      return tasks.get(name)?.then(() => {}, () => {}) ?? Promise.resolve();
    },
    /** Any of these jobs is still running. */
    starting(...names: string[]): boolean {
      return names.some((name) => tasks.has(name) && spans[name] === undefined);
    },
    beforeRequest(method: string, path: string): Promise<unknown> | undefined {
      const waits = (...names: string[]) => {
        const held = names.flatMap((name) => tasks.get(name) ?? []);
        return held.length ? Promise.allSettled(held) : undefined;
      };
      // Pickers show the engines' live model lists.
      if (method === "GET" && ["/api/instances", "/api/accounts"].includes(path)) return waits("models");
      if (["GET", "HEAD", "OPTIONS"].includes(method) || ["/api/diag/cold-open", "/api/internal/google-account", "/api/internal/terminal-bridge", "/api/attachments"].includes(path)) return;
      // The bot edit route waits on its own, per account for a model switch.
      if (method === "PATCH" && /^\/api\/bots\/[\w-]+$/.test(path)) return;
      // Stop and the cancel of a send go to a turn that may still wait for its engine.
      if (method === "POST" ? /^\/api\/(?:(?:bots|groups)\/[\w-]+\/interrupt|joined\/rooms\/[\w-]+\/stop)$/.test(path) : method === "DELETE" && /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/.test(path)) return;
      // A send is saved and answered first. A turn and a prewarm wait for their own bot's engine; the rest here judge by no account.
      if (method === "POST" && /^\/api\/(?:(?:bots|groups)\/[\w-]+\/(?:messages|prewarm|read)|bots\/[\w-]+\/tasks\/[\w-]+\/resume|joined\/rooms\/[\w-]+\/read|team\/active|diag\/chat-switch)$/.test(path)) return;
      return waits("accounts", "models");
    },
    close(): void {
      closed = true;
      spans.closed = 1;
      paint();
      finish(true);
    },
    serving(): void {
      serving = true;
      mark("serverReady");
      armFallback();
    },
  };
}

type StartupTiming = ReturnType<typeof createStartupTiming>;
const SLOT = Symbol.for("wink.startupTiming");
const shared = globalThis as typeof globalThis & { [SLOT]?: StartupTiming };
export const startupTiming = shared[SLOT] ??= createStartupTiming({ main: {
  mainWindow: Number(process.env.OMB_STARTUP_WINDOW_MS),
  mainFork: Number(process.env.OMB_STARTUP_FORK_MS),
} });
