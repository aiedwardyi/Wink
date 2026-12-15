import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const scratch = process.env.WINK_T3 === "1" && process.env.OMB_PACKAGED === "1" && process.env.OMB_DATA_DIR
  ? dirname(resolve(process.env.OMB_DATA_DIR)) : resolve(import.meta.dirname, "../../../.omb-scratch");
export const name = "t3-0.1.16-win32-x64";
export const executable = join(scratch, name, "t3.exe");

export async function verify(path, expected, algorithm = "sha256") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest(algorithm === "sha512" ? "base64" : "hex") !== expected) {
    throw new Error("Unexpected T3 file digest for " + path);
  }
}

export async function verifyExecutable() {
  await verify(executable, "52c0821f746e3711fad704f3f0233b7600aca0fa8d1f8018661f9c34bec682e8");
}
