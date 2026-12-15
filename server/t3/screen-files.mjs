import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { DOCUMENT_MAX_BYTES } from "../attachments.ts";
import { pictureName } from "./screen-media.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";

const denied = () => new Refusal(403, "File unavailable");
const headers = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" };
const types = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".pdf": "application/pdf", ".txt": "text/plain", ".mp4": "video/mp4", ".mp3": "audio/mpeg" };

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
  const { t3ThreadId, current, media } = screen;
  const links = new Map();
  const attachments = new Set();
  const tags = new Map();
  function remember(items) {
    for (const item of items ?? []) {
      const row = item.item ?? item;
      if (row.threadId !== t3ThreadId || row.type !== "user_message") continue;
      for (const attachment of row.attachments ?? []) attachments.add(attachment.id);
    }
  }
  function attached(rows) {
    return rows.length <= 100 && rows.every(row => attachments.has(row.id) &&
      ["image", "file"].includes(row.type) && Object.keys(row).every(key =>
        ["type", "id", "name", "mimeType", "sizeBytes"].includes(key)));
  }
  function allow({ tag, payload }) {
    const resource = payload.resource;
    return tag === "attachments.createUploadUrl" || (tag === "assets.createUrl" && resource._tag === "attachment" &&
      attachments.has(resource.attachmentId) && !resource.renderIntent);
  }
  async function project(resource) {
    if (resource.threadId !== t3ThreadId || !["workspace-file", "media-file"].includes(resource._tag)) throw denied();
    const file = await projectFile(current().cwd, resource.path);
    const id = createHash("sha256").update(file).digest("hex");
    const relativeUrl = "/api/assets/" + id + "/" + encodeURIComponent(basename(file));
    const expiresAt = Date.now() + 600000;
    links.set(relativeUrl, { file, expiresAt });
    return { relativeUrl, expiresAt };
  }
  /** A picture from Wink's own history. The engine has never seen it, so Wink serves it. */
  function saved({ _tag, attachmentId }) {
    const picture = _tag === "attachment" && attachments.has(attachmentId) && pictureName(attachmentId);
    if (!picture || !media) return;
    const relativeUrl = "/api/assets/" + createHash("sha256").update(attachmentId).digest("hex") + "/" + picture;
    const expiresAt = Date.now() + 600000;
    links.set(relativeUrl, { picture, expiresAt });
    return { relativeUrl, expiresAt };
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
    for (const [key, link] of links) if (link.expiresAt <= Date.now()) links.delete(key);
    const id = createHash("sha256").update(relativeUrl).digest("hex");
    const name = upload ? "/api/attachments/upload/" + attachmentId : "/api/assets/" + id + "/" + basename(relativeUrl);
    links.set(name, { relativeUrl, attachmentId, expiresAt, upload });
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
      const type = types[extname(link.file).toLowerCase()] ?? "application/octet-stream";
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
      attachments.add(link.attachmentId);
      links.delete(path);
      try {
        if (media && chunks.length) tags.set(link.attachmentId, media.save(link.upload, Buffer.concat(chunks)));
      } catch (error) {
        console.warn("Chat attachment was not copied", error.name);
      }
      await response.body?.cancel();
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { ...headers, "content-type": response.headers.get("content-type") ?? "application/octet-stream" });
    await pipeline(Readable.fromWeb(response.body), res);
  }
  return { remember, attached, allow, project, saved, rewrite, serve,
    tags: rows => (rows ?? []).map(row => tags.get(row.id)).filter(Boolean).join("\n") };
}
