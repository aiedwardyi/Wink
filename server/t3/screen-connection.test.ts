import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

class Engine {
  sent: string[] = [];
  onopen?: () => void;
  close = vi.fn();
  send(frame: string) { this.sent.push(frame); }
}

class Page extends EventEmitter {
  lines: string[] = [];
  writeHead() {}
  end() {}
  write(line: string) { this.lines.push(line.trim()); }
}

function chat(engine: Engine) {
  return {
    host: { origin: "http://127.0.0.1:8799", providers: [], access: { rpc: () => engine } },
    t3ThreadId: "native", projectId: "project", current: () => ({ cwd: "work" }),
  };
}

type Channel = { refresh(): void; receive(frames: string[]): Promise<void> };

// The page turns messages away while it is not connected, so nothing here may cost it a working connection.
async function connect() {
  const { screenSocket } = await vi.importActual<{
    screenSocket(screen: ReturnType<typeof chat>, res: Page, query: string, dispose: () => void): Channel;
  }>("./screen-socket.mjs");
  const engine = new Engine(), page = new Page();
  const channel = screenSocket(chat(engine), page, "?orchestrationProtocol=2", () => {});
  engine.onopen?.();
  return { channel, engine, page };
}

it("keeps the page connected when its chat gets messages from another PC", async () => {
  const { channel, engine, page } = await connect();
  channel.refresh();
  expect(engine.close).not.toHaveBeenCalled();
  expect(page.lines).toEqual([":open", ":renew"]);
});

it("answers the page when it checks its connection", async () => {
  const { channel, engine, page } = await connect();
  await channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] })]);
  expect(engine.sent.map(frame => JSON.parse(frame))).toMatchObject([{ tag: "server.probe" }]);
  expect(page.lines).toEqual([":open"]);
});
