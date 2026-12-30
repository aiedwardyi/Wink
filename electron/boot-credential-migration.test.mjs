// The packaged boot moves plaintext secrets out of config.json and into
// credentials.bin. Both halves have to happen, in that order: v1.0.1 shipped a
// launch that rewrote config.json without ever writing the encrypted copy,
// which destroyed the user's xAI key and the Composio installation identity
// with no error and no way back. These drive the real main.mjs functions in
// the order app.whenReady() calls them, against a fake safeStorage.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTestData, testHome } from "../server/testing/test-home.ts";

const XAI_SECRET = "xai-plaintext-secret";
const COMPOSIO_SECRET = "ak_plaintext_installation_identity";

const h = vi.hoisted(() => ({ home: "", encryptionAvailable: true, writes: [], packaged: true, handlers: new Map(), saveCard: null, cleanupWorkers: [] }));

// Each main.mjs import starts a pane-cleanup worker thread that writes into the temp home.
vi.mock("./pane-cleanup.mjs", async (original) => {
  const module = await original();
  return { ...module, createPaneCleanupWorker: (options) => {
    const worker = module.createPaneCleanupWorker(options);
    h.cleanupWorkers.push(worker);
    return worker;
  } };
});

vi.mock("./terminal-mailbox.mjs", async (original) => ({ ...await original(), scriptsBlocked: async () => false }));

vi.mock("./terminal-bridge.mjs", async (original) => {
  const module = await original();
  return { ...module, createTerminalBridge: (options) => {
    h.saveCard = options.saveCredential;
    return module.createTerminalBridge(options);
  } };
});

// speech.mjs resolves its packaged helper bundle from this at import time.
process.resourcesPath ??= path.join(os.tmpdir(), "orbit-boot-credentials-resources");

vi.mock("electron", () => {
  const auto = () =>
    new Proxy(function () {}, {
      get: (_t, key) => (key === "then" ? undefined : auto()),
      apply: () => auto(),
      construct: () => auto(),
    });
  // Only the members whose RETURN value main.mjs acts on are pinned here.
  // Everything else falls through to a no-op, because the module-scope calls
  // are platform-gated (linux takes disableHardwareAcceleration and
  // setDesktopName, win32 takes setAppUserModelId) and an enumerated stub
  // turns whichever branch this runner does not take into a red CI job.
  const app = new Proxy(
    {
      get isPackaged() { return h.packaged; },
      // slog() swallows its own failures, and an ENOTDIR log path keeps it
      // from holding a write stream open in a temp dir each test deletes.
      getPath: (name) => (name === "logs" ? path.join(configPath(), "logs") : path.join(h.home, name)),
      getVersion: () => "1.0.2",
      getName: () => "Orbit",
      getAppPath: () => h.home,
      getLocale: () => "en-US",
      whenReady: () => new Promise(() => {}),
      // false here exits the process instead of failing the test
      requestSingleInstanceLock: () => true,
      setAsDefaultProtocolClient: () => true,
    },
    { get: (target, key) => (key in target ? target[key] : auto()) },
  );
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => h.encryptionAvailable,
    // Reversible stand-in for the OS keychain. The snapshot is the point of
    // the whole file: config.json must still hold the plaintext at the moment
    // the encrypted copy is written.
    encryptStringAsync: async (plain) => {
      h.writes.push({ document: JSON.parse(plain), config: fs.readFileSync(configPath(), "utf8") });
      return Buffer.from(plain, "utf8");
    },
    decryptStringAsync: async (buffer) => Buffer.from(buffer).toString("utf8"),
  };
  const BrowserWindow = Object.assign(function () {}, {
    getAllWindows: () => [],
    fromWebContents: () => null,
  });
  const stub = { app, safeStorage, BrowserWindow };
  for (const name of [
    "Notification", "WebContentsView", "clipboard", "desktopCapturer", "dialog", "ipcMain",
    "Menu", "nativeImage", "nativeTheme", "powerMonitor", "powerSaveBlocker", "protocol", "screen", "session", "shell",
    "utilityProcess",
  ]) {
    stub[name] = auto();
  }
  stub.ipcMain = new Proxy({ handle: (name, handler) => h.handlers.set(name, handler) }, { get: (target, key) => key in target ? target[key] : auto() });
  stub.default = stub;
  return stub;
});

const configPath = () => path.join(h.home, "data", "config.json");
const credentialsPath = () => path.join(h.home, "userData", "credentials.bin");
const readConfig = () => JSON.parse(fs.readFileSync(configPath(), "utf8"));
const readCredentials = () => JSON.parse(fs.readFileSync(credentialsPath(), "utf8"));

/** main.mjs as app.whenReady() reaches it: read credentials.bin, open the
 * document, then run both migrations after the window is revealed. */
async function bootPackagedCredentials(stored = {}) {
  vi.resetModules();
  const main = await import("./main.mjs");
  // The migrations mutate the live document in place; snapshot what the child
  // env fork would have seen before they run.
  const document = structuredClone(main.openSecureCredentialDocument(stored));
  await main.secureComposioConfig();
  await main.secureWorkspaceConfig();
  return { main, document };
}

describe("packaged boot credential migration", () => {
  let previousDataDir;
  const removedHomes = [];
  const started = [];

  beforeAll(() => {
    for (const name of ["exec", "execFile", "spawn"]) {
      const start = childProcess[name];
      childProcess[name] = (...args) => { started.push(args[0]); return start(...args); };
    }
    syncBuiltinESMExports();
  });

  beforeEach(() => {
    h.home = fs.mkdtempSync(path.join(testHome(), "orbit-boot-credentials-"));
    h.encryptionAvailable = true;
    h.packaged = true;
    h.writes = [];
    fs.mkdirSync(path.join(h.home, "data"), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ xai: { key: XAI_SECRET }, composio: { apiKey: COMPOSIO_SECRET } }, null, 2),
    );
    previousDataDir = process.env.OMB_DATA_DIR;
    process.env.OMB_DATA_DIR = path.join(h.home, "data");
  });

  afterEach(async () => {
    if (previousDataDir === undefined) delete process.env.OMB_DATA_DIR;
    else process.env.OMB_DATA_DIR = previousDataDir;
    await Promise.all(h.cleanupWorkers.splice(0).map((worker) => worker.dispose()));
    removeTestData(h.home);
    removedHomes.push(h.home);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // a writer still running after cleanup recreates the home, and on Windows fails rmSync with ENOTEMPTY
  afterAll(() => {
    expect(started, "a program main.mjs starts writes into the temp home after its cleanup: answer for it with a vi.mock above").toEqual([]);
    expect(removedHomes.filter((home) => fs.existsSync(home))).toEqual([]);
  });

  it("encrypts the xai and composio keys before config.json loses them", async () => {
    const { document } = await bootPackagedCredentials();

    expect(readCredentials()).toMatchObject({
      xaiApiKey: XAI_SECRET,
      composioApiKey: COMPOSIO_SECRET,
    });
    const config = readConfig();
    expect(config.xai).not.toHaveProperty("key");
    expect(config.composio.apiKey).toBe("");

    // The plaintext belongs to the child env, never to the document the
    // migrations compare config.json against — absorbing it there is what made
    // both writes look unnecessary.
    expect(document).not.toHaveProperty("xaiApiKey");
    expect(document).not.toHaveProperty("composioApiKey");

    // Each secret was still readable in config.json at the moment its
    // encrypted copy was written, so no launch can lose the only copy.
    expect(h.writes.find((w) => w.document.xaiApiKey === XAI_SECRET)?.config).toContain(XAI_SECRET);
    expect(h.writes.find((w) => w.document.composioApiKey === COMPOSIO_SECRET)?.config).toContain(
      COMPOSIO_SECRET,
    );
  });

  it("has every saved key on the drive before the new file takes the old one's place", async () => {
    const steps = [];
    const [sync, rename] = [fs.fsyncSync, fs.renameSync];
    vi.spyOn(fs, "fsyncSync").mockImplementation((handle) => {
      sync(handle);
      steps.push(["flush", fs.fstatSync(handle).ino]);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === credentialsPath()) steps.push(["replace", fs.statSync(from).ino, JSON.parse(fs.readFileSync(from, "utf8"))]);
      rename(from, to);
    });
    try {
      await bootPackagedCredentials();
    } finally {
      vi.restoreAllMocks();
    }

    const replaced = steps.flatMap(([step], at) => (step === "replace" ? [at] : []));
    expect(replaced.length).toBeGreaterThan(0);
    for (const at of replaced) expect(steps[at - 1]).toEqual(["flush", steps[at][1]]);
    expect(steps[replaced.at(-1)][2]).toEqual(readCredentials());
    expect(fs.readdirSync(path.dirname(credentialsPath())).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(credentialsPath()).mode & 0o777).toBe(0o600);
  });

  it("leaves the plaintext for the next launch when the store cannot be written", async () => {
    h.encryptionAvailable = false;

    await bootPackagedCredentials();

    expect(fs.existsSync(credentialsPath())).toBe(false);
    expect(readConfig()).toEqual({ xai: { key: XAI_SECRET }, composio: { apiKey: COMPOSIO_SECRET } });
  });

  it("does not rewrite a stored secret that config.json no longer carries", async () => {
    fs.writeFileSync(configPath(), JSON.stringify({ xai: {}, composio: { apiKey: "" } }, null, 2));

    const { document } = await bootPackagedCredentials({ xaiApiKey: XAI_SECRET });

    expect(document).toEqual({ xaiApiKey: XAI_SECRET });
    expect(fs.existsSync(credentialsPath())).toBe(false);
  });

  it.each(["save", "replace", "remove"])("keeps the last dev %s in config across restart without encrypted hydration", async (action) => {
    h.packaged = false;
    h.encryptionAvailable = false;
    vi.stubEnv("OMB_COMMS_TOKEN", "test-dev-token");
    vi.stubEnv("OMB_PORT", "18999");
    vi.stubEnv("XAI_API_KEY", undefined);
    vi.resetModules();
    const { saveConfig, loadConfig } = await import("../server/config.ts");
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      expect(url).toBe("http://127.0.0.1:18999/api/config");
      saveConfig(JSON.parse(init.body));
      return new Response("{}");
    }));
    const main = await import("./main.mjs");
    const stale = { xaiApiKey: "stale-encrypted-key", boxToken: "expired-provider-token" };
    main.openSecureCredentialDocument(stale);
    await h.saveCard("xaiApiKey", XAI_SECRET);
    expect(readConfig().xai.key === XAI_SECRET).toBe(true);
    const value = action === "remove" ? "" : action === "replace" ? "replacement-key" : XAI_SECRET;
    await h.handlers.get("credential:set")({}, "xaiApiKey", value);
    vi.resetModules();
    const restarted = await import("./main.mjs");
    restarted.openSecureCredentialDocument(stale);
    expect(restarted.syncDevCredentials).toBeUndefined();
    expect(loadConfig().xai.key === value).toBe(true);
    expect(readConfig().xai.key === value).toBe(true);
    expect(h.writes).toEqual([]);
  });
});
