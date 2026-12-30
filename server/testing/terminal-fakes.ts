import { tmpdir } from "node:os";

type Data = (text: string) => void;
type Exit = (result: { exitCode: number }) => void;
type Scope = Record<string, unknown>;

function pty(pid: number, shell: string, args: string[], options: unknown) {
  const writes: string[] = [];
  const sizes: number[][] = [];
  return {
    pid, shell, args, options, writes, sizes, killed: false,
    data: undefined as Data | undefined,
    exit: undefined as Exit | undefined,
    onData(cb?: Data) { this.data = cb; },
    onExit(cb?: Exit) { this.exit = cb; },
    write(data: string) { this.writes.push(data); },
    resize(...size: number[]) { this.sizes.push(size); },
    kill() { this.killed = true; },
  };
}

export function terminalFakes() {
  const events: unknown[][] = [];
  const url = "http://127.0.0.1:8799/";
  const owner = { id: 1, mainFrame: { url }, getURL: () => url, isDestroyed: () => false, send: (...args: unknown[]) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const children: ReturnType<typeof pty>[] = [];
  const defaults = {
    resolveCwd: async () => tmpdir(),
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({
      spawn(shell: string, args: string[], options: unknown) {
        const child = pty(101 + children.length, shell, args, options);
        children.push(child);
        return child;
      },
    }),
    freeMemory: () => 1024 ** 4,
    setPriority: () => {},
  };
  return { defaults, event, owner, children, events, input: { botId: "bot-1", cols: 80, rows: 24 } };
}

export function paneMailbox(failures = 0) {
  let failing = failures;
  const notes: { mail: unknown; scope: Scope; text: string }[] = [];
  return {
    notes,
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "secret" }),
    notePane: async (mail: unknown, scope: Scope, text: string) => {
      if (failing-- > 0) throw new Error("connect ECONNREFUSED 127.0.0.1:9");
      notes.push({ mail, scope, text });
    },
  };
}
