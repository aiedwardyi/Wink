import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Style = { data: number[][][]; dims: number[] };
type TensorLike = { readonly data: unknown };
type SessionLike = { run(feeds: Record<string, TensorLike>): Promise<Record<string, TensorLike>> };
type SessionOptions = {
  executionProviders: string[];
  graphOptimizationLevel: "all";
  intraOpNumThreads?: number;
  interOpNumThreads?: number;
};
type OrtRuntime = {
  InferenceSession: { create(source: string | Uint8Array, options: SessionOptions): Promise<SessionLike> };
  Tensor: new (type: "float32" | "int64", data: Float32Array | BigInt64Array | number[], dims: number[]) => TensorLike;
};
type WasmOrtRuntime = OrtRuntime & {
  env: { wasm: { numThreads?: number; wasmPaths?: unknown } };
};
type RuntimeLoaders = {
  native?: () => Promise<OrtRuntime>;
  wasm?: () => Promise<WasmOrtRuntime>;
};

async function importNative(): Promise<OrtRuntime> {
  const mod = await import("onnxruntime-node");
  return mod.InferenceSession ? mod : mod.default;
}

async function importWasm(): Promise<WasmOrtRuntime> {
  return import("onnxruntime-web");
}

export function modelText(text: string, lang: "en" | "ko", index: number[]) {
  const phrase = text.normalize("NFKD").replaceAll("@"," at ").replace(/[_#<>[\]|/\\]/g," ")
    .replace(/./gu, c => index[c.codePointAt(0)!] >= 0 ? c : " ")
    .replace(/\s+/g," ").replace(/ +([.,!?;:])/g,"$1").replace(/(["'])\1+/g,"$1").trim();
  return `<${lang}>${phrase}</${lang}>`;
}

export async function loadVoice(root: string, threads: number, loaders?: RuntimeLoaders) {
  const count = Math.max(1, Math.min(4, threads));
  const json = async (name: string) => JSON.parse((await readFile(join(root, name))).toString("utf8"));
  const metaPromise = Promise.all([
    json("onnx/unicode_indexer.json"), json("voice_styles/F1.json"), json("onnx/tts.json"),
  ]);

  let backend: "native" | "wasm" = "native";
  let Tensor: OrtRuntime["Tensor"];
  let predict: SessionLike;
  let createModel: (name: string) => Promise<SessionLike>;
  let loadVocoder: () => () => Promise<SessionLike>;

  try {
    const ort = await (loaders?.native ?? importNative)();
    const options: SessionOptions = {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: count,
      interOpNumThreads: 1,
    };
    Tensor = ort.Tensor;
    createModel = (name: string) => ort.InferenceSession.create(join(root, name), options);
    predict = await createModel("onnx/duration_predictor.onnx");
    loadVocoder = () => {
      let decode: Promise<SessionLike> | undefined;
      return () => (decode ??= createModel("onnx/vocoder.onnx"));
    };
  } catch {
    // Missing native binary or unsupported CPU/OS: fall back once to WASM with no retry loop.
    backend = "wasm";
    const { env, InferenceSession, Tensor: WasmTensor } = await (loaders?.wasm ?? importWasm)();
    env.wasm.numThreads = count;
    if (!loaders?.wasm && import.meta.url.endsWith(".js")) {
      const assets = join(import.meta.dirname, "../../../ui/assets");
      const file = (await readdir(assets)).find(n => /^ort-wasm-simd-threaded-.*\.wasm$/.test(n));
      if (!file) throw Error("Missing speech runtime");
      env.wasm.wasmPaths = { wasm: pathToFileURL(join(assets, file)).href };
    }
    const options: SessionOptions = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
    Tensor = WasmTensor;
    createModel = async (name: string) => InferenceSession.create(await readFile(join(root, name)), options);
    predict = await createModel("onnx/duration_predictor.onnx");
    loadVocoder = () => {
      const vocoderBytes = readFile(join(root, "onnx/vocoder.onnx"));
      vocoderBytes.catch(() => {});
      let decode: Promise<SessionLike> | undefined;
      return () => (decode ??= vocoderBytes.then(bytes => InferenceSession.create(bytes, options)));
    };
  }

  const [index, preset, config] = await metaPromise;
  const steps = 8;
  const speed = 1.05;
  function style({ data, dims }: Style) {
    return new Tensor("float32", Float32Array.from(data.flat(2)), dims);
  }
  function mask(length: number) {
    return new Tensor("float32", new Float32Array(length).fill(1), [1, 1, length]);
  }
  // Load heavier models sequentially after planning starts to lower peak memory,
  // and defer vocoder creation until vector estimation finishes on the first phrase.
  const synthesis = (async () => {
    const encode = await createModel("onnx/text_encoder.onnx");
    const estimate = await createModel("onnx/vector_estimator.onnx");
    return { encode, estimate, decode: loadVocoder() };
  })();
  synthesis.catch(() => {});
  const style_ttl = style(preset.style_ttl);
  const style_dp = style(preset.style_dp);
  const stride = config.ae.base_chunk_size * config.ttl.chunk_compress_factor;
  const channels = config.ttl.latent_dim * config.ttl.chunk_compress_factor;
  const total_step = new Tensor("float32", [steps], [1]);
  const plan = async (text: string, lang: "en" | "ko") => {
    const ids = Array.from(modelText(text, lang, index), c => BigInt(index[c.codePointAt(0)!]));
    if (ids.some(id => id < 0n)) throw Error("Unsupported reading character");
    const text_ids = new Tensor("int64", BigInt64Array.from(ids), [1, ids.length]);
    const text_mask = mask(ids.length);
    const { duration } = await predict.run({ text_ids, text_mask, style_dp });
    const data = duration.data;
    const raw = data instanceof Float32Array ? data[0] : Number(Array.isArray(data) ? data[0] : 0);
    const samples = Math.floor(raw * config.ae.sample_rate / speed);
    if (!(samples > 0 && samples <= 44100 * 30)) throw new Error("Invalid reading length");
    return { samples, text_ids, text_mask };
  };
  const prepare = async () => { await synthesis; };
  async function render({ text_ids, text_mask, samples }: Awaited<ReturnType<typeof plan>>) {
    const { encode, estimate, decode } = await synthesis;
    const { text_emb } = await encode.run({ text_ids, text_mask, style_ttl });
    const frames = Math.ceil(samples / stride);
    const latent_mask = mask(frames);
    const noise = Float32Array.from({ length: channels * frames }, () =>
      Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
    let latent: TensorLike = new Tensor("float32", noise, [1, channels, frames]);
    for (let step = 0; step < steps; step++) {
      const current_step = new Tensor("float32", [step], [1]);
      const result = await estimate.run({
        noisy_latent: latent, text_emb, style_ttl, text_mask, latent_mask, current_step, total_step,
      });
      latent = result.denoised_latent;
    }
    const { wav_tts } = await (await decode()).run({ latent });
    const pcm = wav_tts.data;
    if (!(pcm instanceof Float32Array) || pcm.length < samples) throw new Error("Invalid waveform");
    return pcm.subarray(0, samples);
  }
  return { backend, plan, prepare, render };
}
