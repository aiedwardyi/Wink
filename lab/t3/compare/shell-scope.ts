type Packet = { _tag: string; id?: string | number; tag?: string; payload?: Record<string, unknown> };
export function shellScope(threadId: string) {
  const pending = new Map<string, string>();
  function request(packet: Packet) {
    if (packet._tag !== "Request") return;
    const id = String(packet.id);
    if (pending.has(id)) throw new Error("Duplicate request");
    const tag = packet.tag!;
    pending.set(id, tag);
    if (tag === "orchestration.subscribeShell" || tag === "orchestration.getOlderSettledThreads" ||
        tag === "orchestration.getArchivedShellSnapshot") {
      // Filter explicit thread rows before any shell data enters the browser.
      packet.payload = { ...packet.payload, compactIds: false, compactShell: false };
      if (tag === "orchestration.subscribeShell") packet.payload.acceptShellDeltas = true;
    }
  }

  function snapshot(data: { threads: { id: string }[]; archivedThreads?: { id: string }[];
    counts?: unknown[]; olderSettled?: { counts: unknown[] }; idTable?: unknown; compactShell?: unknown }) {
    if (data.idTable || data.compactShell) throw new Error("Unexpected compact snapshot");
    data.threads = data.threads.filter(row => row.id === threadId);
    if (data.archivedThreads) data.archivedThreads = data.archivedThreads.filter(row => row.id === threadId);
    if (data.counts) data.counts = [];
    if (data.olderSettled) data.olderSettled.counts = [];
  }

  function response(frame: string | Buffer) {
    const packet = JSON.parse(frame.toString());
    const id = String(packet.requestId);
    const tag = pending.get(id);
    if (packet._tag === "Exit") pending.delete(id);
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
            }
            break;
          case "project.updated": case "project.removed": case "cursor":
          case "snapshot-required": case "synchronized":
            break;
          default: throw new Error("Unknown shell update");
        }
      }
    } else if ((tag === "orchestration.getOlderSettledThreads" || tag === "orchestration.getArchivedShellSnapshot") &&
        packet._tag === "Exit" && packet.exit._tag === "Success") {
      snapshot(packet.exit.value);
    } else return frame;
    const json = JSON.stringify(packet);
    return typeof frame === "string" ? json : Buffer.from(json);
  }
  return { request, response };
}
