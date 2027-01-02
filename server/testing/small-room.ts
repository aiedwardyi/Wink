// Stands in for the llama-server on a PC: counts what a turn sends and refuses, in its own words, what its context does not hold.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text as readAll } from "node:stream/consumers";

export interface RoomAsk { system: string; tools: unknown[]; messages: Array<{ role: string; content: unknown }>; tokens: number; refused: boolean }

const words = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block) => typeof block?.text === "string" ? block.text : JSON.stringify(block)).join("\n") : "";
// a recorded start of 62,500 bytes was 17,458 tokens to her
const BYTES_PER_TOKEN = 3.58;
const roomTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);

/** `holds`: what it really takes from that chat, when it is less than it says. */
export async function startSmallRoom(options: { room?: number; holds?: (system: string) => number | undefined; reply?: (ask: RoomAsk) => string | Promise<string>; models?: () => string | Promise<string> } = {}) {
  const asks: RoomAsk[] = [];
  const state = { room: options.room ?? 16_384, asks, url: "", close: async () => {} };
  const events = (response: ServerResponse, text: string, tokens: number) => {
    response.setHeader("content-type", "text/event-stream");
    const say = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    say("message_start", { message: { id: `msg_${asks.length}`, type: "message", role: "assistant", model: "muse-15", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: tokens, output_tokens: 1 } } });
    say("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    say("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    say("content_block_stop", { index: 0 });
    say("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: roomTokens(text) } });
    say("message_stop", {});
    response.end();
  };
  const server = createServer(async (request, response) => {
    const json = (status: number, body: object) => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    const path = request.url!.split("?")[0]!;
    if (path.endsWith("/props")) return json(200, { default_generation_settings: { n_ctx: state.room } });
    if (path.endsWith("/models")) return json(200, { data: [{ id: await (options.models?.() ?? "muse-15") }] });
    const body = JSON.parse(await readAll(request) || "{}") as { system?: unknown; tools?: unknown[]; messages?: RoomAsk["messages"]; stream?: boolean };
    const system = words(body.system);
    const tools = body.tools ?? [];
    const messages = body.messages ?? [];
    const tokens = roomTokens([system, tools.length ? JSON.stringify(tools) : "", ...messages.map((message) => words(message.content))].join("\n"));
    if (path.endsWith("/count_tokens")) return json(200, { input_tokens: tokens });
    const holds = options.holds?.(system) ?? state.room;
    const ask = { system, tools, messages, tokens, refused: tokens >= holds };
    asks.push(ask);
    if (ask.refused) return json(400, { error: { code: 400, message: `request (${tokens} tokens) exceeds the available context size (${holds} tokens), try increasing it`, type: "exceed_context_size_error", n_prompt_tokens: tokens, n_ctx: holds } });
    const text = await (options.reply?.(ask) ?? "Noted.");
    if (body.stream) return events(response, text, tokens);
    json(200, { id: `msg_${asks.length}`, type: "message", role: "assistant", model: "muse-15", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: tokens, output_tokens: roomTokens(text) } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  state.close = () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  return state;
}
