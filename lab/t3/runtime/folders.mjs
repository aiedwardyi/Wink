import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

// Windows folders match in any case and with either slash. The engine keeps the first spelling it was given.
const spelling = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

async function find(tools, matches) {
  let cursor;
  do {
    const page = await tools.call("t3_project_list", { limit: 100, ...(cursor && { cursor }) });
    const project = page.projects.find(matches);
    if (project) return project;
    cursor = page.nextCursor;
  } while (cursor);
}

const inFolder = (tools, folder) => find(tools, project => spelling(project.workspaceRoot) === spelling(folder));

/** Adds a folder through the running engine, so no other program has to start. */
async function add({ origin, token }, folder) {
  const response = await fetch(origin + "/api/projects/mutate", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    redirect: "error", signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ type: "project.create", commandId: randomUUID(), projectId: randomUUID(),
      title: basename(folder) || folder, workspaceRoot: folder }),
  });
  if (!response.ok) throw new Error("T3 refused the folder with HTTP " + response.status);
  return response.json();
}

/**
 * The project of a chat's folder. With a `spare` folder the project is added when it is new,
 * and a folder that is not on this computer leaves the chat in the spare one.
 */
export async function projectFor(tools, server, known) {
  const { cwd, spare } = server;
  if (known) return find(tools, project => project.id === known);
  const project = await inFolder(tools, cwd);
  if (project || !spare) return project;
  try {
    return await add(server, cwd);
  } catch (error) {
    // The engine refuses a folder that another chat added in the meantime. That project is the one to use.
    const added = await inFolder(tools, cwd);
    if (added) return added;
    const folder = await stat(cwd).catch(() => undefined);
    if (!folder?.isDirectory()) return inFolder(tools, spare);
    throw error;
  }
}
