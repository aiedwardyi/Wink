import { randomBytes } from "node:crypto";
import { mkdirSync, openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { z } from "zod";

import {
  CREDENTIAL_BROKER,
  CREDENTIAL_TARGETS,
  credentialValue,
  isBrokeredCredentialId,
  isCredentialTargetId,
  isCustomCredentialId,
  type BrokeredCredentialId,
  type CredentialConfig,
  type CustomCredentialId,
} from "../shared/credential-request.ts";
import { writeFileAtomic } from "./atomic.ts";
import { resolveLocalFile } from "./attachments.ts";
import { generatedImagesDir } from "./generate-image.ts";

const CALL_API_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 280_000;
export const CALL_API_TEXT_CHARS = 20_000;
const MAX_RESPONSE_BYTES = 15 * 1024 * 1024;
const KEY_USES_FILE = "key-uses.json";
const BINARY_TYPE = /^(image\/|audio\/|video\/|application\/pdf$|application\/octet-stream$)/;
const EXTENSIONS: Record<string, string> = { "audio/mpeg": "mp3", "image/jpeg": "jpg", "video/quicktime": "mov", "application/octet-stream": "bin" };
const UPLOAD_TYPES: Record<string, string> = {
  ".gz": "application/gzip", ".tgz": "application/gzip", ".zip": "application/zip",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".webm": "audio/webm",
  ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".pdf": "application/pdf",
};
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const uploadFile = z.object({ path: z.string(), content_type: z.string().optional() });
const bodyConflict = "Use only one of body, form or file.";
const hasSingleBody = (request: { body?: unknown; form?: unknown; file?: unknown }) =>
  [request.body, request.form, request.file].filter(value => value !== undefined).length <= 1;

export const callApiRequestSchema = z.object({
  credentialId: z.string(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: z.string().min(1).max(4000),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  file: uploadFile.optional(),
  form: z.object({
    fields: z.record(z.string(), z.string()).optional(),
    files: z.array(uploadFile.extend({
      field: z.string(),
      filename: z.string().optional(),
    })).optional(),
  }).optional(),
}).refine(hasSingleBody, { message: bodyConflict });

export type CallApiRequest = z.infer<typeof callApiRequestSchema>;
export type CallApiResult = { status: number; text: string } | { status: number; path: string; contentType: string };
export type KeyUses = Record<string, { botId: string; at: string }>;

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

const uploadType = (path: string) => UPLOAD_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

async function fileBody(path: string, roots: readonly string[]): Promise<Blob> {
  try {
    const resolved = resolveLocalFile(path, roots);
    const blob = await openAsBlob(resolved.path);
    // A disk-backed blob can defer a read error until after the headers go out.
    await blob.slice(0, 1).arrayBuffer();
    return blob;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 403) throw fail(403, "Choose a file inside your project or workspace folder.");
    if (status === 404) throw fail(404, "Wink could not find the file.");
    if (status === 400) throw fail(400, "Use an absolute path to a regular file.");
    throw fail(400, "Wink could not read the file.");
  }
}

function multipartBody(form: NonNullable<CallApiRequest["form"]>, roots: readonly string[]): FormData {
  let total = 0;
  const files = (form.files ?? []).map((file) => {
    const resolved = resolveLocalFile(file.path, roots);
    if (resolved.size > MAX_UPLOAD_FILE_BYTES) throw fail(413, "file exceeds 25 MB");
    total += resolved.size;
    if (total > MAX_UPLOAD_BYTES) throw fail(413, "upload exceeds 50 MB");
    return { ...file, resolved };
  });
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields ?? {})) body.append(name, value);
  total = 0;
  for (const file of files) {
    const bytes = readFileSync(file.resolved.path);
    if (bytes.byteLength > MAX_UPLOAD_FILE_BYTES) throw fail(413, "file exceeds 25 MB");
    total += bytes.byteLength;
    if (total > MAX_UPLOAD_BYTES) throw fail(413, "upload exceeds 50 MB");
    const type = file.content_type ?? uploadType(file.path);
    body.append(file.field, new Blob([bytes], { type }), file.filename ?? basename(file.path));
  }
  return body;
}

export const missingKeyMessage = (id: BrokeredCredentialId | CustomCredentialId) =>
  isCustomCredentialId(id)
    ? `No key saved for ${id.slice(7)}. Call request_credential with credential_id "custom" and service { name, host: "${id.slice(7)}" }, end the turn, then retry call_api.`
    : `No ${CREDENTIAL_TARGETS[id].label} saved. If a signed-in engine can do the job as a worker pane or teammate bot, use that instead. Otherwise call request_credential with ${id}, end the turn, then retry call_api.`;

function redactKey(text: string, key: string): string {
  return (key ? text.split(key).join("[key]") : text).replace(/\b(?:sk|xai)-[\w*.-]{8,}/g, "[key]");
}

async function boundedBytes(response: Response): Promise<Buffer> {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw fail(502, "response exceeded the 15 MB limit");
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw fail(502, "response exceeded the 15 MB limit");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

/** Sends one request with the saved key injected; the key never leaves this process in a result. */
export async function callApi(
  request: CallApiRequest,
  config: CredentialConfig,
  roots: readonly string[],
  fetchImpl: typeof fetch = fetch,
  timeoutMs = request.file || request.form?.files?.length ? UPLOAD_TIMEOUT_MS : CALL_API_TIMEOUT_MS,
): Promise<CallApiResult> {
  if (!hasSingleBody(request)) throw fail(400, bodyConflict);
  if (request.method === "GET" && (request.file || request.form?.files?.length)) {
    throw fail(400, "GET cannot send a file.");
  }
  const id = request.credentialId;
  if (!isBrokeredCredentialId(id) && !isCustomCredentialId(id)) {
    throw fail(400, isCredentialTargetId(id)
      ? `${CREDENTIAL_TARGETS[id].label} is not available through call_api.`
      : "unsupported credential id");
  }
  const custom = isCustomCredentialId(id) ? config.customKeys?.[id.slice(7)] : undefined;
  const rule = isCustomCredentialId(id)
    ? { hosts: [id.slice(7)], header: custom?.header ?? "authorization", prefix: custom?.prefix ?? "" }
    : CREDENTIAL_BROKER[id];
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw fail(400, "url must be an absolute https URL");
  }
  if (url.protocol !== "https:") throw fail(400, "url must be https");
  if (!(rule.hosts as readonly string[]).includes(url.host)) {
    throw fail(403, `${id} may only call ${rule.hosts.join(", ")}`);
  }
  const key = credentialValue(config, id).trim();
  if (!key) throw fail(409, missingKeyMessage(id));
  const headers = new Headers(request.headers ?? {});
  if (headers.has(rule.header)) throw fail(400, `do not set ${rule.header}; Wink adds the key`);
  try {
    headers.set(rule.header, `${rule.prefix}${key}`);
  } catch (error) {
    throw fail(400, redactKey(String((error as Error).message), key).slice(0, 300));
  }
  let body: string | FormData | Blob | undefined;
  if (request.file) {
    body = await fileBody(request.file.path, roots);
    headers.set("content-length", String(body.size));
    headers.set("content-type", request.file.content_type ?? headers.get("content-type") ?? uploadType(request.file.path));
  } else if (request.form !== undefined) {
    body = multipartBody(request.form, roots);
    headers.delete("content-type");
  } else if (typeof request.body === "string") body = request.body;
  else if (request.body !== undefined && request.body !== null) {
    body = JSON.stringify(request.body);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }

  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  let bytes: Buffer;
  try {
    // Node fetch clones the upload in manual mode, buffering a second copy of the file.
    response = await fetchImpl(url, { method: request.method, headers, body, redirect: request.file ? "error" : "manual", signal });
    bytes = await boundedBytes(response);
  } catch (error) {
    if (signal.aborted) throw fail(504, `request timed out after ${timeoutMs / 1000}s`);
    if (error instanceof TypeError && error.cause instanceof Error && error.cause.message === "unexpected redirect") {
      throw fail(502, "Wink did not follow the upload redirect.");
    }
    throw fail((error as { status?: number }).status ?? 502, redactKey(String((error as Error).message), key).slice(0, 300));
  }
  if (response.status >= 300 && response.status < 400) {
    return { status: response.status, text: `HTTP ${response.status}: redirect not followed` };
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (response.ok && BINARY_TYPE.test(contentType)) {
    if (bytes.includes(key)) throw fail(502, "the response echoed the key, so Wink did not save it");
    const ext = EXTENSIONS[contentType] ?? (contentType.split("/")[1]!.replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin");
    const path = join(generatedImagesDir(roots, "api-files"), `response-${randomBytes(4).toString("hex")}.${ext}`);
    writeFileSync(path, bytes, { flag: "wx" });
    return { status: response.status, path, contentType };
  }
  const full = redactKey(bytes.toString("utf8"), key);
  const text = full.length > CALL_API_TEXT_CHARS ? `${full.slice(0, CALL_API_TEXT_CHARS)}\n[truncated]` : full;
  return { status: response.status, text: `HTTP ${response.status}\n${text}` };
}

export function loadKeyUses(dataDir: string): KeyUses {
  try {
    const parsed = z.record(z.string(), z.object({ botId: z.string(), at: z.string() }))
      .safeParse(JSON.parse(readFileSync(join(dataDir, KEY_USES_FILE), "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Best effort: a failed write never fails the call that used the key. */
export function recordKeyUse(dataDir: string, id: string, botId: string, at = new Date()): void {
  const uses = { ...loadKeyUses(dataDir), [id]: { botId, at: at.toISOString() } };
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileAtomic(join(dataDir, KEY_USES_FILE), JSON.stringify(uses, null, 2));
  } catch {
    // Last-used is display only.
  }
}
