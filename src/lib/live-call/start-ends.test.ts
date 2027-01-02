import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failedText } from "@/components/LiveCallBar";
import { CallAudio } from "./audio";
import { LiveCall, MIC_STUCK, type Posted } from "./controller";
import { OpenAICall } from "./openai";
import { SameBotCall } from "./same-bot";

const never = <T>() => new Promise<T>(() => {});
const granted: Posted = { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } };

function page(access: PermissionState = "granted") {
  const permission = { state: access, onchange: null as (() => void) | null };
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(() => never<typeof stream>());
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia }, permissions: { query: async () => permission } });
  const node = () => ({ connect: vi.fn(), gain: { value: 1 }, fftSize: 16, disconnect: vi.fn() });
  const addModule = vi.fn(() => never<void>());
  const ctx = { createAnalyser: node, createGain: node, createMediaStreamDestination: () => ({ stream: { getTracks: () => [] } }), createMediaStreamSource: node, close: async () => {}, resume: async () => {}, state: "running", audioWorklet: { addModule } };
  const voice = Object.assign(new EventTarget(), { pause: vi.fn(), play: async () => {}, muted: false, srcObject: null });
  // SAFETY: the start touches only the members above.
  return { permission, track, stream, getUserMedia, addModule, sound: { ctx, voice } as unknown as ConstructorParameters<typeof CallAudio>[0] };
}

const engine = () => { throw new Error("no voice may connect"); };
const calls = {
  openai: (p: ReturnType<typeof page>, post: () => Promise<Posted>, fallBack = vi.fn(() => true)) =>
    new OpenAICall({ botId: "b1", threadId: "t1", sound: p.sound, post, fallBack, rows: async () => undefined }),
  gemini: (p: ReturnType<typeof page>, post: () => Promise<Posted>) =>
    new LiveCall({ botId: "b1", botName: "Nova", device: "phone", engine, audio: new CallAudio(p.sound), post }),
  bot: (p: ReturnType<typeof page>, post: () => Promise<Posted>) =>
    new SameBotCall({ botId: "b1", engine, audio: new CallAudio(p.sound), post, send: vi.fn() }),
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a start whose step never answers", () => {
  it.each(["openai", "gemini", "bot"] as const)("ends with one line when the microphone never opens (%s)", async (voice) => {
    const p = page();
    const call = calls[voice](p, async () => granted);
    void call.start();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(call.state().status).toBe("starting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.state()).toMatchObject({ status: "failed", error: MIC_STUCK });
    expect(failedText(call.state(), "en")).toBe("Your microphone didn't start. Close Wink and open it again.");
    expect(failedText(call.state(), "ko")).toBe("마이크가 켜지지 않았습니다. Wink를 닫았다가 다시 여세요.");
  });

  it("keeps OpenAI's stuck microphone from ringing Gemini, which needs the same one", async () => {
    const fallBack = vi.fn(() => true);
    void calls.openai(page(), async () => granted, fallBack).start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fallBack).not.toHaveBeenCalled();
  });

  it.each(["gemini", "bot"] as const)("ends when the sound code never loads (%s)", async (voice) => {
    const p = page();
    p.getUserMedia.mockResolvedValue(p.stream);
    const call = calls[voice](p, async () => granted);
    void call.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(p.addModule).toHaveBeenCalledOnce();
    expect(call.state()).toMatchObject({ status: "failed", error: MIC_STUCK });
  });

  it.each(["gemini", "bot"] as const)("ends when the voice's pass never comes (%s)", async (voice) => {
    const p = page("prompt");
    const call = calls[voice](p, () => never<Posted>());
    void call.start();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(call.state().status).toBe("starting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.state()).toMatchObject({ status: "failed", error: "Can't reach Wink. Check your connection." });
  });

  it("waits as long as the person needs for the browser's question, then counts", async () => {
    const p = page("prompt");
    const call = calls.openai(p, async () => granted);
    void call.start();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(call.state().status).toBe("starting");
    p.permission.state = "granted";
    p.permission.onchange?.();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(call.state().status).toBe("starting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.state().error).toBe(MIC_STUCK);
  });

  it("lets go of a microphone that opens after the call gave up", async () => {
    const p = page();
    let open = (_: typeof p.stream) => {};
    p.getUserMedia.mockReturnValue(new Promise((resolve) => { open = resolve; }));
    void calls.openai(p, async () => granted).start();
    await vi.advanceTimersByTimeAsync(15_000);
    open(p.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.track.stop).toHaveBeenCalled();
  });
});
