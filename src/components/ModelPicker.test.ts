import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { modelFamilyAccent } from "@/lib/model-chip";
import { LIGHT_SKIN_IDS, SKINS } from "@/lib/skins";
import type { Bot, InstanceInfo } from "@/state/store";

const { mockInstances } = vi.hoisted(() => {
  const readyEngine = (
    instanceId: string,
    driverKind: string,
    displayName: string,
    extra: Record<string, unknown> = {},
  ) => ({
    instanceId,
    driverKind,
    displayName,
    snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
    models: {
      default: `${instanceId}-default`,
      options: [{ id: `${instanceId}-default`, label: `${displayName} default` }],
    },
    ...extra,
  });
  return {
    mockInstances: [
      {
        instanceId: "grok",
        driverKind: "grokAgent",
        displayName: "Grok",
        snapshot: {
          state: "available" as const,
          authenticated: true,
          account: "me@example.com",
          version: "grok 1.0.13 (5e9a58528b76) [stable]",
        },
        models: {
          default: "grok-4.7",
          options: [
            { id: "grok-4.7", label: "Grok 4.7" },
            { id: "grok-4.5", label: "Grok 4.5" },
            { id: "omlx::local", label: "local (oMLX)", custom: true },
          ],
        },
      },
      {
        instanceId: "claude",
        driverKind: "claudeAgent",
        displayName: "Claude",
        snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
        models: {
          default: "claude-fable-5-1",
          options: [
            { id: "claude-fable-5-1", label: "Fable 5.1" },
            { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
          ],
        },
      },
      readyEngine("gemini", "geminiAgent", "Gemini API"),
      readyEngine("antigravity", "antigravityAgent", "Gemini (Antigravity)"),
      readyEngine("codex", "codex", "Codex"),
      readyEngine("muse", "museAgent", "Meta Muse"),
      readyEngine("kimi", "kimiAgent", "Kimi"),
      readyEngine("qwen", "qwenAgent", "Qwen"),
      readyEngine("cursor", "cursorAgent", "Cursor"),
      readyEngine("hermes", "hermesAgent", "Hermes", { access: "custom" }),
      readyEngine("grokApi", "grok", "Grok API"),
      readyEngine("droid", "droidAgent", "Droid"),
      readyEngine("openaiCompat", "openai-compat", "OpenAI-compatible"),
      readyEngine("pi", "piAgent", "Pi"),
      readyEngine("minimax", "minimax", "MiniMax"),
      readyEngine("opencodeGo", "opencodeGo", "OpenCode Go"),
      readyEngine("future", "futureAgent", "Future"),
    ],
  };
});

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({
      state: { instances: mockInstances, selectedId: "bot-1", acceptedSends: {} },
      dispatch: () => undefined,
      refreshInstances: async () => undefined,
    }),
  };
});

import { ModelPicker, ModelPickerControl } from "./ModelPicker";

const antigravityTiered: InstanceInfo = {
  instanceId: "antigravity",
  driverKind: "antigravityAgent",
  displayName: "Gemini (Antigravity)",
  snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
  models: {
    default: "gemini-3.8-flash-high",
    options: [
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    ],
  },
  capabilities: {},
};

function tieredMarkup(selection: Bot["modelSelection"], instances = [antigravityTiered]) {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      null,
      createElement(ModelPickerControl, {
        bot: { ...bot, modelSelection: selection },
        store: {
          state: { instances, selectedId: "bot-1" },
          dispatch: () => undefined,
          refreshInstances: async () => undefined,
        },
      }),
    ),
  );
}

const bot = {
  id: "bot-1",
  threadId: "t1",
  name: "Friend",
  title: "",
  description: "",
  notifications: false,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "grok", model: "grok-4.7", mode: "automatic" },
  messages: [],
} as Bot;

function markup(
  selection: Bot["modelSelection"] = bot.modelSelection,
  defaultOpen = false,
) {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      null,
      createElement(ModelPicker, {
        bot: { ...bot, modelSelection: selection },
        defaultOpen,
      }),
    ),
  );
}

const RETIRED_IDS = ["gemini", "grokApi", "kimi", "droid", "cursor", "qwen", "hermes", "openaiCompat", "pi", "minimax", "opencodeGo"];
const NON_FRIENDS_LABELS = RETIRED_IDS.map((id) => `data-model-row="${id}"`);
const FRIENDS_LABELS = [
  'data-model-row="grok"',
  'data-model-row="claude"',
  'data-model-row="codex"',
  'data-model-row="antigravity"',
  'data-model-row="muse"',
];

function platformMarkup(platform: string, defaultOpen = false) {
  vi.stubGlobal("navigator", { platform });
  try {
    return markup(bot.modelSelection, defaultOpen);
  } finally {
    vi.unstubAllGlobals();
  }
}

/** Chip text as one line: strip tags so the full model + effort read together. */
function chipText(html: string): string {
  return html.replace(/<span class="md:hidden">[^<]*<\/span>/g, "").replace(/<[^>]*>/g, "");
}

describe("ModelPicker friends chip", () => {
  it.each([["MacIntel", "Option"], ["Win32", "Alt"]])("labels the %s open/close shortcut", (platform, shortcut) => {
    expect(platformMarkup(platform, true)).toContain(`<kbd>${shortcut}</kbd><kbd>M</kbd>Open/Close`);
  });

  it.each([["MacIntel", "Option"], ["Win32", "Alt"]])("paints Grok 4.7 with the %s shortcut while automatic is the mode", (platform, shortcut) => {
    const html = platformMarkup(platform);
    expect(html).toContain("Grok 4.7");
    expect(html).not.toContain("Automatic");
    expect(html).not.toContain("Current model");
    expect(html).not.toContain("Switch engine");
    expect(html).not.toContain("data-model-picker-content");
    expect(html).toContain(`title="Stay on this engine while it works. Currently Grok 4.7." data-tip-key="${shortcut}+M"`);
  });

  it("shows the full selected model at any width, never the bare engine name", () => {
    const html = markup();
    expect(html).toMatch(/min-w-0 max-w-\[160px\] truncate">Grok 4\.7</);
    expect(html).not.toContain("@max-4xl/chathead:inline");
    expect(html).not.toMatch(/<span[^>]*>Grok<\/span>/);
  });

  it("shows the full Claude model plus effort exactly as Bot details does", () => {
    const claudeFull: InstanceInfo = {
      instanceId: "claude",
      driverKind: "claudeAgent",
      displayName: "Claude",
      snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
      models: {
        default: "claude-sonnet-5",
        options: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5" }],
      },
      capabilities: {},
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          bot: {
            ...bot,
            modelSelection: { instanceId: "claude", model: "claude-sonnet-5", mode: "pinned", effort: "high" },
          },
          store: {
            state: { instances: [claudeFull], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
        }),
      ),
    );
    expect(chipText(html)).toContain("Claude Sonnet 5 High");
    expect(html).toContain('min-w-0 max-w-[160px] truncate"><span class="max-md:hidden">Claude Sonnet 5</span><span class="md:hidden">Sonnet 5</span><');
    expect(html).not.toContain("@max-4xl/chathead:inline");
    expect(html).not.toMatch(/<span[^>]*>Claude<\/span>/);
  });

  it("shapes the chip as a light bevel tile, not a pill", () => {
    const trigger = markup().match(/<button[^>]*aria-haspopup="dialog"[^>]*>/)?.[0] ?? "";
    expect(trigger).toContain("rounded-[3px] [corner-shape:bevel]");
    expect(trigger).not.toContain("rounded-full");
  });

  it("shows effort beside the model name wearing the family accent", () => {
    const html = markup({ instanceId: "grok", model: "grok-4.7", mode: "automatic", effort: "high" });
    expect(chipText(html)).toContain("Grok 4.7 High");
    expect(html).toContain("data-model-effort");
    expect(html).not.toContain(">high<");
    expect(html).toContain("#8b929c");
  });

  it("shows a derived effort dot for a tier-suffixed model without selection.effort", () => {
    const html = tieredMarkup({ instanceId: "antigravity", model: "gemini-3.8-flash-high", mode: "pinned" });
    expect(chipText(html)).toContain("Gemini 3.8 Flash High");
    expect(html).not.toContain("(High)");
    expect(html).toContain("data-model-effort");
    expect(html).not.toContain(">high<");
    expect(html).toContain("#aa7bfa");
  });

  it("keeps a bot saved on Argon as one off-list cell with its three tiers, after the offered Gemini cells", () => {
    const argonTiered: InstanceInfo = {
      ...antigravityTiered,
      models: {
        default: "gemini-4-argon-high",
        options: [
          { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
          { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
          { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
          { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
          { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
          { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
          { id: "gemini-helium-high", label: "Gemini Helium (High)" },
          { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
          { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
          { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
          { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
          { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
          { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
          { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
          { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
          { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
          ...antigravityTiered.models.options,
        ],
      },
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          bot: { ...bot, modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-low", mode: "pinned" } },
          store: {
            state: { instances: [argonTiered], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
          defaultOpen: true,
        }),
      ),
    );
    expect(chipText(html)).toContain("Gemini 4 Argon Low");
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list).not.toContain('model-cross-name">Gemini 4 Argon<');
    expect(list).not.toContain('model-cross-name">Gemini 3.8 Flash<');
    expect(list).toContain('model-cross-name">Gemini 4 Hydrogen<');
    expect(list).toContain('model-cross-name">Gemini Helium<');
    expect(list).toContain('model-cross-name">Gemini 4 Carbon<');
    expect(list).toContain('model-cross-name">Gemini 4 Neon<');
    expect(list.indexOf("Gemini 4 Carbon")).toBeLessThan(list.indexOf("Gemini 4 Neon"));
    expect(list.indexOf("Gemini 4 Neon")).toBeLessThan(list.indexOf("Gemini Helium"));
    expect(list.indexOf("Gemini Helium")).toBeLessThan(list.indexOf("Gemini 4 Hydrogen"));
    expect(list.indexOf("Gemini 4 Hydrogen")).toBeLessThan(list.indexOf("Gemini 4 Argon"));
    expect(list.match(/model-cross-note/g)).toHaveLength(1);
    for (const tier of ["low", "medium", "high"]) {
      expect(list).toContain(`data-model-tier="gemini-4-argon-${tier}"`);
    }
    expect(list).toContain('data-model-cell="gemini-4-hydrogen-high"');
    expect(list).toContain('data-model-cell="gemini-helium-high"');
    expect(list).toContain("gemini-helium-xhigh");
    expect(list).toContain('data-model-cell="gemini-4-carbon-high"');
    expect(list).toContain('data-model-cell="gemini-4-neon-high"');
    expect(list).toContain("gemini-4-neon-xhigh");
  });

  it.each([
    ["codex", "codex-default", "Codex default Medium"],
    ["claude", "claude-fable-5-1", "Fable 5.1 Medium"],
    ["muse", "muse-default", "Meta Muse default Medium"],
    ["antigravity", "antigravity-default", "Gemini (Antigravity) default Medium"],
    ["grok", "grok-4.7", "Grok 4.7 Medium"],
  ])("shows the %s chip as one-line model + effort", (instanceId, model, chip) => {
    const html = markup({ instanceId, model, mode: "pinned", effort: "medium" });
    expect(chipText(html)).toContain(chip);
    expect(html).toContain("data-model-effort");
    expect(html).toContain("whitespace-nowrap");
  });

  it("shows Ember for a saved Contributor pick without restoring retired cards", () => {
    const muse: InstanceInfo = {
      instanceId: "muse",
      driverKind: "museAgent",
      displayName: "Meta Muse",
      snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
      models: {
        default: "muse-spark-1.3",
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
        ],
      },
      capabilities: {},
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          bot: { ...bot, modelSelection: { instanceId: "muse", model: "muse-spark-1.3-contributor", mode: "pinned" } },
          store: {
            state: { instances: [muse], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
          defaultOpen: true,
        }),
      ),
    );
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list.match(/data-model-cell=/g)).toHaveLength(1);
    expect(list).toContain('data-model-cell="muse-ember-1.1"');
    expect(list.split('data-model-cell="muse-ember-1.1"')[1]!.split("</button>")[0]).toContain("#0081fb");
    expect(list).toContain("model-cross-name\">Meta Muse Ember 1.1<");
    expect(list).toContain('data-model-cell="muse-ember-1.1" aria-pressed="true"');
    expect(list).not.toContain("muse-spark-");
    expect(list).not.toContain(">Contrib<");
    expect(list).not.toContain('aria-label="Meta Muse 1.3 Contributor"');
    expect(list).not.toContain('title="Meta Muse 1.3 Contributor"');
    expect(list).not.toContain("model-cross-name\">Meta Muse 1.3 Contributor<");
  });

  it("keeps an off-list contributor pin verbatim with no short rename", () => {
    const museFuture: InstanceInfo = {
      instanceId: "muse",
      driverKind: "museAgent",
      displayName: "Meta Muse",
      snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
      models: {
        default: "muse-spark-1.4-contributor",
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-spark-1.4-contributor", label: "Meta Muse 1.4 Contributor" },
        ],
      },
      capabilities: {},
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          bot: { ...bot, modelSelection: { instanceId: "muse", model: "muse-spark-1.4-contributor", mode: "pinned" } },
          store: {
            state: { instances: [museFuture], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
          defaultOpen: true,
        }),
      ),
    );
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list).toContain('data-model-cell="muse-spark-1.4-contributor" aria-pressed="true"');
    // verbatim full name, and the off-list cell carries no badge or rename:
    // the accessible name keeps the exact pin plus the off-list note.
    expect(list).toContain("model-cross-name\">Meta Muse 1.4 Contributor<");
    const cell = list.slice(
      list.indexOf('data-model-cell="muse-spark-1.4-contributor"'),
      list.indexOf("</button>", list.indexOf('data-model-cell="muse-spark-1.4-contributor"')),
    );
    expect(cell).not.toContain("model-cross-badge");
    expect(cell).not.toContain("aria-label=");
  });

  it("keeps a lone legacy tier label with no badge when nothing derives", () => {
    const legacy: InstanceInfo = {
      ...antigravityTiered,
      models: {
        default: "gpt-oss-120b-medium",
        options: [{ id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" }],
      },
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          bot: { ...bot, modelSelection: { instanceId: "antigravity", model: "gpt-oss-120b-medium", mode: "pinned" } },
          store: {
            state: { instances: [legacy], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
        }),
      ),
    );
    expect(html).toContain("GPT-OSS 120B (Medium)");
    expect(html).not.toContain("data-model-effort");
  });

  it("shortens the Claude chip on phones only", () => {
    const html = markup({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned", effort: "xhigh" });
    expect(html).toContain('<span class="max-md:hidden">Claude Opus 5.6</span><span class="md:hidden">Opus 5.6</span>');
    expect(html).toContain('class="max-md:hidden">Extra High<');
    expect(html).toContain('class="md:hidden">XHigh<');
  });

  it.each([
    ["codex", "codex-default", "#3594ff"],
    ["claude", "claude-fable-5-1", "#ed6549"],
    ["muse", "muse-default", "#43ce8b"],
    ["antigravity", "antigravity-default", "#aa7bfa"],
    ["grok", "grok-4.7", "#8b929c"],
  ])("paints the %s effort marker with %s", (instanceId, model, accent) => {
    const html = markup({ instanceId, model, mode: "pinned", effort: "medium" });
    expect(html).toContain("data-model-effort");
    expect(html).toContain('class="max-md:hidden">Medium<');
    expect(html).toContain('class="md:hidden">Med<');
    expect(html).not.toContain(">medium<");
    expect(html).toContain(accent);
  });

  it("keeps the family dot with name-only text when effort is absent", () => {
    const html = markup();
    expect(html).toContain("Grok 4.7");
    expect(html).not.toContain("data-model-effort");
    // The dot is engine-driven, not effort-driven: effortless selections
    // (wizard bots, muse) still show it.
    expect(html).toContain("#8b929c");
  });

  it("keeps the family dot after migrating a wizard-made Contributor bot without effort", () => {
    const museWizard: InstanceInfo = {
      instanceId: "muse",
      driverKind: "museAgent",
      displayName: "Meta Muse",
      snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
      models: {
        default: "muse-ember-1.1",
        options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }],
      },
      capabilities: {},
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ModelPickerControl, {
          // SAFETY: wizard payloads carry no effort — muse has none by
          // design, so the selection must still paint its engine dot.
          bot: { ...bot, modelSelection: { instanceId: "muse", model: "muse-spark-1.3-contributor", mode: "pinned" } },
          store: {
            state: { instances: [museWizard], selectedId: "bot-1" },
            dispatch: () => undefined,
            refreshInstances: async () => undefined,
          },
        }),
      ),
    );
    expect(chipText(html)).toContain("Meta Muse Ember 1.1");
    expect(html).not.toContain("data-model-effort");
    expect(html).toContain("#43ce8b");
  });

  it("keeps the full model and effort on one line with no narrow fold", () => {
    const html = markup({ instanceId: "grok", model: "grok-4.7", mode: "automatic", effort: "high" });
    // the label never folds to the engine name below the breakpoint…
    expect(chipText(html)).toContain("Grok 4.7 High");
    expect(html).not.toContain("@max-4xl/chathead:inline");
    expect(html).not.toMatch(/<span[^>]*>Grok<\/span>/);
    // …and the effort badge never folds away, dot included
    expect(html).toContain("data-model-effort");
    expect(html).not.toMatch(/data-model-effort[^>]*@max-4xl\/chathead:hidden/);
  });

  it("keeps the effort label visible on phones", () => {
    const html = markup({ instanceId: "grok", model: "grok-4.7", mode: "automatic", effort: "high" });
    expect(html).not.toMatch(/data-model-effort[^>]*max-md:hidden/);
    expect(html).toContain(`background-color:${modelFamilyAccent("grokAgent")}`);
  });

  it("keeps the model label before the effort on the one-line chip", () => {
    const html = markup({ instanceId: "grok", model: "grok-4.7", mode: "automatic", effort: "high" });
    const label = html.indexOf("max-w-[160px]");
    const badge = html.indexOf("data-model-effort");
    expect(label).toBeGreaterThan(-1);
    expect(badge).toBeGreaterThan(-1);
    expect(label).toBeLessThan(badge);
  });

  it.each(["ledger", "midnight", "vscode-dark", "studio-gray", "steel-gray"])("keeps the accent dot and effort visible beside a long label under the %s skin", (skin) => {
    const longLabel: InstanceInfo = {
      instanceId: "grok",
      driverKind: "grokAgent",
      displayName: "Northwind",
      snapshot: { state: "available" as const, authenticated: true, version: "1.0.0" },
      models: {
        default: "northwind-9-contributor",
        options: [{ id: "northwind-9-contributor", label: "Northwind 9 Contributor Extended Edition" }],
      },
    };
    // narrow header: truncation is CSS-driven, so the test pins the structure
    // that guarantees it — only the label side may shrink.
    const html = renderToStaticMarkup(
      createElement("div", { "data-skin": skin, style: { width: 240 } },
        createElement(
          I18nProvider,
          null,
          createElement(ModelPickerControl, {
            bot: { ...bot, modelSelection: { instanceId: "grok", model: "northwind-9-contributor", mode: "pinned", effort: "high" } },
            store: {
              state: { instances: [longLabel], selectedId: "bot-1" },
              dispatch: () => undefined,
              refreshInstances: async () => undefined,
            },
          }),
        )),
    );
    expect(html).toContain(`data-skin="${skin}"`);
    expect(html).toContain("Northwind 9 Contributor Extended Edition");
    expect(html).toMatch(/min-w-0 max-w-\[160px\] truncate/);
    expect(html).toMatch(/data-model-effort[^>]*shrink-0/);
    // palette lookup, not a hardcoded hex: the dot must wear the family's
    // resolved accent, whatever the palette table holds.
    expect(html).toContain(`background-color:${modelFamilyAccent("grokAgent")}`);
    expect(chipText(html)).toContain("Northwind 9 Contributor Extended Edition High");
    expect(html).not.toContain(">high<");
  });

  it("keeps the account card out of the chat chip and the open picker", () => {
    const html = markup(bot.modelSelection, true);
    expect(html).toContain("Grok 4.7");
    expect(html).not.toContain("data-engine-hover");
    expect(html).not.toContain("me@example.com");
  });

  it("names Auto's first reply on reopening an empty pick with several live engines", () => {
    const html = markup({ instanceId: "", model: "", mode: "automatic" });
    expect(chipText(html)).toContain("Claude Opus 5.6");
    expect(html).not.toContain("unresolved");
  });

  it("asks for a model while no AI is known", () => {
    const html = tieredMarkup({ instanceId: "", model: "", mode: "automatic" }, []);
    expect(html).toContain(">Choose model<");
    expect(html).not.toContain("unresolved");
  });

  it.each([
    ["is being checked", { state: "checking" as const }],
    ["signed out", { state: "available" as const, authenticated: false }],
    ["has a signed-out added Main with no other login ready", { state: "unavailable" as const }],
  ])("names the model of an empty pick whose AI %s", (_name, snapshot) => {
    const html = tieredMarkup({ instanceId: "", model: "", mode: "automatic" }, [{ ...antigravityTiered, snapshot }]);
    expect(chipText(html)).toContain("Gemini 3.8 Flash");
    expect(html).not.toContain("Choose model");
    expect(html).not.toContain("unresolved");
  });

  it("names the current model on the Current model row", () => {
    const html = markup(bot.modelSelection, true);
    expect(html).toContain("Current model");
    expect(html).toContain("Grok 4.7");
    expect(html).not.toContain("stay on this while it works");
    expect(html).toContain('class="break-all text-ink">grok-4.7<');
  });

  it("shows Ready on the open engine pane, not the CLI --version dump", () => {
    const html = markup(bot.modelSelection, true);
    expect(html).toMatch(/bg-success\/10 text-success[^"]*"[^>]*>Ready</);
    expect(html).not.toContain("CLI 1.0.13");
    expect(html).not.toContain("CLI grok");
    expect(html).not.toContain("1.0.13");
    expect(html).not.toContain("5e9a58528b76");
    expect(html).not.toContain("[stable]");
  });

  it("keeps the ragged row in catalog order with one selected cell", () => {
    const html = markup({ instanceId: "grok", model: "grok-4.5", mode: "pinned" }, true);
    const list = html.slice(html.indexOf("data-model-picker-content"));
    const grok47 = list.indexOf("Grok 4.7");
    const grok45 = list.indexOf("Grok 4.5");
    expect(grok47).toBeGreaterThan(-1);
    expect(grok45).toBeGreaterThan(grok47);
    expect(list.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(list).toContain('data-model-cell="grok-4.5" aria-pressed="true"');
  });

  it.each(RETIRED_IDS)("opens a bot pinned to retired %s with its saved label and no row for it", (instanceId) => {
    const saved = mockInstances.find((instance) => instance.instanceId === instanceId)!.models.options[0]!;
    const html = markup({ instanceId, model: saved.id, mode: "pinned" }, true);
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(html.slice(0, html.indexOf("data-model-picker-content"))).toContain(saved.label);
    expect(list).not.toContain(`data-model-row="${instanceId}"`);
    expect(list).toContain('data-model-row="grok"');
    expect(list).toContain("Current (not in list)");
  });

  it("gives a pinned custom model its own selected cell", () => {
    const html = markup({ instanceId: "grok", model: "omlx::local", mode: "pinned" }, true);
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list).toContain('data-model-cell="omlx::local" aria-pressed="true"');
    expect(list).toContain("local (oMLX)");
    expect(list).not.toContain("Suggested");
  });

  it.each([["MacIntel", "Option"], ["Win32", "Alt"]])("opens a modal with ordered model groups and %s keycap bindings", (platform, shortcut) => {
    for (const [id, model] of [["antigravity", "gemini-4-hydrogen-high"], ["codex", "gpt-6.3-astra"], ["muse", "muse-ember-1.1"]]) {
      mockInstances.find((instance) => instance.instanceId === id)!.models = { default: model!, options: [{ id: model!, label: model! }] };
    }
    const html = platformMarkup(platform, true);
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list).toContain('role="dialog" aria-modal="true"');
    for (const key of [shortcut, "M", "↑", "↓", "←", "→", "Enter", "Esc"]) expect(list).toContain(`<kbd>${key}</kbd>`);
    expect(list).toContain("</kbd>Model");
    expect(list).toContain("</kbd>Effort");
    expect(list).toContain('aria-label="Models"');
    expect(list).not.toContain(">Cloud<");
    expect(list).toContain("Grok 4.7");
    expect(list).toContain("Current model");
    expect(list).not.toContain("Automatic");
    expect(list).toMatch(/bg-success\/10 text-success[^"]*"[^>]*>Ready</);
    expect(list).not.toMatch(/aria-label="Switch engine"[^>]*aria-expanded/);
    for (const label of FRIENDS_LABELS) expect(list).toContain(label);
    for (const label of NON_FRIENDS_LABELS) expect(list).not.toContain(label);
    expect(list).not.toContain("Show all engines");
    expect(list).not.toContain(">Local<");
    expect(list).toContain("Use a local model");
    const grok = list.indexOf('data-model-row="grok"');
    const claude = list.indexOf('data-model-row="claude"');
    const codex = list.indexOf('data-model-row="codex"');
    const antigravity = list.indexOf('data-model-row="antigravity"');
    const muse = list.indexOf('data-model-row="muse"');
    expect(claude).toBeGreaterThan(-1);
    expect(codex).toBeGreaterThan(claude);
    expect(grok).toBeGreaterThan(codex);
    expect(antigravity).toBeGreaterThan(grok);
    expect(muse).toBeGreaterThan(antigravity);
  });

  it("preserves a non-featured pin in its own row without exposing other engines", () => {
    const html = markup({ instanceId: "future", model: "future-default", mode: "pinned" }, true);
    const list = html.slice(html.indexOf("data-model-picker-content"));
    expect(list).toContain('data-model-row="future"');
    expect(list).toContain('data-model-cell="future-default" aria-pressed="true"');
    expect(list).not.toContain('data-model-row="gemini"');
    expect(list).not.toContain("Show all engines");
  });
});

describe("ModelPicker usage stats", () => {
  it("names the view that is drawn, not the one saved", () => {
    const picker = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelPicker.tsx"), "utf8");
    expect(picker).toContain("trackScreen(SCREENS[drawn(next)]);");
    expect(picker).toContain('if (dialView) switchVia("dial");');
  });
});

describe("ModelPicker centre guides", () => {
  it("draws no crosshair guide lines in any theme", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "ModelPicker.css"), "utf8");
    expect(css).not.toContain(".model-cross-column::before");
    expect(css).not.toContain(".model-cross-efforts::before");
  });

  it("keeps the setup card on dark tokens in light skins", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const options = readFileSync(join(here, "ModelPicker.css"), "utf8").match(/\.model-cross-options \{([^}]*)\}/)?.[1] ?? "";
    for (const token of ["ink", "ink-secondary", "control", "inset", "hairline", "accent", "accent-ink", "success", "warning"]) {
      expect(options).toMatch(new RegExp(`--color-${token}:`));
    }
  });
});

describe("ModelPicker light skins", () => {
  it.each(SKINS.map((skin) => skin.id))("gives the %s skin the light picker only if it is light", (skin) => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "omb-skin" ? skin : null) });
    try {
      const backdrop = markup(bot.modelSelection, true).match(/<div [^>]*class="model-cross-backdrop[^>]*>/)?.[0] ?? "";
      expect(backdrop).not.toBe("");
      expect(backdrop.includes(' data-light="true"')).toBe(LIGHT_SKIN_IDS.has(skin));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ModelPicker look", () => {
  it.each([
    ["precision", undefined],
    ["mono-hud", "precision"],
    ["wink-day", undefined],
    ["atelier", undefined],
  ] as const)("on the %s skin borrows %s colors", (skin, colors) => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "omb-skin" ? skin : null) });
    try {
      const backdrop = markup(bot.modelSelection, true).match(/<div [^>]*class="model-cross-backdrop[^>]*>/)?.[0] ?? "";
      expect(backdrop.match(/ data-skin="([^"]+)"/)?.[1]).toBe(colors);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ModelPicker held pick", () => {
  const held = (pending: Bot["modelSelection"] | null) => renderToStaticMarkup(createElement(I18nProvider, null, createElement(ModelPicker, { bot: { ...bot, busy: true, pendingModelSelection: pending } as Bot })));

  it("marks a mid-reply engine pick as waiting for the next reply", () => {
    const html = held({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" });
    expect(html).toContain("Claude Opus 5.6");
    expect(html).toMatch(/data-model-next[^>]*>Next reply</);
  });

  it("marks nothing without a held pick", () => {
    expect(held(null)).not.toContain("Next reply");
  });
});
