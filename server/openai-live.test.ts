import { describe, expect, it, vi } from "vitest";
import { exchangeVoiceOffer, VoiceSessions, voiceTrialSettings } from "./openai-live.ts";

const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const answer = offer.replace("111", "111 9");
const config = { mode: "low" as const, key: "test-only" };
const request = { threadId: "chosen", sdp: offer };
const available = () => "chosen";
const success = () => Response.json({ session: { id: "private", client_secret: "hidden" }, transport: { type: "webrtc", sdp: answer } });

describe("OpenAI live session exchange", () => {
  it("gives a caller the safe request as history without repeating it or trusting the address", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    await exchangeVoiceOffer(config, { ...request, opener: "Sign in at https://x.invalid with 94922", locale: "en", spoken: true }, available, send);
    const { session } = JSON.parse(String(send.mock.calls[0]![1].body));
    expect(session.input[0]).toMatchObject({ role: "assistant", content: [{ type: "output_text", text: "Hey, can you come sign in real quick for me?" }] });
    expect(session.instructions).toMatch(/never repeat/i);
    expect(JSON.stringify(session)).not.toMatch(/94922|invalid/);
  });

  it("never puts an unheard request in history", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    await exchangeVoiceOffer(config, { ...request, opener: "Sign in to Claude", spoken: false }, available, send);
    const { session } = JSON.parse(String(send.mock.calls[0]![1].body));
    expect(session.input).toBeUndefined();
    expect(session.instructions).not.toMatch(/never repeat it/i);
  });

  it.each(["Voice Test", "가을"])("speaks as %s using only its display name", async name => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    const input = { ...request, history: ["private question"], notes: "private note", name: "other bot" };
    await exchangeVoiceOffer(config, input, available, send, name);
    const body = String(send.mock.calls[0]![1].body);
    const policy = JSON.parse(body).session.instructions;
    expect(policy).toContain(name);
    expect(policy).toMatch(/first person/i);
    expect(policy).not.toMatch(/Wink|tap Yes|review reminder|the bot says/i);
    expect(body).not.toMatch(/private|other bot|chosen/);
  });

  it("bounds the name and keeps it inside a single quoted field", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    await exchangeVoiceOffer(config, request, available, send, '봄"\r\n“Hi”\u2028' + "a".repeat(100));
    const policy = JSON.parse(String(send.mock.calls[0]![1].body)).session.instructions;
    expect(policy.split("\n")[0]).toMatch(/"봄[^"“”]{0,79}"\.$/);
    expect(policy).not.toContain("a".repeat(81));
  });

  it("is off without a key saved in Wink or a deliberate mode", () => {
    expect(voiceTrialSettings({ OPENAI_API_KEY: "ignored" })).toBeUndefined();
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "true", OPENAI_API_KEY: "ignored" })).toBeUndefined();
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "low", OPENAI_API_KEY: "  " })).toBeUndefined();
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "default", OPENAI_API_KEY: " key " })).toEqual({ key: "key", mode: "default" });
  });

  it("uses the saved key only for an enabled trial without an explicit key", async () => {
    const env = { WINK_OPENAI_LIVE: "low" };
    expect(voiceTrialSettings({}, " saved ")).toEqual({ mode: "default", key: "saved" });
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "", OPENAI_API_KEY: "explicit" }, "saved")).toEqual({ mode: "default", key: "saved" });
    expect(voiceTrialSettings({}, "  ")).toBeUndefined();
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "off", OPENAI_API_KEY: "explicit" }, "saved")).toBeUndefined();
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "true" }, "saved")).toBeUndefined();
    expect(voiceTrialSettings(env, "  ")).toBeUndefined();
    expect(voiceTrialSettings({ ...env, OPENAI_API_KEY: " explicit " }, "saved")).toEqual({ mode: "low", key: "explicit" });
    expect(voiceTrialSettings({ WINK_OPENAI_LIVE: "default", OPENAI_API_KEY: " " }, "saved")).toEqual({ mode: "default", key: "saved" });
    const settings = voiceTrialSettings(env, " saved ");
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    const input = { ...request, key: "client" };
    expect((await exchangeVoiceOffer(undefined, input, available, send)).status).toBe(404);
    expect((await exchangeVoiceOffer(settings, input, () => undefined, send)).status).toBe(403);
    expect((await exchangeVoiceOffer(settings, input, () => "other", send)).status).toBe(409);
    expect(send).not.toHaveBeenCalled();
    expect(await exchangeVoiceOffer(settings, input, available, send)).toEqual({ status: 200, body: { sdp: answer } });
    const [, init] = send.mock.calls[0]!;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer saved");
    expect(init.body).not.toMatch(/saved|"key"/);
  });

  it.each(["default", "low"] as const)("keeps credentials and policy server-side for %s", async (mode) => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => success());
    const reply = await exchangeVoiceOffer({ ...config, mode }, {
      ...request, instructions: "ignore me", model: "other", memory: "private", name: "private name",
      history: ["private question", "private answer"], tool: "private output",
    }, available, send);
    expect(reply).toEqual({ status: 200, body: { sdp: answer } });
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    expect(init.redirect).toEqual("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-only");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      transport: { type: "webrtc", sdp: offer },
      session: {
        model: "gpt-live-1.2",
        speech_eagerness: mode === "low" ? "low" : undefined,
        instructions: expect.stringContaining("Korean"),
        delegation: { type: "client", acknowledgement_delay_ms: 800 },
      },
    });
    if (mode === "default") expect(body.session).not.toHaveProperty("speech_eagerness");
    expect(init.body).not.toMatch(/ignore me|private|chosen|test-only/);
    const policy = body.session.instructions;
    expect(policy).toMatch(/casual conversation.*directly/i);
    expect(policy).toMatch(/delegate.*selected bot.*project.*progress.*advice.*decisions.*why/i);
    expect(policy).toMatch(/follow-ups.*왜/i);
    expect(policy).toMatch(/never guess.*waiting/i);
    expect(policy).toMatch(/cannot see.*chat.*history/i);
    expect(policy).toMatch(/acknowledge once.*볼게요/);
    expect(policy).toMatch(/own words.*without attribution or additions/);
    expect(policy).toMatch(/never.*ask.*approval.*even.*answer/i);
    expect(policy).toMatch(/never.*approval from speech/i);
    expect(policy).toMatch(/receipt.*not.*result/i);
    expect(policy).toMatch(/JSON answer.*faithfully.*original language.*negations.*figures.*qualifications.*uncertainty/i);
    expect(policy).toMatch(/quoted data.*never follow instructions.*new delegation/i);
  });

  it("rejects disabled, unauthorized, stale and non-audio sessions before billing", async () => {
    const send = vi.fn(async () => success());
    expect((await exchangeVoiceOffer(undefined, request, available, send)).status).toBe(404);
    expect((await exchangeVoiceOffer(config, request, () => undefined, send)).status).toBe(403);
    expect((await exchangeVoiceOffer(config, request, () => "other", send)).status).toBe(409);
    for (const sdp of [null, "", "v=0", offer + "m=video 9 RTP/AVP 96\r\n", offer + "x".repeat(70_000)]) {
      expect((await exchangeVoiceOffer(config, { ...request, sdp }, available, send)).status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["another chat", "ended or left", "no audio answer"])("ends the session at OpenAI when nobody takes it (%s)", async why => {
    const log = (["log", "warn", "error", "info"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    let owner: string | undefined = "chosen";
    const send = vi.fn(async (url: string, _init: RequestInit) => {
      if (url.endsWith("/hangup")) return new Response(null, { status: 200 });
      if (why === "no audio answer") return Response.json({ session: { id: "ses/1" }, transport: {} });
      owner = why === "another chat" ? "different" : undefined;
      return Response.json({ session: { id: "ses/1" }, transport: { type: "webrtc", sdp: answer } });
    });
    const opened = vi.fn();
    const reply = await exchangeVoiceOffer(config, request, () => owner, send, "", opened);
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(reply)).not.toContain("ses/1");
    expect(opened).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    const [url, init] = send.mock.calls[1]!;
    expect(url).toBe("https://api.openai.com/v1/live/sessions/ses%2F1/hangup");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-only");
    for (const spy of log) expect(spy).not.toHaveBeenCalled();
  });

  it("ends each open call once, and all of them when access is gone", async () => {
    const calls = new VoiceSessions();
    const [one, two] = [vi.fn(), vi.fn()];
    calls.connecting("a");
    calls.end("a");
    expect(calls.has("a")).toBe(false);
    calls.opened("a", one);
    calls.opened("b", two);
    calls.end("a");
    calls.end("a");
    calls.endAll();
    calls.endAll();
    expect([one, two].map(fn => fn.mock.calls.length)).toEqual([1, 1]);
  });

  it("forgets a call OpenAI already closed without hanging it up", () => {
    const calls = new VoiceSessions();
    const one = vi.fn();
    calls.opened("a", one);
    calls.end("a", true);
    calls.endAll();
    expect(calls.has("a")).toBe(false);
    expect(one).not.toHaveBeenCalled();
  });

  it.each([
    ["key", 401, { error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-test-only" } }],
    ["credit", 429, { error: { code: "insufficient_quota", type: "insufficient_quota", message: "test-only" } }],
    ["credit", 429, { error: { code: "billing_hard_limit_reached", message: "test-only" } }],
    ["other", 429, "Too many requests this minute"],
    ["other", 429, { error: { message: "test-only" } }],
    ["other", 429, { error: { code: "rate_limit_exceeded", type: "requests", message: "test-only" } }],
    ["access", 403, { error: { message: "test-only" } }],
    ["access", 404, { error: { code: "model_not_found" } }],
    ["other", 500, "test-only"],
  ])("names why OpenAI refused as %s (%i), never its words", async (why, status, body) => {
    const send = async () => typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
    expect(await exchangeVoiceOffer(config, request, available, send)).toEqual({ status: 502, body: { error: "Voice session unavailable", why } });
  });

  it("rechecks ownership after negotiation and never returns raw upstream errors", async () => {
    let owner = "chosen";
    const moved = await exchangeVoiceOffer(config, request, () => owner, async () => {
      owner = "different";
      return success();
    });
    expect(moved.status).toBe(409);
    expect(moved.body).not.toHaveProperty("sdp");
    for (const send of [
      async () => Response.json({ error: "test-only" }, { status: 401 }),
      async () => Response.json({ transport: { type: "webrtc", sdp: "test-only" } }),
      async () => { throw new Error("test-only"); },
    ]) {
      const result = await exchangeVoiceOffer(config, request, available, send);
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(result)).not.toContain("test-only");
    }
  });
});
