// Only the provider receives the expanded context. T3 persists the opaque turn reference.
const { ChildProcess } = require("node:child_process");
const { museShrinkArgs } = require("./shrink.cjs");
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { BroadcastChannel, isMainThread, getEnvironmentData, setEnvironmentData } = require("node:worker_threads");
delete process.env.NODE_OPTIONS;

// The preload keeps keys out of provider settings and every other child's environment.
const keySlot = "wink-gemini-keys";

// Provider workers can start after the queue was saved. Resolve the opaque
// reference on the host only when the adapter actually writes the turn.
const pending = new Map();
const bridge = new BroadcastChannel("wink-provider-input");
bridge.unref();
function ask(request, id) {
  process.stdout.write("wink:pickup:" + request + ":" + id + "\n");
}
function answer({ request, id, instructions }) {
  const call = pending.get(request);
  if (!call || call.id !== id) return false;
  pending.delete(request);
  call.resolve(instructions);
  return true;
}
bridge.onmessage = ({ data }) => {
  if (data.geminiKeys) setEnvironmentData(keySlot, data.geminiKeys);
  else if (data.told && isMainThread) tell(data.told);
  else if (data.pickup && isMainThread) ask(data.request, data.id);
  else if (!data.pickup) answer(data);
};
function pickup(id) {
  const request = randomUUID();
  return new Promise(resolve => {
    pending.set(request, { resolve, id });
    if (isMainThread) ask(request, id);
    else bridge.postMessage({ pickup: true, request, id });
  });
}
if (isMainThread) {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    const data = JSON.parse(line);
    if (data.geminiKeys) {
      setEnvironmentData(keySlot, data.geminiKeys);
      bridge.postMessage(data);
      process.stdout.write("wink:gemini-ready\n");
      return;
    }
    if (data.request && !answer(data)) bridge.postMessage(data);
  });
  lines.on("close", () => process.emit("SIGTERM"));
}

const encode = value => Buffer.from(value).toString("base64url");
function tell(told) {
  if (isMainThread) process.stdout.write("wink:told:" + encode(JSON.stringify(told)) + "\n");
  else bridge.postMessage({ told });
}
function brief(conversation, owner, started, replaces = false) {
  return pickup("brief:" + encode(JSON.stringify([conversation, owner, started, replaces])));
}

function codex() {
  const starting = new Map();
  const owners = new Map();
  return {
    words: ["thread/start", "thread/resume", "thread/fork", "turn/start", "turn/steer"],
    conversation: m => m.params?.threadId,
    async edit({ id, method, params }) {
      if (!params) return;
      if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
        const owner = params.config?.["shell_environment_policy.set.T3CODE_THREAD_ID"] ?? owners.get(params.threadId);
        if (!owner) return;
        delete params.config?.["mcp_servers.t3-code"];
        delete params.config?.["mcp_servers.t3-code-direct"];
        const started = method !== "thread/resume";
        const conversation = started ? randomUUID() : params.threadId;
        if (started) starting.set(id, { conversation, owner });
        else owners.set(conversation, owner);
        params.developerInstructions = await brief(conversation, owner, started) ?? "";
        return true;
      }
      if (method === "turn/start" && params.additionalContext && owners.has(params.threadId)) {
        for (const key of Object.keys(params.additionalContext)) {
          if (key.startsWith("t3_code_") && key !== "t3_code_workspace") delete params.additionalContext[key];
        }
        return true;
      }
    },
    read(line) {
      if (!starting.size && !line.includes("contextCompaction") && !line.includes("thread/compacted")) return;
      const { id, result, error, method, params } = JSON.parse(line);
      const entry = starting.get(id);
      if (entry && (result || error)) {
        starting.delete(id);
        const conversation = result?.thread?.id;
        if (conversation) {
          owners.set(conversation, entry.owner);
          tell({ conversation, was: entry.conversation });
        }
      }
      if (method === "thread/compacted" || method === "item/completed" && params?.item?.type === "contextCompaction") {
        tell({ conversation: params.threadId });
      }
    },
  };
}

const retain = part => !(part.type === "text" && part.text?.startsWith("<runtime_info>"));
function engineFor({ args = [], envPairs = [] } = {}) {
  if (args.includes("app-server")) return codex();
  const owner = envPairs.find(pair => pair.startsWith("T3CODE_THREAD_ID="))?.slice("T3CODE_THREAD_ID=".length);
  if (!owner) return;
  if (args.includes("serve") && args.includes("--trust-workspace")) {
    let current;
    return {
      words: ["session/start", "session/resume", "turn/"],
      conversation: m => m.params?.sessionId,
      async edit({ method, params }) {
        if (!params) return;
        if (method === "session/start" || method === "session/resume") {
          current = params.sessionId;
          const config = params.config ??= {};
          delete config.mcpServers?.["t3-code"];
          const servers = await pickup("muse:" + encode(owner));
          if (servers && Object.keys(servers).length) config.mcpServers = { ...config.mcpServers, ...servers };
          return true;
        }
        if (method?.startsWith("turn/") && Array.isArray(params.input)) {
          current = params.sessionId ?? current;
          params.input = params.input.filter(retain);
          return true;
        }
      },
      read(line) {
        if (current && line.includes('"compaction"') && /"kind"\s*:\s*"compaction"/.test(line)) tell({ conversation: current });
      },
    };
  }
  const session = /(?:^| )--(session-id|resume)[= ]([0-9a-f-]{36})(?: |$)/i.exec(args.join(" "));
  if (session) {
    const conversation = session[2];
    return {
      words: ['"initialize"', "mcp_set_servers"],
      conversation: () => conversation,
      async edit({ request }) {
        if (request?.subtype === "initialize") {
          delete request.hooks?.SubagentStart;
          request.appendSystemPrompt = await brief(conversation, owner, session[1] === "session-id", true) ?? "";
          return true;
        }
        if (request?.subtype === "mcp_set_servers") {
          delete request.servers?.["t3-code"];
          return true;
        }
      },
      read(line) {
        if (line.includes('"compact_boundary"')) tell({ conversation });
      },
    };
  }
  const loaded = new Set();
  return {
    words: ["session/"],
    conversation: m => m.params?.sessionId,
    edit({ method, params }) {
      if (!method?.startsWith("session/") || !params) return;
      if (Array.isArray(params.mcpServers)) params.mcpServers = params.mcpServers.filter(server => server.name !== "t3-code");
      if (method === "session/load" || method === "session/resume") loaded.add(params.sessionId);
      if (method === "session/close") loaded.delete(params.sessionId);
      if (method === "session/prompt" && Array.isArray(params.prompt)) {
        const first = loaded.delete(params.sessionId);
        params.prompt = params.prompt.filter(retain);
        for (const part of params.prompt) {
          if (part.type !== "text") continue;
          const wrapped = /^<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\n\n<user_request>\n([\s\S]*)\n<\/user_request>$/.exec(part.text);
          if (!wrapped) continue;
          part.text = wrapped[1];
          if (!first) tell({ conversation: params.sessionId });
        }
      }
      return true;
    },
  };
}

// Echoes can cross pipe chunks, including the final line without a newline.
// Returns a way to add whole lines of our own to what the engine reads.
function watch(stream, read) {
  const push = stream.push;
  let pending, ended;
  function forward(bytes) {
    if (!read && !bytes.includes("[wink-context:")) return push.call(stream, bytes);
    const text = bytes.toString();
    if (read) for (const line of text.split("\n")) {
      if (!line) continue;
      try { read(line); } catch { /* Plain diagnostic lines also go through this pipe. */ }
    }
    const clean = text.replace(/\[wink-context:([a-f0-9-]{36})\].*?\[end-wink:\1\]/g, "[wink:$1]");
    return push.call(stream, clean === text ? bytes : Buffer.from(clean));
  }
  stream.push = function (data) {
    if (data === null) {
      if (pending) forward(pending);
      pending = undefined;
      ended = true;
      return push.call(this, null);
    }
    const chunk = pending ? Buffer.concat([pending, data]) : data;
    const end = chunk.lastIndexOf(10) + 1;
    pending = end < chunk.length ? chunk.subarray(end) : undefined;
    return !end || forward(chunk.subarray(0, end));
  };
  return line => ended || push.call(stream, Buffer.from(JSON.stringify(line) + "\n"));
}

// A withdrawn report is not written, so nothing would tell the engine that its steer was read.
// It holds the running reply for that, and answers a refusal by starting another reply.
function steerRead({ id, method, params, type, priority, uuid }) {
  if (type === "user" && priority === "next") return [{ type: "command_lifecycle", command_uuid: uuid, state: "started" }];
  if (method !== "turn/steer") return;
  const { threadId, expectedTurnId: turnId, clientUserMessageId: clientId } = params;
  const lines = [{ jsonrpc: "2.0", id, result: { turnId } }];
  if (clientId) lines.push({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(),
    item: { type: "userMessage", id: clientId, clientId, content: [] } } });
  return lines;
}

const turns = ["turn/start", "turn/steer", "session/prompt"];
const marker = /\[wink:([a-f0-9-]{36})\](\r?\n)?/;
async function expand(message, conversation) {
  // Muse's displayText must retain the original reference.
  const params = message.params ?? message.message ?? message;
  const parts = params.input ?? params.prompt ?? params.content;
  const target = Array.isArray(parts) ? parts.find(part => marker.test(part?.text)) : params;
  const key = typeof target?.content === "string" ? "content" : "text";
  const match = marker.exec(target?.[key]);
  if (!match) return;
  const id = match[1];
  const text = await pickup(conversation ? id + ":" + encode(conversation) : id);
  const read = text === false && steerRead(message);
  if (read) return read;
  if (typeof text !== "string") throw new Error("Provider context unavailable");
  target[key] = target[key].replace(match[0], () => text
    ? "[wink-context:" + id + "]" + text + "[end-wink:" + id + "]" + (match[2] ?? "")
    : "");
  return true;
}

const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const marker = options?.envPairs?.find(pair => pair.startsWith("WINK_GEMINI_KEY_ID="));
  if (marker) {
    const entry = getEnvironmentData(keySlot)?.[marker.slice("WINK_GEMINI_KEY_ID=".length)];
    options = { ...options, envPairs: options.envPairs.filter(pair => pair !== marker && !/^GEMINI_API_KEY=/i.test(pair)) };
    if (options.args.includes("acp")) {
      if (!entry?.key || entry.path !== options.file) throw new Error("Chat engine unavailable");
      options.envPairs.push("GEMINI_API_KEY=" + entry.key);
    }
  }
  const museServe = options?.args?.includes("serve") && options.args.some(arg => /muse/i.test(String(arg)));
  const next = museServe ? { ...options, args: [...options.args, ...museShrinkArgs()] } : options;
  const result = spawn.call(this, { ...next, windowsHide: true });
  if (!this.stdin) return result;
  const engine = engineFor(options);
  const output = this.stdout;
  let say;
  // The writable queue keeps asynchronous pickups in the order of corked writes.
  const write = this.stdin._write;
  this.stdin._writev = null;
  this.stdin._write = function (chunk, encoding, done) {
    const edit = engine?.words.some(word => chunk.includes(word));
    const reference = chunk.includes("[wink:") && (turns.some(word => chunk.includes(word)) || chunk.includes('"type":"user"'));
    if (!edit && !reference) return write.call(this, chunk, encoding, done);
    let message;
    try { message = JSON.parse(chunk.toString()); } catch { return write.call(this, chunk, encoding, done); }
    const turn = reference && (turns.includes(message?.method) || message?.type === "user");
    if (!message || !edit && !turn) return write.call(this, chunk, encoding, done);
    if (!say && output) say = watch(output, engine?.read);
    const send = async () => {
      const changed = edit && await engine.edit(message);
      const expanded = turn && await expand(message, engine?.conversation(message));
      if (Array.isArray(expanded)) {
        expanded.forEach(say);
        return done();
      }
      if (!changed && !expanded) return write.call(this, chunk, encoding, done);
      write.call(this, Buffer.from(JSON.stringify(message) + "\n"), "buffer", done);
    };
    send().catch(done);
  };
};
