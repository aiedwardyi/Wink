import { chatRoutes } from "../../lab/t3/inner/mount.ts";
import { checkThread } from "../../lab/t3/compare/native-history.ts";
import { shellScope } from "../../lab/t3/compare/shell-scope.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { offered, permits } from "./screen-commands.mjs";
import { composerOptions } from "./screen-composer.mjs";
import { readProjectFile, screenFiles } from "./screen-files.mjs";
import { fillTalk, frameText, itemReader, presentPacket, talkHoles } from "./screen-talk.mjs";
import { z } from "zod";

const requestId = z.union([z.string().min(1).max(128), z.number().int().nonnegative()]);

// The page shows a plain defect to the user as it is.
function deny(requestId, reason = "Outside chat") {
  return { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: reason }] } };
}

function interrupted(requestId) {
  return { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 0 }] } };
}

// The page only lists an engine its settings name. They carry the engine and nothing else about the account.
function instances(providers = []) {
  return Object.fromEntries(providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]));
}

// The page shows initials for these. T3Screen.css finds them by color and draws Wink's logos.
const colors = { grokAgent: "#8b929c", gemini: "#aa7bfa" };

function restrict(packet, tag, projectId, cwd) {
  function config(value) {
    if (!value) return;
    value.providers = value.providers?.filter(p => p.enabled !== false).map(p => ({
      ...p, ...composerOptions(p, cwd), accentColor: colors[p.instanceId], auth: { status: p.auth?.status }, accounts: undefined, config: undefined, usageLimits: undefined,
      // Wink's saved copy of the chat only grows, so going back to an earlier message would leave the two apart.
      supportsConversationRollback: false,
      supportedRuntimeModes: ["approval-required", "full-access"].filter(mode =>
        !p.supportedRuntimeModes || p.supportedRuntimeModes.includes(mode)),
      runtimePaths: undefined, nativeSessions: undefined, message: undefined,
    }));
    // The client hides the button for its default. Use an unlisted mode only
    // for this display comparison. The server sets the actual thread mode.
    for (const key of ["settings", "sparseSettings"]) {
      if (value[key]) value[key] = { defaultRuntimeMode: "auto", providerInstances: instances(value.providers) };
    }
    for (const key of ["directEndpoints", "remoteOpenTargets", "availableEditors", "issues", "keybindings"]) {
      if (key in value) value[key] = [];
    }
    for (const key of ["secretReferences", "secretRequestReferences", "secretProviderSettings", "usageLimitSources",
      "managedPolicy", "environmentThemes", "hostPressure"]) delete value[key];
    if (value.observability) value.observability = { logsDirectoryPath: "chat", localTracingEnabled: false,
      otlpTracesEnabled: false, otlpMetricsEnabled: false, otlpLogsEnabled: false };
    offered(value.environment);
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
        offered(item.payload.environment);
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

/** What the page follows: the whole engine list, each time with the settings that make it show a new engine. */
function engineUpdates(values) {
  return values.flatMap(item => {
    if (item === null || ["snapshot", "compactSnapshot"].includes(item.type)) return [item];
    if (item.type !== "providerStatuses") return [];
    return [{ version: 1, type: "settingsPatched",
      payload: { set: { providerInstances: instances(item.payload.providers) } } }, item];
  });
}

export function screenSocket(screen, res, query, dispose) {
  const { host, t3ThreadId: threadId, projectId, history, current, prepare } = screen;
  const url = new URL("/ws" + query, host.origin.replace("http:", "ws:"));
  const ackWindow = url.searchParams.getAll("ackWindow").join() || "1";
  if (!chatRoutes(host.origin).socket(url) || url.searchParams.getAll("orchestrationProtocol").join() !== "2" ||
      !["1", "4"].includes(ackWindow)) throw new Refusal(403, "Invalid connection");
  const scope = shellScope(threadId, history);
  const files = screen.files ??= screenFiles(screen);
  const pending = new Map();
  const uploads = new Map();
  // A replacement connection may ask for the same command before the
  // engine has produced a row. The first connection owns it through Exit.
  const deliveries = screen.deliveries ??= new Map();
  const dispatches = new Map();
  const refusals = new Map();
  // One confirmation from the page covers this many results, and the engine has to count the same way.
  const socket = host.access.rpc(ackWindow);
  socket.binaryType = "arraybuffer";
  let closed = false, detached = false, cancelRefresh, unsubscribe;
  // Losing the response stream does not cancel work the PC already took.
  // Finish outstanding commands on their original socket, through receipt.
  function detach() {
    if (closed || detached) return;
    detached = true;
    unsubscribe?.();
    dispose();
    cancelRefresh?.();
    if (!commands) close();
  }
  function close() {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    if (!detached) {
      cancelRefresh?.();
      dispose();
    }
    for (const request of pending.values()) request.cancel?.();
    pending.clear();
    for (const key of dispatches.values()) {
      deliveries.get(key)?.resolve(null);
      deliveries.delete(key);
    }
    dispatches.clear();
    socket.close();
    if (!res.destroyed && !res.writableEnded) res.end();
  }
  // The page asks for its thread again and gets what it does not have. A command on its way is answered first.
  // Without its connection the page turns messages away, and it waits longer after each one it loses.
  let connected = false, commands = 0, stale = false;
  function renew() {
    if (connected && !ended()) res.write(":renew\n\n");
  }
  function refresh() {
    stale = commands > 0;
    if (stale) return;
    if (screen.writer) cancelRefresh = screen.writer.afterReply(renew);
    else renew();
  }
  let replacing = false;
  function rewind() {
    replacing = true;
    if (!commands && connected && !ended()) res.write(":rewind\n\n");
  }
  function answered() {
    commands--;
    if (detached) {
      if (!commands) close();
      return;
    }
    if (replacing) return rewind();
    if (stale) refresh();
  }
  const ended = () => closed || detached || res.destroyed || res.writableEnded;
  res.on("error", error => {
    console.warn("Chat page disconnected", error.name);
    detach();
  });
  res.once("close", detach);
  socket.onclose = socket.onerror = close;
  socket.onopen = () => {
    if (ended()) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
    res.write(":open\n\n");
    connected = true;
    unsubscribe = screen.writer?.line?.subscribe(rows => {
      if (ended()) return;
      const messages = rows.map(row => ({ ...row, threadId }));
      files.remember(messages);
      res.write(":waiting " + JSON.stringify(messages) + "\n\n");
    });
  };
  function link(rows) {
    if (connected && !ended() && rows.length) res.write(":rows " + JSON.stringify(rows) + "\n\n");
  }
  function write(packet) {
    if (packet._tag === "Exit" && dispatches.has(packet.requestId)) {
      const key = dispatches.get(packet.requestId);
      dispatches.delete(packet.requestId);
      deliveries.get(key)?.resolve(packet.exit);
      // Success is in the conversation. A write to a closing stream is
      // not proof that the page put the refused message back.
      if (packet.exit._tag === "Success") deliveries.delete(key);
      else refusals.set(packet.requestId, key);
    }
    if (ended()) return;
    res.write("data:" + JSON.stringify(packet) + "\n\n");
  }
  // The shell scope only knows what the page asked for, and it closes the chat on any other answer.
  const reader = itemReader(frame => socket.send(frame));
  let waiting = 0, order = Promise.resolve();
  socket.onmessage = ({ data }) => {
    if (closed) return;
    try {
      const frame = frameText(data);
      if (reader.take(frame)) return;
      const packet = JSON.parse(scope.response(frame).toString());
      if (detached && packet._tag === "Chunk") {
        socket.send(JSON.stringify({ _tag: "Ack", requestId: packet.requestId }));
        return;
      }
      if (!waiting && !talkHoles(packet).length) return forward(packet);
      // A question can finish without its answer. Read it first, and let no later update pass it.
      waiting++;
      order = order.then(() => fillTalk(packet, reader)).then(() => {
        waiting--;
        forward(packet);
      });
    } catch (error) {
      console.warn("Chat page closed:", error.message);
      close();
    }
  };
  function forward(packet) {
    if (closed) return;
    try {
      const bot = current();
      const { tag, find, cancel } = pending.get(packet.requestId) ?? {};
      restrict(packet, tag, projectId, bot.cwd);
      if (find) {
        if (packet._tag === "Chunk") packet.values.forEach(find);
        if (packet.exit?._tag === "Success" && packet.exit.value) find(packet.exit.value);
      }
      if (tag === "subscribeServerConfig" && packet._tag === "Chunk") {
        packet.values = engineUpdates(packet.values);
        if (!packet.values.length) {
          socket.send(JSON.stringify({ _tag: "Ack", requestId: packet.requestId }));
          return;
        }
      }
      if (packet._tag === "Exit") {
        if (packet.exit._tag !== "Success") cancel?.();
        else cancel?.accepted?.(packet.exit.value?.sequence);
        pending.delete(packet.requestId);
        const upload = uploads.get(packet.requestId);
        uploads.delete(packet.requestId);
        if (packet.exit._tag === "Success") {
          const { value } = packet.exit;
          if (tag === "assets.createUrl" || tag === "attachments.createUploadUrl") files.rewrite(value, upload);
          if (tag === "assets.persistChatAttachments") files.persisted(upload.attachments, value.attachments);
        }
      }
      presentPacket(packet, screen);
      if (tag === "orchestration.subscribeThread") {
        for (const value of packet.values ?? []) {
          if (value?.kind === "snapshot" && screen.links?.size) link([...screen.links]);
          screen.saved?.prepend(value);
          const { turnItems, visibleTurnItems, messages } = value.projection ?? {};
          for (const rows of [turnItems, visibleTurnItems, messages, value.event && [value.event.payload]]) files.remember(rows);
        }
      }
      write(packet);
      if (packet._tag === "Exit" && tag === "orchestration.dispatchCommand") answered();
    } catch (error) {
      console.warn("Chat page closed:", error.message);
      close();
    }
  };
  async function send(raw) {
    if (ended()) return;
    const packet = JSON.parse(raw);
    const { _tag, tag, id, payload } = packet;
    if (_tag === "Received") {
      const key = refusals.get(packet.requestId);
      if (key) {
        screen.stopped?.delete(key);
        deliveries.delete(key);
      }
      refusals.delete(packet.requestId);
      return;
    }
    if (_tag !== "Request") {
      if (!["Ack", "Interrupt", "Ping", "Eof"].includes(_tag)) return close();
      socket.send(JSON.stringify(packet));
      return;
    }
    if (!requestId.safeParse(id).success) return close();
    if (pending.has(id) || dispatches.has(id)) return close();
    let command = false, cancel;
    try {
      const bot = current();
      checkThread(payload, threadId);
      if (screen.readOnly && (tag === "orchestration.dispatchCommand" || tag === "attachments.createUploadUrl" ||
          tag === "assets.persistChatAttachments")) return write(deny(id));
      if (tag === "projects.readFile" || tag === "assets.createUrl" && payload.resource._tag !== "attachment") {
        const value = tag === "projects.readFile" ? await readProjectFile(payload, bot.cwd) : await files.project(payload.resource);
        current();
        return write({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
      }
      const picture = tag === "assets.createUrl" && files.saved(payload.resource);
      if (picture) return write({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: picture } });
      if (!permits(packet, threadId, screen) && !files.allow(packet)) return write(deny(id));
      if (tag === "orchestration.dispatchCommand") {
        commands++;
        command = true;
        const key = payload.type === "message.dispatch" && JSON.stringify([payload.commandId, payload.messageId]);
        if (key && screen.stopped?.has(key)) {
          refusals.set(id, key);
          write(interrupted(id));
          return answered();
        }
        const answers = Object.values(payload.attachmentsByQuestionId ?? {});
        if (!files.attached([payload.attachments ?? [], ...answers].flat())) {
          throw new Refusal(409, "This file is not in this chat. Attach it again.");
        }
        if (payload.type === "message.dispatch") {
          Object.assign(payload, { createdBy: "user", creationSource: "web" });
          const prior = deliveries.get(key);
          if (prior) {
            const exit = await prior.promise;
            if (exit) {
              if (exit._tag === "Failure") refusals.set(id, key);
              write({ _tag: "Exit", requestId: id, exit });
              return answered();
            }
          }
          deliveries.set(key, Promise.withResolvers());
          dispatches.set(id, key);
        }
        // A model is checked against the full list, which a chat opened right after startup may still be waiting for.
        const work = async signal => {
          if (payload.type === "message.dispatch" || payload.type === "queued-run.edit" || payload.modelSelection) {
            await host.checking?.catch(error => console.warn("Engine list unavailable", error.name));
          }
          if (!closed && !signal?.aborted) return prepare?.(payload, res.req?.headers);
        };
        const line = screen.writer?.line;
        const accepted = () => {
          write({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence: 0 } } });
          return answered();
        };
        if (screen.writer && key) {
          const result = await screen.writer.dispatch(payload, work, () => screen.stopped?.add(key),
            line && (() => line.add(payload, undefined, screen)));
          if (result?.queued || result?.cancelled) return accepted();
          cancel = result;
        } else if (line && payload.type.startsWith("queued-run.") && await screen.writer.run(() => line.command(payload, screen))) {
          return accepted();
        } else if (screen.writer && ["queue.resume", "queued-run.start", "prepared-run.retry"].includes(payload.type)) {
          cancel = await screen.writer.resume(work, screen.through);
        } else if (screen.writer && payload.type === "queued-run.edit") await screen.writer.run(work);
        else await work();
      }
      current();
    } catch (error) {
      cancel?.();
      if (command && error.status === 409 && error.message === "Working in another chat") {
        const failure = { _tag: "OrchestrationV2DispatchCommandError", commandId: payload.commandId,
          commandType: payload.type, message: error.message, cause: { _tag: "OrchestratorCommandRejectedError" } };
        write({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: failure }] } });
      // The person stopped it themselves, so the page gets the message back without an error.
      } else if (error.stopped) write(interrupted(id));
      else write(deny(id, error instanceof Refusal ? error.message : undefined));
      return command && answered();
    }
    if (closed || (!command && ended())) return cancel?.();
    // Another mounted chat can have a cached shell at the same sequence but for a different project.
    if (tag === "orchestration.subscribeShell") {
      delete payload.afterSequence;
      delete payload.knownProjectIdentities;
      payload.omitOlderSettled = false;
    }
    // Each update then brings the whole engine list, so nothing can be missed between two changes.
    if (tag === "subscribeServerConfig") {
      delete payload.providerStatusDeltas;
      delete payload.checkStampDeltas;
      delete payload.providerCatalogsOnDemand;
      delete payload.providerCatalogDigests;
    }
    scope.request(packet);
    const search = tag === "orchestration.searchThread" || tag === "orchestration.searchThreadStream";
    pending.set(id, { tag, cancel, find: search && await screen.saved?.find(payload, screen.questions) });
    if (tag === "attachments.createUploadUrl" || tag === "assets.persistChatAttachments") uploads.set(id, payload);
    if (!closed) socket.send(JSON.stringify(packet));
  }
  return { async receive(frames) {
    try {
      for (const frame of frames) await send(frame);
    } catch (error) {
      console.warn("Chat page request failed", error.name);
      close();
    }
  }, refresh, close, link, rewind };
}
