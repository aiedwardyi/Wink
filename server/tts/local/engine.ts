import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Style = { data: number[][][]; dims: number[] };

export function modelText(text: string, lang: "en" | "ko", index: number[]) {
  const phrase = text.normalize("NFKD").replaceAll("@"," at ").replace(/[_#<>[\]|/\\]/g," ")
    .replace(/./gu, c => index[c.codePointAt(0)!] >= 0 ? c : " ")
    .replace(/\s+/g," ").replace(/ +([.,!?;:])/g,"$1").replace(/(["'])\1+/g,"$1").trim();
  return `<${lang}>${phrase}</${lang}>`;
}

export async function loadVoice(root: string, threads: number) {
  const { env, InferenceSession, Tensor } = await import("onnxruntime-web");
  env.wasm.numThreads = Math.max(1, Math.min(4, threads));
  if (import.meta.url.endsWith(".js")) {
    const assets = join(import.meta.dirname, "../../../ui/assets");
    const file = (await readdir(assets)).find(n => /^ort-wasm-simd-threaded-.*\.wasm$/.test(n));
    if (!file) throw Error("Missing speech runtime");
    env.wasm.wasmPaths = { wasm: pathToFileURL(join(assets, file)).href };
  }
  const steps = 8;
  const speed = 1.05;
  function style({ data, dims }: Style) {
    return new Tensor("float32", Float32Array.from(data.flat(2)), dims);
  }
  function mask(length: number) {
    return new Tensor("float32", new Float32Array(length).fill(1), [1, 1, length]);
  }
  async function model(name: string) {
    const bytes = await readFile(join(root, name));
    return InferenceSession.create(bytes, {
      executionProviders: ["wasm"],
      // Skip graph rewrites for the low-latency trials to reduce initialization time.
      graphOptimizationLevel: "disabled",
    });
  }
  const json = async (name: string) => JSON.parse((await readFile(join(root, name))).toString("utf8"));
  const [predict, encode, estimate, decode, index, preset, config] = await Promise.all([
    model("onnx/duration_predictor.onnx"), model("onnx/text_encoder.onnx"),
    model("onnx/vector_estimator.onnx"), model("onnx/vocoder.onnx"),
    json("onnx/unicode_indexer.json"), json("voice_styles/F1.json"), json("onnx/tts.json"),
  ]);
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
    const samples = Math.floor(Number(duration.data[0]) * config.ae.sample_rate / speed);
    if (!(samples > 0 && samples <= 44100 * 30)) throw new Error("Invalid reading length");
    return { samples, text_ids, text_mask };
  };
  async function render({ text_ids, text_mask, samples }: Awaited<ReturnType<typeof plan>>) {
    const { text_emb } = await encode.run({ text_ids, text_mask, style_ttl });
    const frames = Math.ceil(samples / stride);
    const latent_mask = mask(frames);
    const noise = Float32Array.from({ length: channels * frames }, () =>
      Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
    let latent: import("onnxruntime-web").Tensor = new Tensor("float32", noise, [1, channels, frames]);
    for (let step = 0; step < steps; step++) {
      const current_step = new Tensor("float32", [step], [1]);
      const result = await estimate.run({
        noisy_latent: latent, text_emb, style_ttl, text_mask, latent_mask, current_step, total_step,
      });
      latent = result.denoised_latent;
    }
    const { wav_tts } = await decode.run({ latent });
    const pcm = wav_tts.data;
    if (!(pcm instanceof Float32Array) || pcm.length < samples) throw new Error("Invalid waveform");
    return pcm.subarray(0, samples);
  }
  return { plan, render };
}
