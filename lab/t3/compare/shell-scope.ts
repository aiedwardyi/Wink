import { checkThread, type historyScope } from "./native-history.ts";

type Packet = { _tag: string; id?: string | number; tag?: string; payload?: Record<string, unknown> };
const pages = new Set(["orchestration.getOlderSettledThreads", "orchestration.getArchivedShellSnapshot",
  "orchestration.getThreadFamily"]);

export function shellScope(threadId: string, history?: ReturnType<typeof historyScope>) {
  const pending = new Map<string, string>();
  function request(packet: Packet) {
    if (packet._tag !== "Request") return;
    const id = String(packet.id);
    if (pending.has(id)) throw new Error("Duplicate request");
    const tag = packet.tag!;
    pending.set(id, tag);
    if (tag === "orchestration.subscribeShell" || pages.has(tag)) {
      // Filter explicit thread rows before any shell data enters the browser.
      packet.payload = { ...packet.payload, compactIds: false, compactShell: false };
      if (tag === "orchestration.subscribeShell") packet.payload.acceptShellDeltas = true;
    } else if (tag === "orchestration.subscribeThread") {
      packet.payload = { ...packet.payload, acceptCompactIds: false };
      if (!history) packet.payload.acceptBoundedSnapshot = false;
    }
  }

  function snapshot(data: { threads: { id: string }[]; archivedThreads?: { id: string }[];
    counts?: unknown[]; olderSettled?: { counts: unknown[] }; idTable?: unknown; compactShell?: unknown }) {
    if (data.idTable || data.compactShell) throw new Error("Unexpected compact snapshot");
    data.threads = data.threads.filter(row => row.id === threadId);
    if (data.archivedThreads) data.archivedThreads = data.archivedThreads.filter(row => row.id === threadId);
    if (data.counts) data.counts = [];
    if (data.olderSettled) data.olderSettled.counts = [];
    checkThread(data, threadId);
  }

  function response(frame: string | Buffer) {
    const packet = JSON.parse(frame.toString());
    const id = String(packet.requestId);
    const tag = pending.get(id);
    if (!tag && (packet._tag === "Exit" || packet._tag === "Chunk")) throw new Error("Unknown response");
    if (packet._tag === "Exit") pending.delete(id);
    if (tag === "orchestration.subscribeThread" && packet._tag === "Chunk") {
      for (const item of packet.values) {
        if (item.kind === "snapshot") {
          if (item.idTable || item.projection.thread.id !== threadId) throw new Error("Unexpected snapshot");
          checkThread(item.projection, threadId);
          history?.remember(item.historyCursor, item.projection.visibleTurnItems);
        } else if (item.kind === "event") {
          if (item.event.threadId !== threadId) throw new Error("Unexpected thread event");
          checkThread(item.event.payload, threadId);
        } else if (item.kind !== "text-delta" && item.kind !== "synchronized") {
          throw new Error("Unexpected thread update");
        }
      }
      return frame;
    }
    if (tag === "orchestration.subscribeShell" && packet._tag === "Chunk") {
      for (const [i, item] of packet.values.entries()) {
        if (item.idTable || item.compactShell) throw new Error("Unexpected compact shell");
        switch (item.kind) {
          case "snapshot":
            snapshot(item.snapshot);
            break;
          case "thread.updated":
          case "thread.removed":
          case "thread.patched":
            if ((item.kind === "thread.updated" ? item.thread.id : item.threadId) !== threadId) {
              packet.values[i] = { kind: "cursor", sequence: item.sequence };
            } else checkThread(item, threadId);
            break;
          case "project.updated": case "project.removed": case "cursor":
          case "snapshot-required": case "synchronized":
            break;
          default: throw new Error("Unknown shell update");
        }
      }
    } else if (tag && packet._tag === "Exit" && packet.exit._tag === "Success") {
      const value = packet.exit.value;
      if (pages.has(tag)) snapshot(value);
      else if (tag === "orchestration.getThreadProjection" || tag === "orchestration.getTurnItem") {
        if (tag === "orchestration.getThreadProjection" ? value.thread.id !== threadId :
            value.item !== null && value.item.threadId !== threadId) throw new Error("Unassigned thread data");
        checkThread(value, threadId);
        return frame;
      } else return frame;
    } else return frame;
    const json = JSON.stringify(packet);
    return typeof frame === "string" ? json : Buffer.from(json);
  }
  return { request, response };
}
