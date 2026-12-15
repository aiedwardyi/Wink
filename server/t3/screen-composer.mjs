import { readdir } from "node:fs/promises";
import { join } from "node:path";

// Search names, never file contents. Links and junctions can lead outside the chat.
export async function mentionFiles(cwd, query) {
  if (!cwd) return [];
  const needle = query.normalize("NFC").toLowerCase();
  const folders = [""], files = [];
  for (let i = 0; i < folders.length && i < 256; i++) {
    const folder = folders[i];
    const rows = await readdir(join(cwd, folder), { withFileTypes: true }).catch(() => []);
    for (const row of rows) {
      if (row.name.startsWith(".") || row.name === "node_modules") continue;
      const path = folder + row.name;
      if (row.isDirectory()) folders.push(path + "/");
      if (row.isFile() && path.normalize("NFC").toLowerCase().includes(needle)) files.push(path);
      if (files.length === 80) return files;
    }
  }
  return files;
}

// A picked file chip serializes as Markdown. Only the reserved bot prefix is ours.
export function plainMentions(text) {
  return text.replace(/\[\u2063@[^\]\n]*\]\((?:\.\/)?%E2%81%A3@([^\s)]+)\)/gi, (link, name) => {
    try { return "@" + decodeURIComponent(name); } catch { return link; }
  });
}

function catalog(source) {
  const skills = (source.skills ?? []).filter(skill => skill.enabled && skill.userInvocable !== false)
    .map(skill => ({ ...skill, path: skill.name }));
  return {
    skills,
    slashCommands: source.slashCommands?.filter(command => command.name === "compact"),
    models: source.models?.map(model => ({ ...model, isLegacy: true })),
  };
}

export function composerOptions(provider, cwd) {
  const local = provider.workspaceSnapshots?.find(snapshot => snapshot.cwd === cwd);
  return {
    ...catalog(provider),
    workspaceSnapshots: local ? [{ cwd, checkedAt: local.checkedAt, slashCommandsPending: local.slashCommandsPending,
      modelsPending: local.modelsPending, ...catalog(local) }] : undefined,
  };
}
