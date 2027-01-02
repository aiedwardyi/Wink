import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const revision = "aafc6e32416a594460b32413efc49d7fe4ce6d46";
const base = "https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/" + revision;
export const voiceFolder = (dir: string) => join(dir, "models", "tts", "supertonic-3", revision);
const files = [
  ["LICENSE", "0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f", 15007],
  ["onnx/duration_predictor.onnx", "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db", 3700147],
  ["onnx/text_encoder.onnx", "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff", 36416150],
  ["onnx/tts.json", "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09", 8253],
  ["onnx/unicode_indexer.json", "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f", 277676],
  ["onnx/vector_estimator.onnx", "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c", 256534781],
  ["onnx/vocoder.onnx", "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba", 101424195],
  ["voice_styles/F1.json", "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2", 292046],
] as const;

const fetching = new Map<string, Promise<void>>();
const size = (path: string) => stat(path).then(s => s.size, () => 0);
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

export function obtain(root: string, name: string, sha: string, length: number,
  progress: (n: number) => void, get = (url: string, init: RequestInit) => fetch(url, init), signal?: AbortSignal) {
  const path = join(root, name);
  const pending = fetching.get(path);
  if (pending) return pending;
  async function download() {
    await mkdir(dirname(path), { recursive: true });
    if (await size(path) === length) return;
    await rm(path, { force: true });
    const part = path + ".part";
    let done = await size(part);
    if (done >= length) done = 0;
    const response = await get(base + "/" + name, {
      headers: done ? { Range: "bytes=" + done + "-" } : {},
      signal: AbortSignal.any([AbortSignal.timeout(600_000), ...(signal ? [signal] : [])]),
    });
    if (response.status === 200) done = 0;
    else if (response.status !== 206 || response.headers.get("content-range") !==
        "bytes " + done + "-" + (length - 1) + "/" + length) {
      await response.body?.cancel();
      if (response.status === 416) await rm(part, { force: true });
      throw Error("download");
    }
    if (!response.body) throw Error("download");
    const handle = await open(part, done ? "a" : "w", 0o600);
    try {
      for await (const bytes of response.body) {
        done += bytes.length;
        if (done > length) throw Error("download");
        await handle.writeFile(bytes);
        progress(done);
      }
    } finally { await handle.close(); }
    if (done < length) throw Error("download");
    if (await digest(part) !== sha) {
      await rm(part, { force: true });
      throw Error("download");
    }
    await rename(part, path);
  }
  const promise = download().finally(() => fetching.delete(path));
  fetching.set(path, promise);
  return promise;
}

const total = files.reduce((n, file) => n + file[2], 0);
export async function ensureVoice(dataDir: string, progress: (percent: number) => void, signal?: AbortSignal) {
  const root = voiceFolder(dataDir);
  let done = 0;
  for (const [name, hash, length] of files) {
    signal?.throwIfAborted();
    await obtain(root, name, hash, length, bytes => progress(Math.floor(100 * (done + bytes) / total)), undefined, signal);
    done += length;
  }
  return root;
}
