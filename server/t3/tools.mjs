import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { scrubbedEnv } from "../config.ts";

// T3 supplies the native thread id. Keep Wink grants in the existing proxy processes.
const relay = [
  'const socket = require("node:net").connect(process.argv[1]);',
  'socket.on("error", () => process.exit(1));',
  'socket.on("close", () => process.exit());',
  'socket.write(JSON.stringify([process.env.T3CODE_THREAD_ID, process.argv[2]]) + "\\n");',
  'process.stdin.pipe(socket).pipe(process.stdout);',
].join("\n");

// A chat without a tool still gets a server that answers. Engines show a closed one to the person as a failure.
function answerWithoutTools(socket) {
  createInterface({ input: socket }).on("line", line => {
    try {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wink", version: "1.0.0" } }
        : method === "tools/list" ? { tools: [] } : {};
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    } catch {
      socket.destroy();
    }
  });
}

export async function openTools(integrations) {
  const bindings = new Map();
  const clients = new Map();
  const pipe = (process.platform === "win32" ? "\\\\.\\pipe\\" : "/tmp/") + "wink-chat-" + randomUUID();
  const listener = createServer(socket => {
    clients.set(socket, null);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    function start(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0 && buffer.length < 2048) return;
      socket.off("data", start);
      socket.setTimeout(0);
      try {
        if (end < 0 || end > 2048) throw new Error();
        const [id, key] = JSON.parse(buffer.subarray(0, end).toString());
        const binding = bindings.get(id);
        if (!binding || !["agents", "terminal"].includes(key)) throw new Error();
        const tool = integrations(binding.botId, binding.threadId, binding.depth)[key];
        if (!tool) {
          clients.set(socket, { binding });
          socket.unshift(buffer.subarray(end + 1));
          answerWithoutTools(socket);
          return;
        }
        clients.set(socket, { binding, key });
        const child = spawn(tool.command, tool.args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
          env: { ...scrubbedEnv(process.env), ...tool.env } });
        child.once("error", () => socket.destroy());
        child.stdin.on("error", () => socket.destroy());
        socket.once("close", () => child.kill());
        child.stdout.pipe(socket);
        child.stdin.write(buffer.subarray(end + 1));
        socket.pipe(child.stdin);
      } catch {
        socket.destroy();
      }
    }
    socket.on("data", start);
  });
  listener.listen(pipe);
  await once(listener, "listening");
  const mcpServers = Object.fromEntries(["agents", "terminal"].map(name => [name, {
    transport: { type: "stdio", command: process.execPath, args: ["-e", relay, pipe, name],
      env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] },
  }]));
  return {
    mcpServers,
    owner: id => bindings.get(id),
    // Muse needs the stdio entries on each session, with an explicit thread
    // environment. Only the relays travel to Muse. Grants stay in Wink.
    museServers(threadKey) {
      const id = Buffer.from(threadKey, "base64url").toString();
      const binding = bindings.get(id);
      if (!binding) return {};
      const allowed = integrations(binding.botId, binding.threadId, binding.depth);
      const servers = {};
      for (const [name, { transport }] of Object.entries(mcpServers)) {
        if (!allowed[name]) continue;
        const env = Object.fromEntries(transport.env.map(({ name, value }) => [name, value]));
        servers[name] = { transport: "stdio", command: transport.command, args: transport.args, env: { ...env, T3CODE_THREAD_ID: id } };
      }
      return servers;
    },
    bind(id, botId, threadId, depth = 0) {
      const prior = bindings.get(id);
      if (prior && (prior.botId !== botId || prior.threadId !== threadId)) throw new Error("Unexpected tool binding");
      if (prior?.depth === depth) return;
      for (const [socket, client] of clients) {
        if (prior && client?.binding === prior) socket.destroy();
      }
      bindings.set(id, { botId, threadId, depth });
    },
    refresh(botId) {
      for (const [socket, client] of clients) {
        if (client?.key !== "terminal" || client.binding.botId !== botId) continue;
        const { threadId, depth } = client.binding;
        if (!integrations(botId, threadId, depth).terminal) socket.destroy();
      }
    },
    close() {
      listener.close();
      for (const socket of clients.keys()) socket.destroy();
      bindings.clear();
    },
  };
}
