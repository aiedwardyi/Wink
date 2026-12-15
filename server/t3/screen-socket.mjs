import { chatRoutes } from "../../lab/t3/inner/mount.ts";
import { createNativeApproval } from "../../lab/t3/compare/native-approval.ts";
import { permits } from "../../lab/t3/compare/native-commands.ts";
import { checkThread } from "../../lab/t3/compare/native-history.ts";
import { shellScope } from "../../lab/t3/compare/shell-scope.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { readProjectFile, screenFiles } from "./screen-files.mjs";
import { z } from "zod";

const requestId = z.union([z.string().min(1).max(128), z.number().int().nonnegative()]);

function deny(requestId) {
  return { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "Outside chat" }] } };
}

function restrict(packet, tag, projectId, providers) {
  function config(value) {
    if (!value) return;
    // The client hides the button for its default. Use an unlisted mode only
    // for this display comparison. The server sets the actual thread mode.
    if (value.settings) value.settings = { defaultRuntimeMode: "auto" };
    if (value.sparseSettings) value.sparseSettings = { defaultRuntimeMode: "auto" };
    for (const key of ["directEndpoints", "remoteOpenTargets", "availableEditors", "issues", "keybindings"]) {
      if (key in value) value[key] = [];
    }
    for (const key of ["secretReferences", "secretRequestReferences", "secretProviderSettings", "usageLimitSources",
      "managedPolicy", "environmentThemes", "hostPressure"]) delete value[key];
    if (value.observability) value.observability = { logsDirectoryPath: "chat", localTracingEnabled: false,
      otlpTracesEnabled: false, otlpMetricsEnabled: false, otlpLogsEnabled: false };
    value.providers = value.providers?.filter(p => providers.some(row => row.instanceId === p.instanceId)).map(p => ({
      ...p, auth: { status: p.auth?.status }, accounts: undefined, config: undefined, skills: [], usageLimits: undefined,
      supportedRuntimeModes: ["approval-required", "full-access"].filter(mode =>
        !p.supportedRuntimeModes || p.supportedRuntimeModes.includes(mode)),
      runtimePaths: undefined, workspaceSnapshots: undefined, nativeSessions: undefined, message: undefined,
    }));
    for (const key of ["cwd", "hostname", "keybindingsConfigPath", "scratchWorkspaceRoot", "newProjectsRoot"]) {
      if (key in value) value[key] = "chat";
    }
  }
  function projects(value) {
    if (value?.projects) value.projects = value.projects.filter(p => p.id === projectId);
  }
  if (packet._tag === "Chunk" && ["subscribeServerConfig", "subscribeServerLifecycle", "orchestration.subscribeShell"].includes(tag)) {
    for (const [index, item] of packet.values.entries()) {
      if (item === null) continue;
      if (item.type === "snapshot" || item.type === "compactSnapshot") config(item.config);
      if (item.type === "providerStatuses") config(item.payload);
      if (item.type === "welcome") {
        delete item.payload.bootstrapThreadId;
        delete item.payload.bootstrapProjectId;
      }
      if (item.kind === "snapshot") projects(item.snapshot);
      if (item.kind === "project.updated" && item.project.id !== projectId ||
          item.kind === "project.removed" && item.projectId !== projectId) {
        packet.values[index] = { kind: "cursor", sequence: item.sequence };
      }
    }
  }
  const value = packet.exit?.value;
  if (value?.providers) config(value);
  projects(value);
  return packet;
}

export function screenSocket(screen, res, query, dispose) {
  const { host, t3ThreadId: threadId, projectId, history, current, prepare } = screen;
  const url = new URL("/ws" + query, host.origin.replace("http:", "ws:"));
  const batch = url.searchParams.getAll("ackWindow").join() || "1";
  if (!chatRoutes(host.origin).socket(url) || url.searchParams.getAll("orchestrationProtocol").join() !== "2" ||
      !["1", "4"].includes(batch)) throw new Refusal(403, "Invalid connection");
  const scope = shellScope(threadId, history);
  const files = screen.files ??= screenFiles(screen);
  const pending = new Map();
  const uploads = new Map();
  const approvals = createNativeApproval(threadId);
  const socket = host.access.rpc();
  socket.binaryType = "arraybuffer";
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    dispose();
    approvals.close();
    socket.close();
    res.end();
  }
  res.once("close", close);
  socket.onclose = socket.onerror = close;
  socket.onopen = () => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
    res.write(":open\n\n");
  };
  function write(packet) {
    const frame = JSON.stringify(packet).replace(/\[wink:[a-f0-9-]{36}\]\\n/g, "");
    res.write("data:" + frame + "\n\n");
  }
  socket.onmessage = ({ data }) => {
    try {
      current();
      const scoped = scope.response(data instanceof ArrayBuffer ? Buffer.from(data) : data);
      const packet = JSON.parse(scoped.toString());
      const tag = pending.get(packet.requestId);
      if (tag === "orchestration.subscribeThread") approvals.observe(scoped);
      restrict(packet, tag, projectId, host.providers);
      if (tag === "subscribeServerConfig" && packet._tag === "Chunk") {
        packet.values = packet.values.filter(item => item === null ||
          ["snapshot", "compactSnapshot", "providerStatuses"].includes(item.type));
        if (!packet.values.length) {
          socket.send(JSON.stringify({ _tag: "Ack", requestId: packet.requestId }));
          return;
        }
      }
      if (packet._tag === "Exit") {
        pending.delete(packet.requestId);
        const upload = uploads.get(packet.requestId);
        uploads.delete(packet.requestId);
        if (packet.exit._tag === "Failure") return write(deny(packet.requestId));
        if (tag === "assets.createUrl" || tag === "attachments.createUploadUrl") {
          files.rewrite(packet.exit.value, upload);
        }
      }
      checkThread(packet, threadId);
      if (tag === "orchestration.subscribeThread") {
        for (const value of packet.values ?? []) {
          screen.saved?.prepend(value);
          files.remember(value.projection?.turnItems);
          files.remember(value.projection?.visibleTurnItems);
          if (value.event?.type === "turn-item.updated") files.remember([value.event.payload]);
        }
      }
      write(packet);
    } catch {
      close();
    }
  };
  async function send(raw) {
    const packet = JSON.parse(raw);
    const { _tag, tag, id, payload } = packet;
    if (_tag !== "Request") {
      if (!["Ack", "Interrupt", "Ping", "Eof"].includes(_tag)) return close();
      const count = _tag === "Ack" ? Number(batch) : 1;
      for (let i = 0; i < count; i++) socket.send(JSON.stringify(packet));
      return;
    }
    if (!requestId.safeParse(id).success) return close();
    if (pending.has(id)) return close();
    try {
      const bot = current();
      checkThread(payload, threadId);
      if (tag === "projects.readFile" || tag === "assets.createUrl" && payload.resource._tag !== "attachment") {
        const value = tag === "projects.readFile" ? await readProjectFile(payload, bot.cwd) : await files.project(payload.resource);
        current();
        return write({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
      }
      const picture = tag === "assets.createUrl" && files.saved(payload.resource);
      if (picture) return write({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: picture } });
      let command = raw;
      if (tag === "orchestration.dispatchCommand" && (payload.modelSelection || payload.type === "message.dispatch")) {
        await host.checking;
      }
      if (tag === "orchestration.dispatchCommand" && payload.attachments?.length && files.attached(payload.attachments)) {
        const records = payload.context?.records?.filter(row => !["image", "file"].includes(row.kind) ||
          !payload.attachments.some(file => file.id === row.attachmentId));
        command = JSON.stringify({ ...packet, payload: { ...payload, attachments: [],
          ...(records && { context: { ...payload.context, records } }) } });
      }
      if (tag === "server.getSettings" || (!permits(command, threadId, () => {}, host.providers) &&
          !approvals.permits(raw) && !files.allow(packet))) return write(deny(id));
      if (tag === "orchestration.dispatchCommand") await prepare(payload, files.tags(payload.attachments));
      current();
    } catch {
      return write(deny(id));
    }
    // Another mounted chat can have a cached shell at the same sequence but for a different project.
    if (tag === "orchestration.subscribeShell") {
      delete payload.afterSequence;
      delete payload.knownProjectIdentities;
      payload.omitOlderSettled = false;
    }
    scope.request(packet);
    pending.set(id, tag);
    if (tag === "attachments.createUploadUrl") uploads.set(id, payload);
    if (!closed) socket.send(JSON.stringify(packet));
  }
  return { async receive(frames) {
    try {
      for (const frame of frames) await send(frame);
    } catch {
      close();
    }
  }, close };
}
