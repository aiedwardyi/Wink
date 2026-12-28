import { afterEach, expect, it, vi } from "vitest";

import { ringAsk } from "../shared/ring-ask.ts";
import { ringVoice } from "./ring-voice.ts";
import type { JsonValue } from "./schema.ts";

const line = ringAsk("Sign in on Home", "en");
afterEach(() => vi.unstubAllGlobals());

function recording() {
  const stop = new AbortController();
  const generated = vi.fn();
  const socket = { send: vi.fn(), close: vi.fn(), onopen: () => {}, onmessage: (_event: { data: string }) => {} };
  vi.stubGlobal("WebSocket", class { constructor() { return socket; } });
  const audio = ringVoice("test-only", line, stop.signal, generated);
  const event = (body: JsonValue) => socket.onmessage({ data: JSON.stringify(body) });
  socket.onopen();
  event({ type: "response.output_audio.delta", delta: Buffer.from([1, 2]).toString("base64") });
  return { stop, event, audio, socket, generated };
}

it.each([line, "Unexpected words", line + " Goodbye."])("checks the whole reading and closes the line for %s", async transcript => {
  const { audio, event, socket, generated } = recording();
  event({ type: "response.done", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_audio", transcript }] }] } });
  expect(await audio).toEqual(transcript === line ? Buffer.from([1, 2]) : undefined);
  expect(socket.send).toHaveBeenCalledOnce();
  expect(JSON.parse(socket.send.mock.calls[0]![0]).response.audio.output.voice).toBe("marin");
  expect(socket.close).toHaveBeenCalledOnce();
  expect(generated).toHaveBeenCalledWith(2 / 48_000);
});

it("closes without playing a partial response when the blocker clears", async () => {
  const { stop, socket, audio, generated } = recording();
  stop.abort();
  expect(await audio).toBeUndefined();
  expect(socket.close).toHaveBeenCalledOnce();
  expect(generated).toHaveBeenCalledWith(2 / 48_000);
});

it("keeps only names of known services and places, including in Korean", () => {
  const english = ringAsk("Sign in to GitHub on Work. Email abc@x.invalid, key 034335, config.json", "en");
  expect(english).toBe("Hey, can you come sign in to GitHub on Work real quick for me?");
  expect(ringAsk(english, "ko")).toBe("나 Work에서 GitHub 로그인 좀 해줄래?");
  expect(ringAsk("Codex is out of credit. Reload bot-8772", "en")).toBe("Hey, can you check Codex credits for me?");
});

it("names the place that needs sign-in even if another service handles the login", () => {
  expect(ringAsk("Sign in to Google with GitHub on Work", "en")).toContain("to Google on Work");
  expect(ringAsk("Sign in to GitHub with Google on Work", "en")).toContain("to GitHub on Work");
  expect(ringAsk("GitHub says sign in to Google on Work", "en")).toContain("to Google on Work");
});
