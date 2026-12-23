import fsp from "node:fs/promises";
import path from "node:path";

// A junction can lead through a checkout even when its far end is missing or loops back.
export async function resolveLink(file, destination, canonical, normalize) {
  let real = null;
  try { real = canonical(await fsp.realpath(file)); } catch (error) {
    if (!error.code) throw error;
  }
  if (real === destination) return { real, hops: null };
  const hops = [];
  const seen = new Set();
  let next = destination;
  while (next !== real) {
    let current = path.parse(next).root;
    const parts = next.slice(current.length).split(path.sep);
    let redirected = false;
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part);
      let stat;
      try { stat = await fsp.lstat(current); } catch (error) {
        if (!error.code) throw error;
        // A missing suffix has no more hops. A new link along it triggers the same watcher as a direct path.
        if (error.code === "ENOENT") return { real: real ?? next, hops };
        return { real, hops };
      }
      if (!stat.isSymbolicLink()) continue;
      if (seen.has(current)) return { real, hops };
      seen.add(current);
      let target;
      try { target = await fsp.readlink(current); } catch (error) {
        if (!error.code) throw error;
        return { real, hops, unreadable: true };
      }
      next = await normalize(path.resolve(path.dirname(current), target, ...parts.slice(i + 1)));
      hops.push(next);
      redirected = true;
      break;
    }
    // Windows can refuse realpath on a junction even when every component of its destination is ordinary.
    if (!redirected) return { real: real ?? next, hops };
  }
  return { real, hops };
}

// Read package contents from directory entries, without a stat per dependency or a walk through a link.
export async function scanPackages(index, root, name, stat, visit, drop) {
  if (index.stale) {
    const stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(":");
    if (index.modules.get(name) === stamp) return;
    if (index.modules.has(name)) drop(index, name);
    index.modules.set(name, stamp);
  }
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    try {
      for await (const item of await fsp.opendir(dir)) {
        const file = path.join(dir, item.name);
        if (item.isSymbolicLink()) await visit(file, path.join(name, path.relative(root, file)));
        else if (item.isDirectory()) pending.push(file);
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
}

export function forgetMissing(index, name, previous, names, drop) {
  const present = new Set(names);
  for (const child of previous) if (!present.has(child)) drop(index, path.join(name, child));
}

// Without recursive watches, refresh ordinary folders and known links, reusing the package scan.
export async function refreshUnwatched(context, inspect) {
  const { index } = context;
  for (const root of index.roots) await inspect(context, root.file, root.normalized, root);
  for (const [name, link] of index.links) {
    if (name.split(path.sep).includes("node_modules")) await inspect(context, link.file, name, null, false);
  }
}
