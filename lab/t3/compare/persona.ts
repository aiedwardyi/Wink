import { isDeepStrictEqual } from "node:util";
import { contextMessage } from "../live/context.mjs";
import { permits } from "./native-commands.ts";
import { checkThread } from "./native-history.ts";

const separator = contextMessage({ instructions: "", text: "" });
const limit = 120_000;
const valid = (value: unknown): value is string => typeof value === "string" && !!value.trim() &&
  !/[\0\ud800-\udfff]/u.test(value);

type Send = { original: Record<string, unknown>; prepared: Promise<string> };

// Keep one instance for the mounted thread across socket replacements and history reads.
export function createPersona(threadId: string, prepare: (text: string) => Promise<string>) {
  if (!valid(threadId)) throw new Error("Invalid persona thread");
  const commands = new Map<string, Send>();
  const messages = new Set<string>();
  const requests = new Map<string, Set<string>>();

  function hasContext(text: string) {
    const end = text.indexOf(separator);
    return end >= 0 && requests.has(text.slice(0, end + separator.length));
  }

  async function prepareBody(text: string) {
    const body = await prepare(text);
    if (!valid(body) || body.length > limit || !body.endsWith(separator + text)) throw new Error("Invalid context");
    const prefix = body.slice(0, -text.length);
    const instructions = prefix.slice(0, -separator.length);
    if (!instructions.trim() || instructions.includes(separator)) throw new Error("Invalid instructions");
    const originals = requests.get(prefix) ?? new Set<string>();
    originals.add(text);
    requests.set(prefix, originals);
    return body;
  }

  async function request(packet: any) {
    if (packet._tag !== "Request" || packet.tag !== "orchestration.dispatchCommand") return;
    const payload = packet.payload;
    const dispatch = payload.type === "message.dispatch";
    if (!dispatch && payload.type !== "queued-run.edit") return;
    const { text, commandId, messageId } = payload;
    checkThread(payload, threadId);
    // The parent already checked the selection against its live catalog. Reuse the native command shape.
    const shape = { ...payload, modelSelection: undefined };
    if (!permits(JSON.stringify({ ...packet, payload: shape }), threadId, () => {})) {
      throw new Error("Invalid persona command");
    }
    // T3 discards continuation text and interprets slash commands before delivery.
    if (payload.manualContinuationOfRunId !== undefined) return;
    if (!valid(text) || text.length > limit) throw new Error("Invalid message text");
    if (/^\/[\w:-]+(?:\s|$)/u.test(text.trim())) return;

    let send = commands.get(commandId);
    if (!send) {
      if ((dispatch && messages.has(messageId)) || hasContext(text)) throw new Error("Conflicting message");
      send = { original: structuredClone(payload), prepared: prepareBody(text) };
      commands.set(commandId, send);
      if (dispatch) messages.add(messageId);
    }
    let prepared: string;
    try {
      prepared = await send.prepared;
    } catch {
      if (commands.get(commandId) === send) {
        commands.delete(commandId);
        if (send.original.type === "message.dispatch") messages.delete(send.original.messageId as string);
      }
      throw new Error("Could not prepare message");
    }
    if (packet.payload !== payload || !isDeepStrictEqual({ ...payload, text: send.original.text }, send.original) ||
        (payload.text !== send.original.text && payload.text !== prepared)) throw new Error("Conflicting command");
    payload.text = prepared;
  }

  function display(value: string) {
    if (!value.includes(separator)) return value;
    // Stop can quote a steer inside a notice. Skip over each restored request, including any examples in it.
    let result = "";
    let start = 0;
    while (value.includes(separator, start)) {
      let offset = value.length;
      let prefix = "";
      for (const key of requests.keys()) {
        const index = value.indexOf(key, start);
        if (index !== -1 && index < offset) {
          offset = index;
          prefix = key;
        }
      }
      if (!prefix) break;
      const originals = requests.get(prefix)!;
      const body = offset + prefix.length;
      const rest = value.slice(body);
      if (originals.has(rest)) return result + value.slice(start, offset) + rest;
      let match = "";
      for (const text of originals) {
        if (text.length > match.length && rest.startsWith(text)) match = text;
      }
      if (!match) throw new Error("Unrecognized context");
      result += value.slice(start, offset) + match;
      start = body + match.length;
    }
    return result + value.slice(start);
  }

  function clean(row: any): boolean {
    let changed = false;
    for (const [key, field] of Object.entries(row)) {
      if (typeof field === "string") {
        const text = display(field);
        if (text !== field) {
          row[key] = text;
          changed = true;
        }
      } else if (field && typeof field === "object" && clean(field)) changed = true;
    }
    return changed;
  }

  function response(frame: string | Buffer) {
    const packet = JSON.parse(frame.toString());
    checkThread(packet, threadId);
    if (!clean(packet)) return frame;
    const json = JSON.stringify(packet);
    return typeof frame === "string" ? json : Buffer.from(json);
  }

  function history(page: any) {
    checkThread(page, threadId);
    clean(page);
    return page;
  }

  return { request, response, history };
}
