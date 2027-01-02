import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyCredentialAllowlist,
  DATA_DIR,
  instanceConfigs,
  isValidSshAlias,
  loadConfig,
  localVmMaxInstances,
  localVmMode,
  parseConfigPatch,
  parseStoredConfig,
  customKeyStorageError,
  PROVIDER_CREDENTIAL_ENV,
  roomTurnTimeoutMinutes,
  saveConfig,
  showToolCallsEnabled,
  memoryNotesEnabled,
  sweepLegacyOpencodeKey,
  syncCredentialEnv,
  vpsSshAlias,
  WORKSPACE_CREDENTIAL_ENV,
  type AppConfig,
} from "./config.ts";
import { geminiKeyAccepted, savedKeyChatAuth } from "./gemini-key-mode.ts";
import { removeTestData } from "./testing/test-home.ts";

describe("configuration boundaries", () => {
  it("documents both default-on product switches", () => {
    const comment = readFileSync("server/config.ts", "utf8").match(/\/\*\* Product switches\.[^\n]+/)?.[0];
    expect(comment).toContain("memoryNotes");
    expect(comment).toContain("liveVerifyAuto");
  });

  it("keeps the automatic verification opt-out across feature updates", () => {
    expect(parseStoredConfig({}).features?.liveVerifyAuto).toBeUndefined();
    saveConfig(parseConfigPatch({ features: { liveVerifyAuto: false } }));
    saveConfig(parseConfigPatch({ features: { showToolCalls: false } }));
    expect(loadConfig().features?.liveVerifyAuto).toBe(false);
    expect(() => parseConfigPatch({ features: { liveVerifyAuto: "yes" } })).toThrow("features.liveVerifyAuto");
  });

  it("keeps the call voice across other updates, maps old picks, drops a retired voice and an old call language", () => {
    saveConfig(parseConfigPatch({ liveCall: { voice: "Alnilam" } }));
    saveConfig(parseConfigPatch({ liveCall: { language: "ko" } }));
    expect(loadConfig().liveCall).toEqual({ voice: "Alnilam" });
    expect(["Kore", "Aoede", "Charon", "Achird"].map((voice) => parseStoredConfig({ liveCall: { voice } }).liveCall)).toEqual([{ voice: "Aoede" }, { voice: "Aoede" }, { voice: "Alnilam" }, { voice: "Alnilam" }]);
    expect(parseStoredConfig({ liveCall: { voice: "Nova", language: "ko" } }).liveCall).toEqual({});
  });

  it("keeps who answers calls beside the voice, and drops an unknown pick", () => {
    saveConfig(parseConfigPatch({ liveCall: { voice: "Alnilam" } }));
    saveConfig(parseConfigPatch({ liveCall: { answer: "bot" } }));
    expect(loadConfig().liveCall).toEqual({ voice: "Alnilam", answer: "bot" });
    saveConfig(parseConfigPatch({ liveCall: { answer: "gemini" } }));
    expect(loadConfig().liveCall).toEqual({ voice: "Alnilam", answer: "gemini" });
    expect(parseStoredConfig({ liveCall: { answer: "robot" } }).liveCall?.answer).toBeUndefined();
  });

  it("drops retired browser settings on read and patch", () => {
    const legacy = {
      browserProfiles: [{ id: "work", name: "Work" }],
      features: { browser: true, modelDial: true },
    };
    const expected = { features: { modelDial: true } };
    expect(parseStoredConfig(legacy)).toEqual(expected);
    expect(parseConfigPatch(legacy)).toEqual(expected);
  });

  it("tool detail accepts the per-PC opt-in and keeps it across other feature updates", () => {
    const patch = parseConfigPatch({ features: { toolDetailCapture: true } });
    expect(patch).toEqual({ features: { toolDetailCapture: true } });
    expect(parseStoredConfig(patch).features?.toolDetailCapture).toBe(true);
    saveConfig(patch);
    saveConfig(parseConfigPatch({ features: { showToolCalls: false } }));
    expect(loadConfig().features?.toolDetailCapture).toBe(true);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")).features).toMatchObject({ toolDetailCapture: true, showToolCalls: false });
  });

  it("keeps the profile picture when the name is saved and accepts only a stored image", () => {
    saveConfig(parseConfigPatch({ profile: { avatarUrl: "/api/attachments/ada.png" } }));
    saveConfig(parseConfigPatch({ profile: { name: "Ada" } }));
    expect(loadConfig().profile).toMatchObject({ name: "Ada", avatarUrl: "/api/attachments/ada.png" });
    expect(() => parseConfigPatch({ profile: { avatarUrl: "https://lh3.googleusercontent.com/a/photo" } })).toThrow("profile.avatarUrl");
  });

  it("removes the profile photo with a marker that a new photo clears", () => {
    rmSync(join(DATA_DIR, "config.json"), { force: true });
    saveConfig(parseConfigPatch({ profile: { name: "Ada", avatarUrl: "/api/attachments/ada.png" } }));
    saveConfig(parseConfigPatch({ profile: { avatarUrl: "" } }));
    const file = () => JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")).profile;
    expect(file()).toEqual({ name: "Ada", avatarCleared: true });
    expect(loadConfig().profile).toEqual({ name: "Ada", avatarCleared: true });
    saveConfig(parseConfigPatch({ profile: { avatarUrl: "/api/attachments/new.png" } }));
    expect(file()).toEqual({ name: "Ada", avatarUrl: "/api/attachments/new.png" });
    expect(parseConfigPatch({ profile: { avatarCleared: false, nameCleared: false } })).toEqual({ profile: {} });
  });

  it("sets a damaged config.json aside before a save writes over it", () => {
    const path = join(DATA_DIR, "config.json");
    rmSync(path, { force: true });
    saveConfig(parseConfigPatch({ profile: { name: "Ada" } }));
    const damaged = `${readFileSync(path, "utf8")}}`;
    writeFileSync(path, damaged);
    saveConfig(parseConfigPatch({ features: { showToolCalls: false } }));
    const kept = readdirSync(DATA_DIR).filter((name) => /^config\.bad-\d+\.json$/.test(name));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(DATA_DIR, kept[0]!), "utf8")).toBe(damaged);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ features: { showToolCalls: false } });
    rmSync(join(DATA_DIR, kept[0]!));
  });

  it("one bad value hides only itself, and a save keeps a copy of it", () => {
    const path = join(DATA_DIR, "config.json");
    const good = { profile: { name: "Ada" }, features: { showToolCalls: true }, instances: { claude: { driver: "claudeAgent" } }, later: 1 };
    const damaged = JSON.stringify({ ...good, rooms: { turnTimeoutMinutes: 0 }, tts: { voice: "v", provider: "gone" }, instances: { ...good.instances, codex: { driver: 42 } } });
    writeFileSync(path, damaged);
    expect(loadConfig()).toMatchObject({ profile: good.profile, features: good.features, tts: { voice: "v" } });
    expect(loadConfig().instances).toEqual(good.instances);
    expect(loadConfig().rooms).toBeUndefined();
    saveConfig(parseConfigPatch({ features: { showToolCalls: false } }));
    saveConfig(parseConfigPatch({ features: { memoryNotes: true } }));
    const kept = readdirSync(DATA_DIR).filter((name) => /^config\.bad-\d+\.json$/.test(name));
    expect(kept.map((name) => readFileSync(join(DATA_DIR, name), "utf8"))).toEqual([damaged]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...good, tts: { voice: "v" }, features: { showToolCalls: false, memoryNotes: true } });
    expect(() => parseConfigPatch({ rooms: { turnTimeoutMinutes: 0 } })).toThrow("rooms.turnTimeoutMinutes");
    for (const name of kept) rmSync(join(DATA_DIR, name));
  });

  it("marks a cleared name so sign-in does not fill it back, and a new name clears the mark", () => {
    rmSync(join(DATA_DIR, "config.json"), { force: true });
    saveConfig(parseConfigPatch({ profile: { name: "Ada" } }));
    saveConfig(parseConfigPatch({ profile: { name: "  " } }));
    expect(loadConfig().profile).toMatchObject({ name: "  ", nameCleared: true });
    saveConfig(parseConfigPatch({ profile: { name: "Countess" } }));
    expect(loadConfig().profile).toEqual({ name: "Countess" });
  });

  it("parses a config saved before the cleared markers, and one with them", () => {
    expect(parseStoredConfig({ profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" } })).toEqual({
      profile: { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" },
    });
    expect(parseStoredConfig({ profile: { name: "", avatarCleared: true, nameCleared: true } }).profile).toMatchObject({ name: "" });
  });

  it("tool detail rejects a malformed capture flag", () => {
    expect(() => parseConfigPatch({ features: { toolDetailCapture: "yes" } })).toThrow("features.toolDetailCapture");
  });

  it("keeps supported stored settings and drops unrelated top-level data", () => {
    expect(
      parseStoredConfig({
        profile: { name: "Ada", email: "ada@example.com" },
        instances: { claude: { driver: "claudeAgent", config: { cli: "/opt/claude" } } },
        unrelated: { secret: "not part of the config contract" },
      }),
    ).toEqual({
      profile: { name: "Ada", email: "ada@example.com" },
      instances: { claude: { driver: "claudeAgent", config: { cli: "/opt/claude" } } },
    });
  });

  it("keeps the phone relay section in the file but out of API patches", () => {
    const phoneRelay = {
      base: "wink.test",
      enabled: true,
      acmeDirectories: ["https://ca.example/directory"],
      acmeAccounts: { "https://ca.example/directory": { eab: { kid: "kid-1", hmacKey: "hmac" }, contact: ["mailto:ops@example.com"] } },
    };
    expect(parseStoredConfig({ phoneRelay })).toEqual({ phoneRelay });
    expect(parseConfigPatch({ phoneRelay: { base: "evil.example", enabled: true } })).toEqual({});
  });

  it("drops a malformed phone relay section without losing the rest", () => {
    expect(parseStoredConfig({ profile: { name: "Ada" }, phoneRelay: { base: 42, enabled: "yes" } })).toEqual({ profile: { name: "Ada" } });
  });

  it("saves the phone relay toggle without touching its private settings", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const path = join(DATA_DIR, "config.json");
    writeFileSync(path, JSON.stringify({ phoneRelay: { base: "wink.test", acmeAccounts: { "https://ca.example/d": { contact: ["mailto:a@b.c"] } } } }));
    try {
      saveConfig({ phoneRelay: { enabled: true } });
      expect(JSON.parse(readFileSync(path, "utf8")).phoneRelay).toEqual({
        base: "wink.test",
        enabled: true,
        acmeAccounts: { "https://ca.example/d": { contact: ["mailto:a@b.c"] } },
      });
      expect(loadConfig().phoneRelay?.enabled).toBe(true);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("rejects malformed stored instances and API patches", () => {
    expect(() => parseStoredConfig({ instances: { claude: { driver: 42 } } })).toThrow("instances.claude.driver");
    expect(() => parseConfigPatch({ gemini: { apiKey: 42 } })).toThrow("gemini.apiKey");
    expect(() => parseConfigPatch({ profile: [] })).toThrow("profile");
  });

  it("accepts only a simple VPS SSH config alias and exposes no credentials", () => {
    expect(isValidSshAlias("production-vps")).toBe(true);
    expect(isValidSshAlias("prod; reboot")).toBe(false);
    expect(() => parseConfigPatch({ vps: { sshAlias: "prod; reboot" } })).toThrow("vps.sshAlias");
    expect(parseConfigPatch({ vps: { sshAlias: "production-vps" } })).toEqual({
      vps: { sshAlias: "production-vps" },
    });
    expect(vpsSshAlias({ vps: { sshAlias: "production-vps" } })).toBe("production-vps");
    expect(vpsSshAlias({ vps: { sshAlias: "-bad" } })).toBeNull();
  });

  it("accepts a persisted global room turn timeout and defaults to a full day", () => {
    expect(parseStoredConfig({ rooms: { turnTimeoutMinutes: 20 } })).toEqual({
      rooms: { turnTimeoutMinutes: 20 },
    });
    expect(roomTurnTimeoutMinutes({ rooms: { turnTimeoutMinutes: 20 } })).toBe(20);
    expect(roomTurnTimeoutMinutes({})).toBe(1_440);
  });

  it.each([0, 1.5, 1441, "20", null])(
    "rejects an invalid room turn timeout: %j",
    (turnTimeoutMinutes) => {
      expect(() => parseConfigPatch({ rooms: { turnTimeoutMinutes } })).toThrow(
        "rooms.turnTimeoutMinutes",
      );
    },
  );

  it("preserves shared Local VM behavior by default and accepts bounded per-bot mode", () => {
    expect(localVmMode({})).toBe("shared");
    expect(localVmMaxInstances({})).toBe(2);
    expect(parseConfigPatch({ localVm: { mode: "per-bot", maxInstances: 4 } })).toEqual({
      localVm: { mode: "per-bot", maxInstances: 4 },
    });
    expect(localVmMode({ localVm: { mode: "per-bot" } })).toBe("per-bot");
    expect(localVmMaxInstances({ localVm: { maxInstances: 3 } })).toBe(3);
  });

  it("keeps auto notes on by default and saves the switch per PC", () => {
    expect(memoryNotesEnabled({})).toBe(true);
    expect(memoryNotesEnabled(loadConfig())).toBe(true);
    saveConfig(parseConfigPatch({ features: { detailedReplies: true } }));
    saveConfig(parseConfigPatch({ features: { memoryNotes: false } }));
    expect(memoryNotesEnabled(loadConfig())).toBe(false);
    expect(loadConfig().features?.detailedReplies).toBe(true);
    saveConfig(parseConfigPatch({ features: { memoryNotes: true } }));
    expect(memoryNotesEnabled(loadConfig())).toBe(true);
    expect(() => parseConfigPatch({ features: { memoryNotes: "off" } })).toThrow("features.memoryNotes");
  });

  it("lets a bot's own auto notes switch beat the global one", () => {
    const off = { features: { memoryNotes: false } };
    expect(memoryNotesEnabled(off, null)).toBe(false);
    expect(memoryNotesEnabled(off, {})).toBe(false);
    expect(memoryNotesEnabled(off, { memoryNotes: true })).toBe(true);
    expect(memoryNotesEnabled({}, { memoryNotes: false })).toBe(false);
  });

  it("keeps tool-call chips off by default and accepts an explicit opt-in", () => {
    expect(showToolCallsEnabled({})).toBe(false);
    expect(showToolCallsEnabled(loadConfig())).toBe(false);
    expect(parseConfigPatch({ features: { showToolCalls: true } })).toEqual({
      features: { showToolCalls: true },
    });
    expect(showToolCallsEnabled({ features: { showToolCalls: true } })).toBe(true);
  });

  it.each([5, 64])("accepts a per-bot VM limit of %j", (maxInstances) => {
    expect(parseConfigPatch({ localVm: { maxInstances } })).toEqual({ localVm: { maxInstances } });
  });

  it.each([0, 1.5, "2", null])("rejects an invalid per-bot VM limit: %j", (maxInstances) => {
    expect(() => parseConfigPatch({ localVm: { maxInstances } })).toThrow("localVm.maxInstances");
  });

  it.each(["one-per-bot", "windows", 1, null])("rejects an invalid Local VM mode: %j", (mode) => {
    expect(() => parseConfigPatch({ localVm: { mode } })).toThrow("localVm.mode");
  });
});

describe("default fleet", () => {
  it("puts claude first, since it's every user's main engine", () => {
    const map = instanceConfigs({});
    expect(Object.keys(map)[0]).toBe("claude");
  });

  it("seeds only the kept engines", () => {
    const map = instanceConfigs({});
    expect(Object.entries(map).map(([id, entry]) => [id, entry.driver])).toEqual([
      ["claude", "claudeAgent"],
      ["codex", "codex"],
      ["grok", "grokAgent"],
      ["antigravity", "antigravityAgent"],
      ["muse", "museAgent"],
      ["computer", "boxAgent"],
      ["glimmer", "glimmerAgent"],
    ]);
  });

  it("ships Meta Muse in the default fleet", () => {
    const map = instanceConfigs({});
    expect(map.muse).toEqual({ driver: "museAgent", environment: {} });
    expect(map.opencodeGo).toBeUndefined();
  });

  it("adds only missing kept engines onto an existing product fleet", () => {
    const map = instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } });
    expect(Object.keys(map)).toEqual(["claude", "muse", "glimmer"]);
  });

  it("does not expand a one-off shadow fleet", () => {
    const map = instanceConfigs({ instances: { ghost: { driver: "not-a-real-driver" } } });
    expect(Object.keys(map)).toEqual(["ghost"]);
  });
});

describe("stored instance configuration", () => {
  it("keeps every raw retired and foreign entry through load and save", () => {
    const raw = {
      grokApi: { driver: "grok", displayName: "Grok API" },
      gemini: { driver: "geminiAgent", enabled: false },
      kimi: { driver: "kimiAgent" },
      droid: { driver: "droidAgent" },
      cursor: { driver: "cursorAgent", config: { cli: "/opt/cursor-agent" } },
      qwen: { driver: "qwenAgent" },
      hermes: { driver: "hermesAgent" },
      openaiCompat: { driver: "openai-compat" },
      pi: { driver: "piAgent" },
      minimax: { driver: "minimax", environment: { MY_FLAG: "1" } },
      opencodeGo: { driver: "opencodeGo" },
      future: { driver: "futureAgent", displayName: "Tomorrow" },
    };
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(
      join(DATA_DIR, "config.json"),
      JSON.stringify({
        openaiCompat: { url: "https://workspace.example.test/v1" },
        instances: { claude: { driver: "claudeAgent" }, ...raw },
      }),
    );
    saveConfig({ instances: loadConfig().instances });
    const { claude, ...rest } = loadConfig().instances!;
    expect(claude).toEqual({ driver: "claudeAgent" });
    expect(rest).toEqual(raw);
  });
});

describe("Meta Muse fleet", () => {
  it("keeps a legacy OpenCode instance entry without crashing", () => {
    const instances = instanceConfigs({ instances: { opencode: { driver: "opencodeGo" } } });
    expect(instances.opencode.driver).toBe("opencodeGo");
  });
});

describe("legacy OpenCode key sweep", () => {
  const writeConfig = (dir: string, raw: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), raw);
  };

  it("drops the opencodeGo section from the stored file and keeps everything else", () => {
    const dir = join(DATA_DIR, "..", `omb-sweep-${process.pid}`);
    writeConfig(dir, JSON.stringify({ gemini: { apiKey: "kept" }, opencodeGo: { apiKey: "legacy-secret" } }));
    try {
      expect(sweepLegacyOpencodeKey(dir)).toBe("swept");
      expect(parseStoredConfig(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")))).toEqual({ gemini: { apiKey: "kept" } });
    } finally {
      removeTestData(dir);
    }
  });

  it("leaves files without the legacy section alone", () => {
    const dir = join(DATA_DIR, "..", `omb-sweep-clean-${process.pid}`);
    const raw = JSON.stringify({ gemini: { apiKey: "kept" } });
    writeConfig(dir, raw);
    try {
      expect(sweepLegacyOpencodeKey(dir)).toBe("absent");
      expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(raw);
    } finally {
      removeTestData(dir);
    }
  });

  it("treats a missing file as nothing to sweep", () => {
    expect(sweepLegacyOpencodeKey(join(DATA_DIR, "..", `omb-sweep-missing-${process.pid}`))).toBe("absent");
  });

  it("reports failure for a corrupt file that may still hold the secret", () => {
    const dir = join(DATA_DIR, "..", `omb-sweep-corrupt-${process.pid}`);
    writeConfig(dir, "{not json");
    try {
      expect(sweepLegacyOpencodeKey(dir)).toBe("failed");
    } finally {
      removeTestData(dir);
    }
  });

  // POSIX non-root only: Windows ignores mode bits, and root bypasses them,
  // so a read-only dir fails the rewrite on neither. The injected-writer
  // test below is the real failure coverage on every OS.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports failure when the section is found but the rewrite does not land", () => {
    const dir = join(DATA_DIR, "..", `omb-sweep-readonly-${process.pid}`);
    const raw = JSON.stringify({ gemini: { apiKey: "kept" }, opencodeGo: { apiKey: "legacy-secret" } });
    writeConfig(dir, raw);
    chmodSync(dir, 0o555);
    try {
      expect(sweepLegacyOpencodeKey(dir)).toBe("failed");
      expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(raw);
    } finally {
      chmodSync(dir, 0o755);
      removeTestData(dir);
    }
  });

  it("reports failure on any platform when the rewrite throws", () => {
    const dir = join(DATA_DIR, "..", `omb-sweep-throw-${process.pid}`);
    const raw = JSON.stringify({ gemini: { apiKey: "kept" }, opencodeGo: { apiKey: "legacy-secret" } });
    writeConfig(dir, raw);
    try {
      expect(
        sweepLegacyOpencodeKey(dir, () => {
          throw new Error("EACCES");
        }),
      ).toBe("failed");
      expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(raw);
    } finally {
      removeTestData(dir);
    }
  });
});

describe("credential env narrowing", () => {
  it("injects each credential only into the driver that consumes it", () => {
    const cfg: AppConfig = {
      xai: { key: "SECRET-XAI" },
      gemini: { apiKey: "SECRET-GEMINI" },
      openaiCompat: { key: "SECRET-COMPAT", url: "https://models.example.test/v1" },
      box: { token: "SECRET-BOX" },
      instances: {
        grokApi: { driver: "grok" },
        gemini: { driver: "geminiAgent" },
        openaiCompat: { driver: "openai-compat" },
        computer: { driver: "boxAgent" },
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
      },
    };
    const instances = instanceConfigs(cfg);
    expect(instances.grokApi.environment).toEqual({});
    expect(instances.gemini.environment).toEqual({});
    expect(instances.openaiCompat.environment).toEqual({});
    expect(instances.computer.environment).toEqual({ BOX_TOKEN: "SECRET-BOX" });
    // engines that bring their own login receive NO workspace credential
    expect(instances.claude.environment).toEqual({});
    expect(instances.codex.environment).toEqual({});
  });

  it("hands no credential to any default-fleet CLI engine except the Computer", () => {
    // the default `grok` instance is the CLI-login grokAgent, so a
    // configured xai key reaches nobody
    const cfg: AppConfig = { xai: { key: "SECRET-XAI" }, box: { token: "SECRET-BOX" } };
    const instances = instanceConfigs(cfg);
    for (const [id, entry] of Object.entries(instances)) {
      if (id === "computer") expect(entry.environment).toEqual({ BOX_TOKEN: "SECRET-BOX" });
      else expect(entry.environment).toEqual({});
    }
  });

  it("keeps a per-instance environment while layering the credential on top", () => {
    const cfg: AppConfig = {
      box: { token: "SECRET-BOX" },
      instances: { computer: { driver: "boxAgent", environment: { MY_FLAG: "1" } } },
    };
    expect(instanceConfigs(cfg).computer.environment).toEqual({ MY_FLAG: "1", BOX_TOKEN: "SECRET-BOX" });
  });
});

describe("credential env preference", () => {
  const VARS = [
    "XAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENAI_COMPAT_API_KEY",
    "OPENAI_COMPAT_URL",
    "OPENAI_COMPAT_MODEL",
    "OPENAI_COMPAT_PROVIDER",
    "BOX_TOKEN",
    "OMB_TTS_KEY",
    "OMB_OPENAI_IMAGE_KEY",
    "OMB_CUSTOM_KEYS",
    "COMPOSIO_API_KEY",
  ] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
    for (const name of VARS) delete process.env[name];
    mkdirSync(DATA_DIR, { recursive: true });
    rmSync(join(DATA_DIR, "config.json"), { force: true });
  });
  afterEach(() => {
    for (const name of VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(join(DATA_DIR, "config.json"), { force: true });
  });

  it("prefers env over the config file for every credential", () => {
    // the desktop shell hands secrets to this process as env (from its
    // OS-encrypted store) and leaves the file without them — env must win
    // even over a leftover plaintext value
    writeFileSync(
      join(DATA_DIR, "config.json"),
      JSON.stringify({
        xai: { key: "file-xai", url: "https://api.example.test/v1" },
        gemini: { apiKey: "file-gemini" },
        box: { token: "file-box" },
        tts: { key: "file-tts", voice: "narrator" },
        imageGen: { key: "file-image" },
      }),
    );
    process.env.XAI_API_KEY = "env-xai";
    process.env.GEMINI_API_KEY = "env-gemini";
    process.env.BOX_TOKEN = "env-box";
    process.env.OMB_TTS_KEY = "env-tts";
    process.env.OMB_OPENAI_IMAGE_KEY = "env-image";
    const cfg = loadConfig();
    expect(cfg.xai).toEqual({ key: "env-xai", url: "https://api.example.test/v1" });
    expect(cfg.gemini).toEqual({ apiKey: "env-gemini" });
    expect(cfg.box).toEqual({ token: "env-box" });
    expect(cfg.tts).toEqual({ key: "env-tts", voice: "narrator" });
    expect(cfg.imageGen).toEqual({ key: "env-image" });
  });

  it("falls back to the config file when the env var is unset (dev mode)", () => {
    writeFileSync(
      join(DATA_DIR, "config.json"),
      JSON.stringify({ xai: { key: "file-xai" }, gemini: { apiKey: "file-gemini" }, tts: { key: "file-tts" }, imageGen: { key: "file-image" } }),
    );
    const cfg = loadConfig();
    expect(cfg.xai?.key).toBe("file-xai");
    expect(cfg.gemini?.apiKey).toBe("file-gemini");
    expect(cfg.tts?.key).toBe("file-tts");
    expect(cfg.imageGen?.key).toBe("file-image");
  });

  it("treats a blanked file field as absent when env supplies the secret", () => {
    // after migration the desktop shell may leave "" behind (a cleared key
    // that was saved mid-session); the env-injected value must still win
    writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ xai: { key: "" } }));
    process.env.XAI_API_KEY = "env-xai";
    expect(loadConfig().xai?.key).toBe("env-xai");
  });

  it("syncCredentialEnv keeps process.env in step with a credential save", () => {
    process.env.XAI_API_KEY = "boot-injected";
    process.env.GEMINI_API_KEY = "boot-injected";
    process.env.BOX_TOKEN = "boot-injected";
    process.env.COMPOSIO_API_KEY = "boot-injected";
    syncCredentialEnv({
      xai: { key: "just-saved" },
      gemini: { apiKey: "gemini-just-saved" },
      composio: { apiKey: "ak_just_saved" },
      box: { token: "" },
      profile: { name: "Ada" },
    });
    // a saved value replaces the boot-time one; a cleared value drops it;
    // untouched sections change nothing
    expect(process.env.XAI_API_KEY).toBe("just-saved");
    expect(process.env.GEMINI_API_KEY).toBe("gemini-just-saved");
    expect(process.env.COMPOSIO_API_KEY).toBe("ak_just_saved");
    expect(process.env.BOX_TOKEN).toBeUndefined();
    expect(process.env.OMB_TTS_KEY).toBeUndefined();
  });

  it("keeps custom keys in env only, replacing by host", () => {
    const acme = (key: string) => ({ name: "Acme", header: "authorization", prefix: "Bearer ", key });
    syncCredentialEnv(parseConfigPatch({ customKeys: { "api.acme.dev": acme("first"), "api.other.dev": acme("other") } }));
    syncCredentialEnv(parseConfigPatch({ customKeys: { "api.acme.dev": acme("second") } }));
    expect(loadConfig().customKeys).toEqual({ "api.acme.dev": acme("second"), "api.other.dev": acme("other") });
    syncCredentialEnv(parseConfigPatch({ customKeys: { "api.other.dev": null } }));
    expect(Object.keys(loadConfig().customKeys ?? {})).toEqual(["api.acme.dev"]);
    expect(() => parseConfigPatch({ customKeys: { "api.acme.dev": { ...acme("k"), header: "cookie" } } })).toThrow();
    expect(() => parseConfigPatch({ customKeys: { localhost: acme("k") } })).toThrow();
    expect(parseStoredConfig({ customKeys: { "api.acme.dev": acme("k") } })).toEqual({});
  });

  it("rejects keys that cannot be sent as a header value", () => {
    const acme = (key: string) => ({ name: "Acme", header: "authorization", prefix: "Bearer ", key });
    for (const key of ["line1\nline2", "a\rb", "a\u0000b", "a\u0001b"]) {
      expect(() => parseConfigPatch({ customKeys: { "api.acme.dev": acme(key) } })).toThrow("control characters");
      expect(() => parseConfigPatch({ xai: { key } })).toThrow("control characters");
      expect(() => parseConfigPatch({ vertex: { key } })).toThrow("control characters");
    }
    expect(parseConfigPatch({ xai: { key: "xai-ok\n" }, customKeys: { "api.acme.dev": acme("ok") } })).toBeTruthy();
  });

  it("refuses custom key changes unless the encrypted desktop store holds them", () => {
    const custom = parseConfigPatch({ customKeys: { "api.acme.dev": null } });
    const preset = parseConfigPatch({ xai: { key: "xai-new" } });
    const local = { host: "127.0.0.1:8787" };
    const phone = { host: "127.0.0.1:8787", "x-openmausbot-companion": "1" };
    const store = "Custom keys need the desktop app's encrypted key store";
    expect(customKeyStorageError(custom, phone, undefined, false)).toBe(store);
    expect(customKeyStorageError(custom, { host: "orbit.tail1234.ts.net" }, "orbit.tail1234.ts.net", false)).toBe(store);
    // the localhost browser and an unpackaged desktop both reach here without the encrypted store
    expect(customKeyStorageError(custom, local, "orbit.tail1234.ts.net", false)).toBe(store);
    expect(customKeyStorageError(custom, local, undefined, true)).toBeUndefined();
    expect(customKeyStorageError(preset, phone, undefined, false)).toBeTruthy();
    expect(customKeyStorageError(custom, local, undefined, false, true)).toBe(store);
    expect(customKeyStorageError(custom, local, undefined, true, true)).toBe(store);
  });

  it("refuses every plaintext credential field in remote config writes, including removals", () => {
    const patches: Record<string, Record<string, string | null>>[] = [
      { xai: { key: "" } }, { gemini: { apiKey: "" } }, { openaiCompat: { key: "" } },
      { composio: { apiKey: "" } }, { box: { token: "" } }, { tts: { key: "" } },
      { imageGen: { key: "" } }, { anthropic: { key: "" } }, { vertex: { key: "" } },
      { customKeys: { "api.acme.dev": null } },
    ];
    for (const input of patches) {
      const patch = parseConfigPatch(input);
      for (const [headers, relay] of [
        [{ host: "127.0.0.1", "x-openmausbot-companion": "1" }, false],
        [{ host: "owner.tail.ts.net" }, false],
        [{ host: "owner.example" }, true],
        [{ host: "127.0.0.1", cookie: "orbit_remote=test-only-session" }, false],
      ] as const) {
        expect(Boolean(customKeyStorageError(patch, headers, "owner.tail.ts.net", false, relay, "cookie" in headers))).toBe(true);
      }
      if (!("customKeys" in input)) {
        expect(customKeyStorageError(patch, { host: "127.0.0.1" }, undefined, false)).toBeUndefined();
      }
      expect(customKeyStorageError(patch, { host: "127.0.0.1" }, undefined, true)).toBeUndefined();
    }
    expect(customKeyStorageError(parseConfigPatch({ tts: { provider: "system" } }), { host: "owner.example" }, undefined, false, true)).toBeUndefined();
  });

  it("syncCredentialEnv keeps model and provider env in step with a save", () => {
    // loadConfig() prefers OPENAI_COMPAT_MODEL/PROVIDER over the file, so a
    // mid-session save must update them like key/url or the boot-injected
    // values shadow the save until relaunch
    process.env.OPENAI_COMPAT_MODEL = "boot-model";
    process.env.OPENAI_COMPAT_PROVIDER = "boot-provider";
    syncCredentialEnv({
      openaiCompat: { model: "vendor/just-saved", provider: "fireworks" },
    });
    expect(process.env.OPENAI_COMPAT_MODEL).toBe("vendor/just-saved");
    expect(process.env.OPENAI_COMPAT_PROVIDER).toBe("fireworks");
  });

  it("syncCredentialEnv clears model and provider env on an empty-string save", () => {
    process.env.OPENAI_COMPAT_MODEL = "boot-model";
    process.env.OPENAI_COMPAT_PROVIDER = "boot-provider";
    syncCredentialEnv({ openaiCompat: { model: "", provider: "" } });
    expect(process.env.OPENAI_COMPAT_MODEL).toBeUndefined();
    expect(process.env.OPENAI_COMPAT_PROVIDER).toBeUndefined();
  });

  it("syncCredentialEnv leaves model and provider env untouched when absent from the patch", () => {
    process.env.OPENAI_COMPAT_MODEL = "boot-model";
    process.env.OPENAI_COMPAT_PROVIDER = "boot-provider";
    syncCredentialEnv({ openaiCompat: { key: "just-saved" } });
    expect(process.env.OPENAI_COMPAT_MODEL).toBe("boot-model");
    expect(process.env.OPENAI_COMPAT_PROVIDER).toBe("boot-provider");
  });
});

describe("workspace credential env strip", () => {
  it("keeps only the credentials a child was granted, whether or not they are listed", () => {
    const env = {
      PATH: "/usr/bin",
      MY_FLAG: "1",
      ACME_API_KEY: "a key nobody has added to the lists yet",
      ...Object.fromEntries([...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV].map((n) => [n, "secret"])),
    };
    applyCredentialAllowlist(env, ["ANTHROPIC_API_KEY"]);
    expect(env).toEqual({ PATH: "/usr/bin", MY_FLAG: "1", ANTHROPIC_API_KEY: "secret" });
  });

  it("excludes an invented key by every spelling a provider ships one under", () => {
    const env = {
      NEWPROVIDER_TOKEN: "secret",
      NEWPROVIDER_API_KEY: "secret",
      NEWPROVIDER_ACCESS_TOKEN: "secret",
      NEWPROVIDER_API_SECRET: "secret",
      NEWPROVIDER_SECRET_KEY: "secret",
      // the pair AWS ships, neither half of which ends in a name the
      // provider lists spell out
      AWS_ACCESS_KEY_ID: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      // named for a credential without being one — a token BUDGET, not a token
      NEWPROVIDER_TOKEN_LIMIT: "4096",
    };
    applyCredentialAllowlist(env);
    expect(env).toEqual({ NEWPROVIDER_TOKEN_LIMIT: "4096" });
  });

  it("covers the box token and voice key, which no engine CLI may inherit", () => {
    // these two have no per-driver ACP allowlist entry anywhere — they are
    // consumed in-process (Computer driver / voice module), never by a CLI
    expect(WORKSPACE_CREDENTIAL_ENV).toContain("BOX_TOKEN");
    expect(WORKSPACE_CREDENTIAL_ENV).toContain("OMB_TTS_KEY");
    expect(WORKSPACE_CREDENTIAL_ENV).toContain("OMB_OPENAI_IMAGE_KEY");
  });
});

describe("Gemini chat auth", () => {
  it("keeps a sign-in on its login when a key is saved for voice, and moves chat only once it is set to the key", () => {
    const voice = instanceConfigs({ gemini: { apiKey: "fake-gemini-key" } }).antigravity!;
    expect(voice.environment).toEqual({});
    expect(voice.config).not.toMatchObject({ auth: "key" });
    const keyed = instanceConfigs({ gemini: { apiKey: "fake-gemini-key", chatAuth: "key" } }).antigravity!;
    expect(keyed.environment).toEqual({ GEMINI_API_KEY: "fake-gemini-key" });
    expect(keyed.config).toMatchObject({ auth: "key" });
  });

  it("accepts a Gemini key only once Google answers it", async () => {
    const answer = (status: number) => async () => new Response("{}", { status });
    expect(await geminiKeyAccepted("hello", answer(400))).toBe(false);
    expect(await geminiKeyAccepted("hello", answer(403))).toBe(false);
    expect(await geminiKeyAccepted("good", answer(200))).toBe(true);
    expect(await geminiKeyAccepted("good", answer(503))).toBe(false);
    expect(await geminiKeyAccepted("good", async () => { throw new TypeError("offline"); })).toBe(false);
  });

  it("moves chat onto a saved key only when no Google sign-in is found", async () => {
    const key = { apiKey: "fake-gemini-key" };
    expect(await savedKeyChatAuth(key, async () => false)).toBe("key");
    expect(await savedKeyChatAuth(key, async () => true)).toBeUndefined();
    expect(await savedKeyChatAuth(key, async () => undefined)).toBeUndefined();
    expect(await savedKeyChatAuth({ ...key, chatAuth: "login" }, async () => false)).toBeUndefined();
    expect(await savedKeyChatAuth({ apiKey: " " }, async () => false)).toBeUndefined();
  });
});
