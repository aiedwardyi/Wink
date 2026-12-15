import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { projectFor } from "./folders.mjs";

const folder = name => join(tmpdir(), name);

function engine(folders, refuse) {
  const projects = folders.map((workspaceRoot, n) => ({ id: "p" + n, workspaceRoot }));
  const created = [];
  async function addFolder(workspaceRoot) {
    if (refuse?.(workspaceRoot, projects)) throw new Error("refused");
    const project = { id: "new", workspaceRoot };
    created.push(project);
    return project;
  }
  return { created, addFolder, async call(name, { cursor = 0, limit = 20 }) {
    assert.equal(name, "t3_project_list");
    const end = cursor + limit;
    return { projects: projects.slice(cursor, end), nextCursor: end < projects.length ? end : null };
  } };
}
const chat = (tools, cwd) => ({ cwd, spare: folder("spare"), addFolder: tools.addFolder });

function sample(t) {
  const cwd = mkdtempSync(folder("Chat-Folder-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test("a folder beyond the first page of projects is found", async () => {
  const tools = engine(Array.from({ length: 230 }, (_, n) => folder("many-" + n)));
  assert.equal((await projectFor(tools, chat(tools, folder("many-205")))).id, "p205");
  assert.equal((await projectFor(tools, chat(tools, folder("moved")), "p229")).id, "p229");
  assert.deepEqual(tools.created, []);
});

test("another spelling of a Windows folder is the same project", { skip: process.platform !== "win32" }, async () => {
  const tools = engine(["C:\\Sample\\Work"]);
  for (const cwd of ["c:\\sample\\work", "C:/Sample/Work", "C:\\Sample\\Work\\"]) {
    assert.equal((await projectFor(tools, chat(tools, cwd))).id, "p0");
  }
});

test("a new folder is added through the running engine", async t => {
  const cwd = sample(t);
  const tools = engine([]);
  assert.equal((await projectFor(tools, chat(tools, cwd))).workspaceRoot, cwd);
  assert.equal(tools.created.length, 1);
});

test("a folder that another chat just added is used", async t => {
  const cwd = sample(t);
  const tools = engine([], (workspaceRoot, projects) => {
    projects.push({ id: "theirs", workspaceRoot });
    return true;
  });
  assert.equal((await projectFor(tools, chat(tools, cwd))).id, "theirs");
});

test("a folder that is not on this computer leaves the chat open in the spare one", async t => {
  const refuse = () => true;
  const tools = engine([folder("spare")], refuse);
  assert.equal((await projectFor(tools, chat(tools, folder("not-on-this-computer")))).id, "p0");
  await assert.rejects(projectFor(tools, chat(tools, sample(t))), /refused/);
});
