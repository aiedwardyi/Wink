// Gemini Live over a WebSocket opened with the PC's 1-use token; the setup is locked in the token.
import { liveGeneration } from "../../../shared/live-call";
import type { LiveEngine, LiveEvents, LiveSession } from "./engine";

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function fromBase64(data: string): Int16Array {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length & ~1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

type ServerMessage = {
  setupComplete?: object;
  serverContent?: {
    modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
    inputTranscription?: { text?: string; finished?: boolean };
    outputTranscription?: { text?: string };
    generationComplete?: boolean;
    turnComplete?: boolean;
    interrupted?: boolean;
  };
  toolCall?: { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> };
  toolCallCancellation?: { ids?: string[] };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
  goAway?: object;
  usageMetadata?: { totalTokenCount?: number };
};

/** Routes one server frame to the call; exported for tests. */
export function route(msg: ServerMessage, events: LiveEvents, turn: { answering: boolean; generated?: boolean }) {
  if (msg.setupComplete) events.ready();
  const content = msg.serverContent;
  if (content) {
    const input = content.inputTranscription;
    if (input?.text) events.heard(input.text);
    if (input?.finished !== undefined) events.transcription?.(input.finished);
    const parts = content.modelTurn?.parts ?? [];
    if (!turn.answering && (parts.length || content.outputTranscription?.text || content.generationComplete)) {
      turn.answering = true;
      turn.generated = false;
      events.answering();
    }
    // Words checked before the audio they came with, so a wrong-language turn never starts playing.
    if (content.outputTranscription?.text) events.said(content.outputTranscription.text);
    for (const part of parts) if (part.inlineData?.data) events.audio(fromBase64(part.inlineData.data));
    if (content.interrupted) {
      turn.answering = false;
      turn.generated = false;
      events.interrupted();
    }
    if (content.generationComplete && events.generationDone) {
      turn.answering = false;
      turn.generated = events.generationDone();
    }
    if (content.turnComplete) {
      turn.answering = false;
      if (!turn.generated) events.turnDone();
      turn.generated = false;
    }
  }
  const calls = msg.toolCall?.functionCalls;
  if (calls?.length) events.toolCall(calls.map((call) => ({ id: call.id ?? "", name: call.name ?? "", args: call.args ?? {} })));
  if (msg.toolCallCancellation?.ids?.length) events.toolCancel(msg.toolCallCancellation.ids);
  if (msg.sessionResumptionUpdate?.newHandle && msg.sessionResumptionUpdate.resumable !== false) events.resumable(msg.sessionResumptionUpdate.newHandle);
  if (msg.goAway) events.goAway();
  if (msg.usageMetadata?.totalTokenCount) events.usage(msg.usageMetadata.totalTokenCount);
}

export class GeminiLive implements LiveEngine {
  private ws: WebSocket | null = null;
  private context: string[] = [];

  connect(session: LiveSession, events: LiveEvents) {
    const ws = new WebSocket(`${session.url}?access_token=${encodeURIComponent(session.token)}`);
    const turn = { answering: false };
    this.ws = ws;
    // The token lock alone let turns open in a default voice, so every setup names it too.
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: `models/${session.model}`, generationConfig: liveGeneration(session.voice), ...(session.handle ? { sessionResumption: { handle: session.handle } } : {}) } }));
    ws.onmessage = async (event) => {
      const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text();
      if (this.ws !== ws) return;
      try {
        route(JSON.parse(text) as ServerMessage, events, turn);
      } catch {
        // a frame we cannot read is dropped, not fatal
      }
    };
    ws.onclose = (event) => {
      if (this.ws === ws) this.ws = null;
      events.closed(event.code, event.reason);
    };
  }

  private send(frame: object) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  sendAudio(pcm: ArrayBuffer) {
    this.send({ realtimeInput: { audio: { data: toBase64(new Uint8Array(pcm)), mimeType: "audio/pcm;rate=16000" } } });
  }

  audioPaused() {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  sendText(text: string) {
    return this.send({ realtimeInput: { text: [...this.context.splice(0), text].join("\n\n") } });
  }

  // A lone clientContent mid-call leaves the turn open and the voice stops answering speech, so context rides the next text or tool result.
  sendContext(text: string) {
    this.context.push(text);
  }

  // All ids in one frame: each frame makes the model speak again. Waiting context rides the first result.
  sendToolResult(ids: string[], name: string, result: unknown) {
    const context = this.context.splice(0).join("\n\n");
    this.send({ toolResponse: { functionResponses: ids.map((id, index) => ({ id, name, response: { result, ...(context && !index ? { context } : {}) } })) } });
  }

  close() {
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
  }
}
