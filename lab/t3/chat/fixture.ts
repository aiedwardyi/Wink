import type { OpenT3, RunEvent, Send, Receipt } from "./chat.ts";

export function eventFixture() {
  const calls: Send[] = [];
  const stops: { threadId: string; runId: string }[] = [];
  let emit: (event: RunEvent) => void;
  let closed = false;
  let root = "";
  const fixture = {
    calls, stops,
    get closed() { return closed; },
    get root() { return root; },
    send: async (_input: Send): Promise<Receipt> => ({ runId: "fixture-" + calls.length, delivery: "started" }),
    stop: async () => {},
    event(index: number, type: RunEvent["type"], text = "", override: Partial<RunEvent> = {}) {
      const { threadId, messageId } = calls[index];
      emit({ threadId, messageId, runId: "fixture-" + (index + 1), type, text, ...override });
    },
    open: (async (options) => {
      root = options.root;
      emit = options.onEvent;
      return {
        async send(input): Promise<Receipt> {
          calls.push(input);
          return fixture.send(input);
        },
        async stop(target) {
          stops.push(target);
          await fixture.stop();
        },
        async close() { closed = true; },
      };
    }) satisfies OpenT3,
  };
  return fixture;
}
