import { lstatSync } from "node:fs";

export function isPlainAccountFile(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
}
