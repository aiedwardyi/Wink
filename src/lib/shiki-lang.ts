import type { BundledLanguage, bundledLanguages } from "shiki";

/** The language a file's ending names, for a diff's colors and the editor's alike. */
export function fileLang(path: string, bundled: typeof bundledLanguages): BundledLanguage | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : name;
  return Object.keys(bundled).find((id): id is BundledLanguage => id === ext);
}
