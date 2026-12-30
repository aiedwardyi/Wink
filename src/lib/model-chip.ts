import type { ModelSelection } from "../../server/contracts.ts";
import type { MessageKey } from "./i18n-catalog.ts";
import { CLI_FAILURE } from "../../shared/chat-error.ts";
import { currentModelEffort } from "../../shared/model-effort.ts";
import { currentPinnedModel, replacedModelLabel, savedModel } from "../../shared/replaced-models.ts";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
type ModelLabelSource = { driverKind?: string; models: { options: readonly { id: string; label: string }[] } };

export function catalogModelLabel(
  instance: ModelLabelSource | undefined,
  model: string,
): string {
  const kind = instance?.driverKind;
  if (kind === "claudeAgent") model = currentPinnedModel(kind, model);
  const label = instance?.models.options.find((option) => option.id === model)?.label;
  if (label !== undefined || !instance || (kind !== "codex" && kind !== "museAgent")) return label ?? model;
  const current = savedModel(kind, model);
  return instance.models.options.find((option) => option.id === current)?.label ?? replacedModelLabel(kind, current) ?? model;
}

/** Antigravity catalog labels carry the throttle tier in parens
 * ("Gemini 3.8 Flash (High)"); the header chip shows the base name and
 * renders effort separately, so the parenthesized tier is stripped here.
 * Non-tier parens ("Auto (recommended)") are kept verbatim. */
function stripTierParen(label: string): string {
  return label.replace(/\s+\((xhigh|high|medium|low)\)\s*$/i, "").trim() || label;
}

/** Chip copy is the live engine/model. Automatic is a picker mode, not a name.
 * Strip ⟺ badge: the paren tier is stripped if and only if a separate
 * effort badge actually renders, so lone tier labels keep their only tier
 * signal verbatim. */
export function modelChipText(
  input: {
    instance?: ModelLabelSource & { displayName: string };
    model: string;
    effort?: string;
  },
  t: Translate,
): string {
  const raw = catalogModelLabel(input.instance, input.model);
  if (!raw) return t("model.unresolved");
  return displayedChipEffort(input.instance, input.model, input.effort)
    ? stripTierParen(raw)
    : raw;
}

export function queuedModelLabel(
  saved: ModelSelection | undefined,
  picked: ModelSelection,
  instances: readonly (ModelLabelSource & { instanceId: string; displayName: string })[],
  t: Translate,
) {
  if (!saved || (saved.instanceId === picked.instanceId && saved.model === picked.model)) return;
  const instance = instances.find(item => item.instanceId === saved.instanceId);
  return modelChipText({ instance, model: saved.model, effort: saved.effort }, t);
}

type CatalogRef =
  | { driverKind?: string; models: { options: readonly { id: string; custom?: boolean }[] } }
  | undefined;

function tierSuffix(modelId: string): { stem: string; tier: string } | undefined {
  const match = modelId.match(/-(none|low|medium|high|xhigh|max)$/i);
  if (!match) return undefined;
  return { stem: modelId.slice(0, -match[0].length), tier: match[1]!.toLowerCase() };
}

/** Display-only effort for the header chip: an explicit selection.effort
 * wins; otherwise a tier parsed from the model-id suffix counts only when
 * a DISTINCT tier sibling exists — some shipped, non-custom option with the
 * same stem but a different id (a bare stem or another tier both count).
 * The model itself never counts, so lone suffixed options stay name-only.
 * Never touches selection state. */
export function displayedChipEffort(
  instance: CatalogRef,
  model: string,
  effort?: string,
): string | undefined {
  if (effort) return currentModelEffort(instance?.driverKind, effort);
  const parsed = tierSuffix(model);
  if (!parsed || !parsed.stem) return undefined;
  const sibling = instance?.models.options.some((option) => {
    if (option.custom || option.id === model) return false;
    const other = tierSuffix(option.id);
    return (other ? other.stem : option.id) === parsed.stem;
  });
  return sibling ? parsed.tier : undefined;
}

/** Level ids to catalog keys, shared by the badge and the tooltip so both
 * localize together. Unknown ids pass through verbatim. */
const EFFORT_MESSAGE_KEYS = new Map<string, MessageKey>([
  ["none", "model.effortNone"],
  ["minimal", "model.effortMinimal"],
  ["low", "model.effortLow"],
  ["medium", "model.effortMedium"],
  ["high", "model.effortHigh"],
  ["xhigh", "model.extraHigh"],
  ["max", "model.effortMax"],
  ["ultra", "model.effortUltra"],
]);

export function modelEffortLabel(effort: string, t: Translate): string {
  const key = EFFORT_MESSAGE_KEYS.get(effort);
  return key ? t(key) : effort;
}

/** Header-chip effort: the localized level with each word leading-capitalized,
 * so the one-line chip reads "Model High" while the picker cells and status
 * line keep the catalog's lowercase "high". Cased ASCII only in practice —
 * non-cased locales (ko) pass through untouched. */
export function chipEffortLabel(effort: string, t: Translate): string {
  return capitalizeWords(modelEffortLabel(effort, t));
}

const SHORT_EFFORT_MESSAGE_KEYS = new Map<string, MessageKey>([
  ["medium", "model.effortMediumShort"],
  ["xhigh", "model.extraHighShort"],
]);

/** Phone chip effort: long levels shortened so the header keeps room for the device button. */
export function chipEffortShortLabel(effort: string, t: Translate): string {
  const key = SHORT_EFFORT_MESSAGE_KEYS.get(effort);
  return key ? capitalizeWords(t(key)) : chipEffortLabel(effort, t);
}

/** Phone chip drops the vendor word the provider mark already shows. */
export function chipPhoneName(driverKind: string | undefined, label: string): string {
  switch (driverKind) {
    case "claudeAgent":
      return label.replace(/^Claude\s+/, "");
    case "geminiAgent":
    case "antigravityAgent":
      return label.replace(/^Gemini\s+/, "");
    case "museAgent":
      return label.replace(/^Meta\s+/, "").replace(/\s+Contributor$/, " C");
    default:
      return label;
  }
}

function capitalizeWords(label: string): string {
  return label.replace(/(^|\s)(\S)/g, (_match, space: string, char: string) => space + char.toUpperCase());
}

/** A model's name beside its lab's, so that "Jennova" does not stand there twice. */
export const besideLab = (name: string) => name.replace(/^Jennova /, "");

export function modelChipTitle(
  input: {
    mode?: "automatic" | "pinned";
    instance?: ModelLabelSource & { displayName: string };
    model: string;
    effort?: string;
  },
  t: Translate,
): string {
  const live = modelChipText(input, t);
  const shown = displayedChipEffort(input.instance, input.model, input.effort);
  const named = shown ? `${live} · ${chipEffortLabel(shown, t)}` : live;
  if (input.mode === "automatic") {
    return t("model.automaticTitle", {
      name: input.instance ? named : t("model.unresolved"),
    });
  }
  if (input.instance) {
    return t("model.pinnedTitle", { engine: input.instance.displayName, model: besideLab(named) });
  }
  return named;
}

/** Family accents mirror ModelPicker.css's --picker-accent table. Kept here
 * (not read from the stylesheet) so the header chip can wear the same
 * color; the driver's family mapping matches ModelPicker's `families`. */
const FAMILY_ACCENTS = {
  gpt: "#3594ff",
  claude: "#ed6549",
  metamuse: "#43ce8b",
  gemini: "#aa7bfa",
  grok: "#8b929c",
  glimmer: "light-dark(#dfa200, #ffd23f)",
} as const;

const DRIVER_FAMILIES = new Map<string, keyof typeof FAMILY_ACCENTS>([
  ["codex", "gpt"],
  ["grok", "grok"],
  ["grokAgent", "grok"],
  ["antigravityAgent", "gemini"],
  ["geminiAgent", "gemini"],
  ["claudeAgent", "claude"],
  ["museAgent", "metamuse"],
  ["glimmerAgent", "glimmer"],
]);

export function modelFamilyAccent(driverKind?: string): string {
  return FAMILY_ACCENTS[DRIVER_FAMILIES.get(driverKind ?? "") ?? "grok"];
}

/** Short status for the model-picker engine pill. CLI --version belongs on Set CLI. */
export function engineBadgeText(
  snapshot: { version?: string | null; reason?: string },
  kind: "not-installed" | "unavailable" | "sign-in" | "ready" | "checking" | "limit",
  t: Translate,
): string {
  if (kind === "checking") return t("engines.checking");
  if (kind === "unavailable") {
    const { reason } = snapshot;
    if (reason === CLI_FAILURE.policy || reason?.startsWith("The execution policy blocked the launcher script.")) return t("engines.scriptBlocked");
    if (reason === CLI_FAILURE.timeout) return t("engines.checkTimeout");
    if (reason === CLI_FAILURE.denied) return t("engines.accessDenied");
    if (reason === CLI_FAILURE.wsl) return t("engines.wslOff");
    if (reason === CLI_FAILURE.silent || reason?.endsWith(" did not answer --version")) return t("engines.noAnswer");
    return t("engines.unavailable");
  }
  if (kind === "not-installed") return t("model.notInstalled");
  if (kind === "sign-in") return t("model.signInRequired");
  if (kind === "limit") return t("usage.desk.limitReached");
  return t("onboarding.ready");
}
