import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
const UNSAFE = /[\\:*?"<>|]|\p{Cc}|[ .]$/u;
const TOPIC_DEPTH = 8;

export function isMemoryTopicName(name: string, folder = false): boolean {
  const parts = name.split("/");
  if (parts.length > TOPIC_DEPTH + (folder ? 0 : 1)) return false;
  if (!folder && !/\.(?:md|txt)$/i.test(name)) return false;
  return parts.every((part) => part.length > 0 && !UNSAFE.test(part) && !DEVICE.test(part));
}

// A missing path can be created on pull. Never follow a link in a path supplied by another PC.
export function memoryPathSafe(root: string, file: string): boolean {
  try {
    let path = root;
    for (const part of ["", ...file.split("/")]) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return true;
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Paths relative to memory/. An unreadable directory must never look like a deletion.
export function memoryTopicNames(root: string): string[] | undefined {
  const dir = join(root, "memory");
  const names: string[] = [];
  const walk = (prefix: string) => {
    for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        if (isMemoryTopicName(name, true)) walk(name + "/");
      } else if (entry.isFile() && isMemoryTopicName(name) && lstatSync(join(dir, name)).nlink === 1) names.push(name);
    }
  };
  try {
    if (!memoryPathSafe(root, "memory")) return undefined;
    if (lstatSync(dir, { throwIfNoEntry: false })) walk("");
    return names;
  } catch {
    return undefined;
  }
}
