import { afterAll, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempDirs } from "../../testing/cleanup.ts";
import { loadVoice } from "./engine.ts";
import { voiceFolder } from "./files.ts";

const dirs = createTempDirs();
afterAll(dirs.remove);

function makeVoiceFixture() {
  const root = dirs.make(join(tmpdir(), "voice-engine-"));
  mkdirSync(join(root, "onnx"), { recursive: true });
  mkdirSync(join(root, "voice_styles"), { recursive: true });
  const index = Array(128).fill(1);
  writeFileSync(join(root, "onnx", "unicode_indexer.json"), JSON.stringify(index));
  writeFileSync(join(root, "voice_styles", "F1.json"), JSON.stringify({
    style_ttl: { data: [[[0.1]]], dims: [1, 1, 1] },
    style_dp: { data: [[[0.1]]], dims: [1, 1, 1] },
  }));
  writeFileSync(join(root, "onnx", "tts.json"), JSON.stringify({
    ae: { sample_rate: 44100, base_chunk_size: 512 },
    ttl: { chunk_compress_factor: 6, latent_dim: 24 },
  }));
  for (const name of ["duration_predictor.onnx", "text_encoder.onnx", "vector_estimator.onnx", "vocoder.onnx"]) {
    writeFileSync(join(root, "onnx", name), Buffer.from(name));
  }
  return root;
}

class FakeTensor {
  type: string;
  data: Float32Array | BigInt64Array;
  dims: number[];
  constructor(type: string, data: Float32Array | BigInt64Array | number[], dims: number[]) {
    this.type = type;
    this.data = Array.isArray(data) ? Float32Array.from(data) : data;
    this.dims = dims;
  }
}

type FakeSessionOptions = {
  executionProviders: string[];
  graphOptimizationLevel: "all";
  intraOpNumThreads?: number;
  interOpNumThreads?: number;
};

function makeFakeOrt() {
  const created: { source: string | Uint8Array; options: FakeSessionOptions }[] = [];
  const stepCalls: number[] = [];
  const create = vi.fn(async (source: string | Uint8Array, options: FakeSessionOptions) => {
    created.push({ source, options });
    const label = source instanceof Uint8Array ? Buffer.from(source).toString("utf8") : source;
    return {
      run: vi.fn(async (feeds: Record<string, FakeTensor>): Promise<Record<string, FakeTensor>> => {
        if (label.includes("duration_predictor")) return { duration: new FakeTensor("float32", [1.05], [1]) };
        if (label.includes("text_encoder")) return { text_emb: new FakeTensor("float32", [0], [1, 1, 1]) };
        if (label.includes("vector_estimator")) {
          stepCalls.push(Number(feeds.current_step.data[0]));
          return { denoised_latent: feeds.noisy_latent };
        }
        return { wav_tts: new FakeTensor("float32", new Float32Array(44100).fill(0.05), [1, 44100]) };
      }),
    };
  });
  return {
    created,
    stepCalls,
    env: { wasm: { numThreads: 1 } },
    InferenceSession: { create },
    Tensor: FakeTensor,
  };
}

it("uses native onnxruntime-node by default with 8 steps and never loads WASM", async () => {
  const root = makeVoiceFixture();
  const nativeOrt = makeFakeOrt();
  const wasmOrt = makeFakeOrt();
  const loadNative = vi.fn(async () => nativeOrt);
  const loadWasm = vi.fn(async () => wasmOrt);

  const voice = await loadVoice(root, 4, { native: loadNative, wasm: loadWasm });
  const planned = await voice.plan("Hello.", "en");
  await voice.prepare();
  const pcm = await voice.render(planned);

  expect(loadNative).toHaveBeenCalledTimes(1);
  expect(loadWasm).not.toHaveBeenCalled();
  expect(pcm.length).toBe(planned.samples);
  expect(nativeOrt.stepCalls).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(nativeOrt.created).toHaveLength(4);
  for (const call of nativeOrt.created) {
    expect(call.source).toEqual(expect.any(String));
    expect(call.options).toMatchObject({ executionProviders: ["cpu"], graphOptimizationLevel: "all", intraOpNumThreads: 4 });
  }
});

it("falls back silently to WASM when the native module cannot load, with no error and no retry loop", async () => {
  const root = makeVoiceFixture();
  const wasmOrt = makeFakeOrt();
  const loadNative = vi.fn(async () => { throw Error("ERR_DLOPEN_FAILED: missing binary"); });
  const loadWasm = vi.fn(async () => wasmOrt);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    const voice = await loadVoice(root, 3, { native: loadNative, wasm: loadWasm });
    const p1 = await voice.plan("First.", "en");
    const p2 = await voice.plan("Second.", "en");
    await voice.prepare();
    const w1 = await voice.render(p1);
    const w2 = await voice.render(p2);

    expect(loadNative).toHaveBeenCalledTimes(1);
    expect(loadWasm).toHaveBeenCalledTimes(1);
    expect(wasmOrt.env.wasm.numThreads).toBe(3);
    expect(w1.length).toBe(p1.samples);
    expect(w2.length).toBe(p2.samples);
    expect(wasmOrt.stepCalls).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7]);
    expect(wasmOrt.created.every(c => c.source instanceof Uint8Array)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    err.mockRestore();
  }
});

it("falls back silently to WASM when creating the first native session fails on an unsupported CPU", async () => {
  const root = makeVoiceFixture();
  const brokenNative = makeFakeOrt();
  brokenNative.InferenceSession.create.mockRejectedValueOnce(Error("Unsupported CPU instruction set"));
  const wasmOrt = makeFakeOrt();
  const loadNative = vi.fn(async () => brokenNative);
  const loadWasm = vi.fn(async () => wasmOrt);

  const voice = await loadVoice(root, 4, { native: loadNative, wasm: loadWasm });
  const planned = await voice.plan("Fallback.", "en");
  await voice.prepare();
  const pcm = await voice.render(planned);

  expect(loadNative).toHaveBeenCalledTimes(1);
  expect(loadWasm).toHaveBeenCalledTimes(1);
  expect(pcm.length).toBe(planned.samples);
  expect(wasmOrt.created).toHaveLength(4);
});

it("ships native onnxruntime-node binaries unpacked for Windows x64 and both Mac architectures", () => {
  const repo = join(import.meta.dirname, "../../..");
  const builder = readFileSync(join(repo, "electron-builder.yml"), "utf8");
  expect(builder).toContain("node_modules/onnxruntime-node/bin/napi-v6/win32/${arch}");
  expect(builder).toContain("node_modules/onnxruntime-node/bin/napi-v6/darwin/${arch}");
  expect(builder).toContain("server/tts/local/ort-native/bin/napi-v6/win32/${arch}");
  expect(builder).toContain("server/tts/local/ort-native/bin/napi-v6/darwin/${arch}");
  // Windows ships CPU-only DLLs (no DirectML/dxcompiler GPU bloat).
  expect(builder).not.toContain("DirectML.dll");
  for (const runtime of ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
    expect(builder).toContain(`- ${runtime}`);
    expect(existsSync(join(repo, "build/vc-runtime/x64", runtime)), runtime).toBe(true);
  }
  const bin = join(repo, "node_modules/onnxruntime-node/bin/napi-v6");
  for (const rel of [
    "win32/x64/onnxruntime.dll",
    "win32/x64/onnxruntime_binding.node",
    "darwin/arm64/libonnxruntime.1.23.2.dylib",
    "darwin/arm64/onnxruntime_binding.node",
    "darwin/x64/libonnxruntime.1.23.2.dylib",
    "darwin/x64/onnxruntime_binding.node",
  ]) {
    expect(existsSync(join(bin, rel)), rel).toBe(true);
  }
});

const realDir = process.env.READING_TEST_DIR;
it.skipIf(!realDir)("loads the real voice on native onnxruntime-node", async () => {
  const voice = await loadVoice(voiceFolder(realDir!), 4);
  expect(voice.backend).toBe("native");
  const planned = await voice.plan("Hello.", "en");
  await voice.prepare();
  const pcm = await voice.render(planned);
  expect(pcm.length).toBe(planned.samples);
});
