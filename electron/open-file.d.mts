export function openLocalFile(
  rawPath: string,
  options: {
    shell: { openPath(path: string): Promise<string>; showItemInFolder(path: string): void };
    base?: string;
    fsp?: { realpath(path: string): Promise<string>; stat(path: string): Promise<import("node:fs").Stats> };
  },
): Promise<string>;
