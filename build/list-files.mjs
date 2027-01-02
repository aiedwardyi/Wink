// Writes every file of the packed app with its length, one a line, for setup to compare with what it left on the disk.
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const [archive, list] = process.argv.slice(2);
const app = join(dirname(archive), "win-unpacked");
const files = readdirSync(app, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
if (!files.length) throw new Error(`No app files in ${app}`);
writeFileSync(list, files.map((file) => `${String(statSync(file).size).padEnd(10)}${relative(app, file)}\n`).join(""), "utf16le");
