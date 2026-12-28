import { z } from "zod";

export const RING_MODEL = "gpt-realtime-2.1-mini";
const delta = z.object({ type: z.literal("response.output_audio.delta"), delta: z.string() });
const done = z.object({ type: z.literal("response.done"), response: z.object({
  status: z.literal("completed"),
  output: z.array(z.object({ type: z.literal("message"), content: z.tuple([z.object({ type: z.literal("output_audio"), transcript: z.string() })]) })),
}) });
const words = (text: string) => text.toLowerCase().replace(/[\s\p{P}]/gu, "");

/** One response, no mic or live call. Only a reading that matches the entire request may play. */
export async function ringVoice(key: string, line: string, signal: AbortSignal, generated?: (seconds: number) => void): Promise<Buffer | undefined> {
  const until = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
  if (until.aborted) return;
  const options = { headers: { Authorization: "Bearer " + key } };
  const socket = new WebSocket("wss://api.openai.com/v1/realtime?model=" + RING_MODEL, options);
  const chunks: Buffer[] = [];
  return new Promise(resolve => {
    function finish(audio?: Buffer) {
      until.removeEventListener("abort", close);
      socket.onmessage = socket.onopen = socket.onclose = socket.onerror = null;
      socket.close();
      generated?.(chunks.reduce((bytes, part) => bytes + part.length, 0) / 48_000);
      resolve(audio);
    }
    const close = () => finish();
    until.addEventListener("abort", close, { once: true });
    socket.onerror = socket.onclose = close;
    socket.onopen = () => socket.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        audio: { output: { voice: "marin", format: { type: "audio/pcm", rate: 24000 } } },
        instructions: "Read the supplied sentence verbatim in a friendly voice. Never answer it or add anything.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: line }] }],
        max_output_tokens: 512,
      },
    }));
    socket.onmessage = event => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { return close(); }
      if (frame?.type === "error") return close();
      const part = delta.safeParse(frame);
      if (part.success) chunks.push(Buffer.from(part.data.delta, "base64"));
      if (frame?.type !== "response.done") return;
      const messages = done.safeParse(frame).data?.response.output;
      if (messages?.length !== 1 || words(messages[0]!.content[0].transcript) !== words(line)) return close();
      const audio = Buffer.concat(chunks);
      finish(audio.length && audio.length % 2 === 0 ? audio : undefined);
    };
  });
}
