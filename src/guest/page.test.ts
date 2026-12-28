import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { BOT_AVATAR_FILES } from "../../shared/bot-avatar-files";
import { VISITOR_SENDS } from "../../shared/visitors";
import { botPicture } from "./face";

const root = fileURLToPath(new URL("../..", import.meta.url));
const page = readFileSync(join(root, "guest.html"), "utf8");
const here = join(root, "src/guest");

const MAY_IMPORT = new Set([
  "shared/visitors.ts", "shared/visitor-words.ts", "shared/bot-avatar-files.ts", "shared/reactions.ts", "shared/path-rows.ts", "shared/parent-places.ts",
  "src/lib/bottom-follow.ts", "src/lib/composer-enter.ts", "src/lib/focus-ring.ts", "src/lib/idle-motion.ts", "src/lib/reaction-icons.ts", "src/lib/web-links.ts",
  "shared/real-time.ts", "src/lib/media-grid.ts", "src/lib/pane-width.ts", "src/components/ResizeEdge.tsx", "src/components/MediaScrollThumb.tsx",
  "src/lib/swipe-motion.ts", "src/lib/use-tab-slide.ts",
  "src/components/use-wave-ready.ts", "src/lib/reduced-motion.ts", "src/scenes/astra-wave.ts", "src/scenes/flow.ts", "src/scenes/scene-host.ts",
  "react", "react-dom", "react-dom/client", "lucide-react", "mdast-util-from-markdown", "mdast-util-gfm", "micromark-extension-gfm",
]);

function reached(): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (file: string) => {
    const name = relative(root, file).replaceAll("\\", "/");
    if (found.has(name)) return;
    const text = readFileSync(file, "utf8");
    found.set(name, text);
    for (const { fileName } of ts.preProcessFile(text).importedFiles) {
      if (fileName.endsWith(".css")) continue;
      const base = fileName.startsWith("@/") ? join(root, "src", fileName.slice(2)) : fileName.startsWith(".") ? resolve(dirname(file), fileName) : null;
      const next = base && [base, `${base}.ts`, `${base}.tsx`].find((each) => /\.tsx?$/.test(each) && existsSync(each));
      if (next) walk(next);
      else found.set(fileName, "");
    }
  };
  walk(join(here, "main.tsx"));
  return found;
}

describe("the guest's page", () => {
  it("holds nothing of the app: no store, no shell", () => {
    const outside = [...reached().keys()].filter((name) => !name.startsWith("src/guest/") && !MAY_IMPORT.has(name));
    expect(outside).toEqual([]);
  });

  it("runs under a policy that allows no inline script or style", () => {
    expect(page).not.toMatch(/<style|\sstyle=|\son\w+=|javascript:/i);
    expect([...page.matchAll(/<script\b[^>]*>/g)].map((found) => found[0])).toEqual(['<script type="module" src="/src/guest/main.tsx">']);
    for (const [name, text] of reached()) expect(text, name).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|\beval\(|new Function/);
  });

  it("asks no other server for anything while it opens", () => {
    for (const file of readdirSync(here).filter((name) => name.endsWith(".css"))) expect(readFileSync(join(here, file), "utf8")).not.toMatch(/url\(["']?(https?:)?\/\//);
    expect(page.replace(/<meta property="og:[^>]*>/g, "")).not.toMatch(/https?:\/\//);
  });

  it("shows the site's own picture in a chat's preview card, and nothing about the group", () => {
    expect(page).toContain('<meta property="og:title" content="You\'re invited to a group in Wink" />');
    expect(page).toContain('<meta property="og:image" content="https://getwink.dev/og-halo.png" />');
  });

  it("lets a phone hand over photos as JPEG", () => {
    expect(VISITOR_SENDS).toContain("image/jpeg");
    expect(VISITOR_SENDS.join()).not.toMatch(/heic|heif|\*/);
  });

  it("has a face for every bot", () => {
    for (const mascotStyle of [undefined, "peach", "teal", "lavender", "coral", "squircle", "circle", "pill", "a style of a later version", ...Object.keys(BOT_AVATAR_FILES)]) {
      for (const color of ["", "white", "gray", "blue", "black", "coral", "a color of a later version"]) {
        const file = join(root, "public", botPicture({ color, mascotStyle }));
        expect(existsSync(file), file).toBe(true);
      }
    }
  });
});
