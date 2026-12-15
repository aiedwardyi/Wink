import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Refusal } from "../../lab/t3/chat/chat.ts";

const denied = () => new Refusal(403, "File unavailable");

async function projectFile(cwd, path) {
  if (!path || typeof path !== "string" || path.includes("\0")) throw denied();
  const root = await realpath(cwd);
  const file = await realpath(resolve(cwd, path));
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
  const { t3ThreadId, current } = screen;
  const links = new Map();
  const attachments = new Set();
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
  async function allow({ tag, payload }) {
    if (tag === "attachments.createUploadUrl") return true;
    if (tag !== "assets.createUrl") return false;
    const resource = payload.resource;
    if (resource._tag === "attachment") return attachments.has(resource.attachmentId) && !resource.renderIntent;
    if (resource.threadId !== t3ThreadId || !["workspace-file", "media-file"].includes(resource._tag)) return false;
    const cwd = current().cwd;
    const file = await projectFile(cwd, resource.path);
    resource.path = relative(cwd, file).split(sep).join("/");
    return true;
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
    const response = await fetch(screen.host.origin + link.relativeUrl, {
      redirect: "error", method: req.method,
      ...(link.upload && { body: req, duplex: "half", headers: {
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
      await response.body?.cancel();
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { "content-type": response.headers.get("content-type") ?? "application/octet-stream",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
    await pipeline(Readable.fromWeb(response.body), res);
  }
  return { remember, attached, allow, rewrite, serve };
}
