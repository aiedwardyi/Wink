import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { launchBrowser } from "../chat/browser.ts";
import { botId, threadId } from "../chat/chat.ts";
import { createConnection } from "../chat/connect.ts";
import { mountInner } from "../inner/mount.ts";
import { bindLive } from "../live/bind.mjs";
import { contextMessage, createContext } from "../live/context.mjs";
import { hostCatalog } from "../live/host-catalog.mjs";
import { selectModel } from "../live/models.mjs";
import { openT3 } from "../runtime.mjs";
import { startServer } from "../runtime/host.mjs";
import { scratch } from "../runtime/release.mjs";
import { verifyDistribution } from "../runtime/distribution.mjs";
import { stageHost } from "../setup/stage.mjs";
import { withShared } from "./shared.ts";

async function setup(root, provider) {
  const browser = await launchBrowser("preview");
  let server;
  try {
    const context = await browser.newContext({ serviceWorkers: "block", permissions: [], acceptDownloads: false });
    const page = await context.newPage();
    const { binaryPath, sha256, model } = provider;
    server = await stageHost({ root, page, binaryPath, sha256, model });
    return server;
  } finally {
    try { await browser.close(); } catch (error) {
      await server?.close();
      throw error;
    }
  }
}

// Only Node can select the host. Each invocation owns a new profile and two private threads.
/**
 * @param {{source: 'scripted' | 'staged', provider?: {binaryPath:string, sha256:string, model:string},
 *   mode?: 'preview' | 'preview-check', drive: (pages: {wink: import('playwright').Page,
 *   page: import('playwright').Page}) => Promise<void>, audit?: (event:string) => void,
 *   inspect?: (frame:string) => void, afterClose?: (root:string) => void,
 *   inspectFixture?: (root:string) => void}} options
 */
export async function withConnected({ source, provider, mode, drive, audit, inspect, afterClose, inspectFixture }) {
  const staged = source === "staged";
  if ((inspectFixture && (staged || mode !== undefined)) || typeof drive !== "function" || (mode !== undefined && !["preview", "preview-check"].includes(mode)) ||
      (staged ? mode !== "preview" || !provider?.binaryPath || !provider.sha256 || !provider.model
        : source !== "scripted" || provider !== undefined)) throw new Error("Invalid trial mode");
  await verifyDistribution();
  const roots = [];
  async function fresh(prefix) {
    if (await realpath(scratch) !== scratch) throw new Error("Unexpected trial directory");
    const path = await mkdtemp(join(scratch, prefix));
    roots.push(path);
    return path;
  }
  let server, binding, connection, runtime;
  try {
    const root = await fresh(staged ? "t3-live-" : "t3-scripted-");
    server = staged ? await setup(root, provider) : await startServer(root, { browser: true });
    const instances = await hostCatalog(server);
    const [profile] = instances;
    const selection = selectModel(instances, { instanceId: profile.instanceId,
      model: staged ? provider.model : profile.models.default });
    binding = bindLive({ root: await fresh("t3-registry-"), instances });
    const ownerId = randomUUID();
    const pages = new Map();
    const session = { sessionId: randomUUID(), ownerId, actorId: ownerId };
    const allowed = scope => scope.ownerId === ownerId && scope.actorId === ownerId && scope.botId === botId &&
      !("groupId" in scope) && (scope.threadId === threadId || (runtime?.inner && scope.threadId === runtime.inner.threadId));
    const sources = {
      loadMembership: scope => ({ ...scope, allowed: Boolean(allowed(scope)) }),
      loadBot: scope => allowed(scope) && ({ id: botId, ownerId, name: "Wink", title: "Project teacher" }),
      loadMemory: scope => allowed(scope) && [{ ...scope, text: "This is an isolated sample for " +
        (scope.threadId === threadId ? "the control." : "the trial.") }],
    };
    const prepare = createContext(sources);
    let started = false;
    connection = createConnection({
      ...sources, instances, selection, session, root: await fresh("t3-drafts-"),
      clientIdForPage: id => pages.get(id),
      command: (payload, scope) => runtime.approve(payload, scope),
      async openRuntime({ browser, onEvent, live }) {
        runtime = await openT3({ root, browser, onEvent,
          live: { ...binding, ...live, provider: selection, startServer(path, options) {
            if (started || path !== root || options.browser !== true || options.provider !== selection) {
              throw new Error("Unassigned trial host");
            }
            started = true;
            return server;
          } },
        });
        return runtime;
      },
    });
    await withShared({
      mountInner, mode, drive, audit, inspect, openRuntime: connection.openRuntime,
      chatOptions: { ...connection.chatOptions, sidebar: true, registerPage(id) {
        if (pages.has(id)) throw new Error("Duplicate trial client");
        pages.set(id, randomUUID());
        return () => pages.delete(id);
      } },
      async prepareNative(id, text) {
        if (id !== runtime.inner.threadId || id === threadId) throw new Error("Unassigned native chat");
        return contextMessage(await prepare({ ...session, botId, threadId: id, text }));
      },
    });
    inspectFixture?.(root);
  } finally {
    try { await connection?.close(); } finally {
      try { binding?.close(); } finally {
        try { await server?.close(); } finally {
          for (const path of roots.reverse()) {
            if (dirname(path) !== scratch || await realpath(path) !== path || (await lstat(path)).isSymbolicLink()) {
              throw new Error("Refusing to remove changed workspace");
            }
            await rm(path, { recursive: true, force: true });
            afterClose?.(path);
          }
        }
      }
    }
  }
}
