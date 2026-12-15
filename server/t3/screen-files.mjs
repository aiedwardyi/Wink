import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { DOCUMENT_MAX_BYTES, IMAGE_MAX_BYTES, sniffImageMime } from "../attachments.ts";
import { pictureName } from "./screen-media.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";

const denied = () => new Refusal(403, "File unavailable");
const headers = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" };
const types = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".txt": "text/plain", ".mp4": "video/mp4", ".mp3": "audio/mpeg" };

function looksLikeSvg(bytes) {
  let text = bytes.toString("utf8");
  if (text.includes("\0")) return false;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.trimStart();
  if (text.startsWith("<?xml")) {
    const end = text.indexOf("?>");
    if (end < 0) return false;
    text = text.slice(end + 2).trimStart();
  }
  if (/^<!DOCTYPE\s+svg\b/i.test(text)) {
    const end = text.indexOf(">");
    if (end < 0) return false;
    text = text.slice(end + 1).trimStart();
  }
  return /^<svg[\s>/]/i.test(text);
}

async function mediaMime(file) {
  const info = await stat(file);
  if (info.size < 1 || info.size > IMAGE_MAX_BYTES) throw denied();
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(info.size, 4096));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    const sniffed = sniffImageMime(head);
    if (sniffed) return sniffed;
    if (extname(file).toLowerCase() === ".svg" && looksLikeSvg(head)) return "image/svg+xml";
    throw denied();
  } finally {
    await handle.close();
  }
}

async function projectFile(cwd, path) {
  if (!z.string().min(1).max(4096).safeParse(path).success || path.includes("\0")) throw denied();
  const requested = resolve(cwd, path);
  const local = relative(cwd, requested);
  if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep) || local.includes(":")) throw denied();
  const root = await realpath(cwd);
  const file = await realpath(requested);
  const name = relative(root, file);
  if (!name || isAbsolute(name) || name === ".." || name.startsWith(".." + sep) || name.includes(":")) throw denied();
  const info = await stat(file);
  if (!info.isFile() || info.nlink !== 1) throw denied();
  return file;
}

export async function readProjectFile({ cwd, relativePath }, root) {
  if (cwd !== root) throw denied();
  const file = await open(await projectFile(root, relativePath), "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
    const { bytesRead } = await file.read(buffer);
    return { relativePath, contents: buffer.toString("utf8", 0, bytesRead), byteLength: size, truncated: bytesRead < size };
  } finally {
    await file.close();
  }
}

// T3 signs asset and upload URLs. Only the host follows them. The page gets an ordinary
// resource name that still requires the Wink owner and the assigned thread on every read.
export function screenFiles(screen) {
  const { t3ThreadId, current, media, uploads } = screen;
  const links = new Map();
  let nextSweep = 0;
  function putLink(name, link) {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [key, entry] of links) if (entry.expiresAt <= now) links.delete(key);
      nextSweep = now + 60_000;
    }
    links.set(name, link);
  }
  const attachments = new Set();
  function remember(items) {
    for (const item of items ?? []) {
      const row = item?.item ?? item;
      if (row?.threadId !== t3ThreadId || !row.attachments?.length) continue;
      if (row.attachments.some(file => !attachments.has(file.id))) uploads?.sent(row.messageId ?? row.id, row.attachments);
      for (const { id } of row.attachments) attachments.add(id);
    }
  }
  // A file uploaded before a restart can be sent after it.
  const known = id => attachments.has(id) || Boolean(uploads?.known(id));
  const attached = rows => rows.length <= 100 && rows.every(row => known(row.id));
  function allow({ tag, payload }) {
    const resource = payload.resource;
    return tag === "attachments.createUploadUrl" || (tag === "assets.createUrl" && resource._tag === "attachment" &&
      known(resource.attachmentId) && !resource.renderIntent);
  }
  function attachmentLink(path) {
    const name = /^\/api\/attachments\/([A-Za-z0-9-]+\.(?:png|jpg|jpeg|gif|webp))$/.exec(String(path).replaceAll("\\", "/"))?.[1];
    if (!name) throw denied();
    let found;
    try { found = media?.picture(name); } catch { throw denied(); }
    if (!found) throw denied();
    const relativeUrl = "/api/assets/" + createHash("sha256").update("attachment:" + name).digest("hex") + "/" + encodeURIComponent(name);
    const expiresAt = Date.now() + 600000;
    putLink(relativeUrl, { picture: name, expiresAt });
    return { relativeUrl, expiresAt };
  }
  async function project(resource) {
    if (resource.threadId !== t3ThreadId || !["workspace-file", "media-file"].includes(resource._tag)) throw denied();
    // A leading /api path is a chat URL, not a file on the drive root.
    if (resource._tag === "media-file" && typeof resource.path === "string" && (resource.path.startsWith("/api/") || resource.path.startsWith("\\api\\"))) {
      return attachmentLink(resource.path);
    }
    const file = await projectFile(current().cwd, resource.path);
    const mime = resource._tag === "media-file" ? await mediaMime(file) : undefined;
    const id = createHash("sha256").update(file).digest("hex");
    const relativeUrl = "/api/assets/" + id + "/" + encodeURIComponent(basename(file));
    const expiresAt = Date.now() + 600000;
    putLink(relativeUrl, { file, expiresAt, mime });
    return { relativeUrl, expiresAt };
  }
  /** A picture from Wink's own history. The engine has never seen it, so Wink serves it. */
  function saved({ _tag, attachmentId }) {
    const picture = _tag === "attachment" && attachments.has(attachmentId) && pictureName(attachmentId);
    if (!picture || !media) return;
    const relativeUrl = "/api/assets/" + createHash("sha256").update(attachmentId).digest("hex") + "/" + picture;
    const expiresAt = Date.now() + 600000;
    putLink(relativeUrl, { picture, expiresAt });
    return { relativeUrl, expiresAt };
  }
  function keep(id, upload, bytes) {
    attachments.add(id);
    let tag;
    try {
      if (media && bytes.length) tag = media.save(upload, bytes);
    } catch (error) {
      console.warn("Chat attachment was not copied", error.name);
    }
    uploads?.keep(id, tag);
  }
  /** A picture added to a message that still waits comes whole, without an upload. */
  function persisted(files, saved) {
    for (const [at, { id }] of saved.entries()) {
      const { name, mimeType, dataUrl } = files[at];
      const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
      keep(id, { name, mimeType }, bytes.length <= DOCUMENT_MAX_BYTES ? bytes : "");
    }
  }
  /** Copies an upload on its way to the engine. Past Wink's own limit only the engine keeps it. */
  async function* copied(body, chunks) {
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size <= DOCUMENT_MAX_BYTES) chunks.push(chunk);
      else chunks.length = 0;
      yield chunk;
    }
  }
  function rewrite(value, upload) {
    const { relativeUrl, attachmentId, expiresAt } = value;
    if (upload ? !/^\/api\/attachments\/upload\/[\w.-]+$/.test(relativeUrl) || !/^[\w-]+$/.test(attachmentId)
      : !/^\/api\/assets\/[\w.-]+\/[^/?#\\]+$/.test(relativeUrl)) throw denied();
    const id = createHash("sha256").update(relativeUrl).digest("hex");
    const name = upload ? "/api/attachments/upload/" + attachmentId : "/api/assets/" + id + "/" + basename(relativeUrl);
    putLink(name, { relativeUrl, attachmentId, expiresAt, upload });
    value.relativeUrl = name;
  }
  async function serve(req, res, path) {
    const link = links.get(path);
    if (!link || link.expiresAt <= Date.now() || req.method !== (link.upload ? "POST" : "GET")) throw denied();
    if (link.picture) {
      const found = media.picture(link.picture);
      if (!found) throw denied();
      res.writeHead(200, { ...headers, "content-type": found.mime });
      return res.end(found.bytes);
    }
    if (link.file) {
      const file = await open(await projectFile(current().cwd, link.file), "r");
      const type = link.mime ?? types[extname(link.file).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { ...headers, "content-type": type });
      return pipeline(file.createReadStream(), res);
    }
    const chunks = [];
    const response = await fetch(screen.host.origin + link.relativeUrl, {
      redirect: "error", method: req.method,
      ...(link.upload && { body: copied(req, chunks), duplex: "half", headers: {
        "content-type": req.headers["content-type"] ?? "application/octet-stream",
        ...(req.headers["content-length"] && { "content-length": req.headers["content-length"] }),
      } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw denied();
    }
    if (link.upload) {
      links.delete(path);
      keep(link.attachmentId, link.upload, Buffer.concat(chunks));
      await response.body?.cancel();
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { ...headers, "content-type": response.headers.get("content-type") ?? "application/octet-stream" });
    await pipeline(Readable.fromWeb(response.body), res);
  }
  return { remember, attached, allow, project, saved, persisted, rewrite, serve };
}
