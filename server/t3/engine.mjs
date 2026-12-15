/**
 * Runs one engine for every chat. After it exits, the next request starts it again.
 * @param {(contexts: Map<string, object>) => Promise<object>} start
 */
export function createEngine(start) {
  const contexts = new Map();
  let job, closing, running;
  let cleanup = Promise.resolve();

  function boot() {
    const started = cleanup.then(() => start(contexts)).then(host => {
      running = host;
      void host.closed?.then(() => {
        if (job !== started || closing) return;
        job = undefined;
        running = undefined;
        // Ends the passes of the engine that is gone before the next one opens the same data.
        cleanup = Promise.resolve(host.close()).catch(() => {});
      });
      return host;
    });
    started.catch(() => { if (job === started) job = undefined; });
    return started;
  }

  return {
    current: () => running,
    /** With `requested` false, only an engine that still runs is returned. */
    async get(requested = true) {
      if (closing || (!job && !requested)) throw new Error("Chat engine stopped");
      return job ??= boot();
    },
    async close() {
      closing = true;
      await (await job)?.close();
    },
  };
}
