import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { normalizeUri } from "micromark-util-sanitize-uri";

import { unwrapUserTags } from "./user-tags.ts";
import { windowsPathLinks } from "./windows-path-links.ts";

export const PICTURE_NAME = /^[A-Za-z0-9-]+\.(png|jpg|jpeg|gif|webp)$/;
const ATTACHMENT_URL = /^\/api\/attachments\/([A-Za-z0-9-]+\.(?:png|jpg|jpeg|gif|webp))$/;

export function attachmentPictureName(href: string): string | undefined {
  return ATTACHMENT_URL.exec(href)?.[1];
}

export function savedPictureName(pictures: Record<string, string> | undefined, href: string): string | undefined {
  if (!pictures || !Object.hasOwn(pictures, href)) return;
  const name = pictures[href];
  return typeof name === "string" && PICTURE_NAME.test(name) ? name : undefined;
}

const CODE_OR_TARGET = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\]\(((?:[^()<>\n]|\([^()<>\n]*\))+)(?=\))/g;
const ABSOLUTE = /^(?:file:\/\/|[a-z]:[\\/]|\/)/i;
const TITLED = /^\S+\s+(?:"[^"]*"|'[^']*'|\([^()]*\))$/;
const RELATIVE_FILE = /^(?![a-z][\w+.-]*:)[^"]*\.(?=\w*[a-z])\w{1,10}(?::\d+){0,2}(?:[#?][^\s#]*)?$/i;

/** Markdown ends a link's target at its first space, which left a bot's own path on screen as plain text; a local target with spaces gets the `<>` it needs. */
export function spacedLinks(text: string): string {
  return text.replace(CODE_OR_TARGET, (whole, target?: string) => {
    const path = target?.trim() ?? "";
    if (!/\s/.test(path) || TITLED.test(path) || !(ABSOLUTE.test(path) || RELATIVE_FILE.test(path))) return whole;
    // A backslash before the bracket would escape it.
    return `](<${path.replace(/(?<!\\)\\+$/, "")}>`;
  });
}

/** The pictures plain markdown shows, in order. Every one starts with "![", so only such a text is parsed. */
export function markdownImages(text: string, spaced = false): Array<[url: string, alt: string]> {
  if (!text.includes("![")) return [];
  const tree = fromMarkdown(spaced ? spacedLinks(text) : text);
  const definitions = new Map<string, string>();
  const found: Array<[string, string]> = [];
  const visit = (node: typeof tree | (typeof tree.children)[number], images: boolean) => {
    if (!images && node.type === "definition") definitions.set(node.identifier, node.url);
    if (images && node.type === "image") found.push([node.url, node.alt ?? ""]);
    if (images && node.type === "imageReference") found.push([definitions.get(node.identifier) ?? "", node.alt ?? ""]);
    if ("children" in node) node.children.forEach((child) => visit(child, images));
  };
  visit(tree, false);
  visit(tree, true);
  return found;
}

/** Uses the same Markdown extensions and URL normalization as the transcript. */
export function markdownPictureTargets(text: string): Array<{ href: string; image: boolean; alt?: string }> {
  const tree = fromMarkdown(spacedLinks(unwrapUserTags(text)), { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown(), windowsPathLinks] });
  const definitions = new Map<string, string>();
  const targets: ReturnType<typeof markdownPictureTargets> = [];
  type Node = typeof tree | (typeof tree.children)[number];
  function visit(node: Node, findTargets: boolean): void {
    if (!findTargets && node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if (findTargets) {
      if (node.type === "link" || node.type === "image") {
        if (node.url) targets.push({ href: normalizeUri(node.url), image: node.type === "image", alt: node.type === "image" ? node.alt ?? undefined : undefined });
      } else if (node.type === "linkReference" || node.type === "imageReference") {
        const url = definitions.get(node.identifier);
        if (url) targets.push({ href: normalizeUri(url), image: node.type === "imageReference", alt: node.type === "imageReference" ? node.alt ?? undefined : undefined });
      }
    }
    if ("children" in node) node.children.forEach((child) => visit(child, findTargets));
  }
  visit(tree, false);
  visit(tree, true);
  return targets;
}
