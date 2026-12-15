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
  return { projects, created, async call(name, { cursor = 0, limit = 20, workspaceRoot, title }) {
    if (name === "t3_project_list") {
      const end = cursor + limit;
      return { projects: projects.slice(cursor, end), nextCursor: end < projects.length ? end : null };
    }
    assert.equal(name, "t3_project_create");
    refuse?.(workspaceRoot, projects);
    const project = { id: "new", workspaceRoot, title };
    created.push(project);
    projects.push(project);
    return project;
  } };
}

function sample(t) {
  const cwd = mkdtempSync(folder("Chat-Folder-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test("a folder beyond the first page of projects is found", async () => {
  const tools = engine(Array.from({ length: 230 }, (_, n) => folder("many-" + n)));
  assert.equal((await projectFor(tools, { cwd: folder("many-205"), spare: folder("many-0") })).id, "p205");
  assert.equal((await projectFor(tools, { cwd: folder("moved"), spare: folder("many-0") }, "p229")).id, "p229");
  assert.deepEqual(tools.created, []);
});

test("another spelling of a Windows folder is the same project", { skip: process.platform !== "win32" }, async () => {
  const tools = engine(["C:\\Sample\\Work"]);
  for (const cwd of ["c:\\sample\\work", "C:/Sample/Work", "C:\\Sample\\Work\\"]) {
    assert.equal((await projectFor(tools, { cwd, spare: "C:\\spare" })).id, "p0");
  }
});

test("a new folder is added through the running engine", async t => {
  const cwd = sample(t);
  const tools = engine([]);
  assert.equal((await projectFor(tools, { cwd, spare: folder("spare") })).workspaceRoot, cwd);
  assert.equal(tools.created.length, 1);
});

test("a folder that another chat just added is used", async t => {
  const cwd = sample(t);
  const tools = engine([], (workspaceRoot, projects) => {
    projects.push({ id: "theirs", workspaceRoot });
    throw new Error("already exists");
  });
  assert.equal((await projectFor(tools, { cwd, spare: folder("spare") })).id, "theirs");
});

test("a folder that is not on this computer leaves the chat open in the spare one", async t => {
  const refuse = () => { throw new Error("refused"); };
  const tools = engine([folder("spare")], refuse);
  assert.equal((await projectFor(tools, { cwd: folder("not-on-this-computer"), spare: folder("spare") })).id, "p0");
  await assert.rejects(projectFor(tools, { cwd: sample(t), spare: folder("spare") }), /refused/);
});
