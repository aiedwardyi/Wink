import type { InstanceInfo, ModelSelection } from "../../../src/state/store-types.ts";
import { isEffortLevel } from "../../../server/contracts.ts";
import { isEffortOffered } from "../../../shared/model-effort.ts";
import { catalog, selectModel, toT3Selection } from "../live/models.mjs";

type Target = { environmentId: string; threadId: string };
type Selection = { instanceId: string; model: string; options?: { id: string; value: unknown }[] };
type Descriptor = { id: string; type: string; currentValue?: string; options?: { id: string; isDefault?: boolean }[] };
type Config = {
  providers: { instanceId: string; enabled: boolean; models: {
    slug: string; capabilities?: { optionDescriptors?: Descriptor[]; optionProfileId?: string };
  }[] }[];
  modelCapabilityProfiles?: Record<string, Descriptor[]>;
  settings?: { providerModelPreferences?: Record<string, { hiddenModels?: string[] }> };
};

export function pickerCatalog(config: Config, current: Selection) {
  const { instanceId, model } = current;
  const providers = config.providers.filter(provider => provider.instanceId === instanceId);
  const instances = catalog({ providers, modelCapabilityProfiles: config.modelCapabilityProfiles });
  const profile = instances[0];
  if (!profile) throw new Error("Unavailable thread provider");
  const hidden = config.settings?.providerModelPreferences?.[instanceId]?.hiddenModels ?? [];
  const options = profile.models.options.filter(option => option.custom || option.id === model || !hidden.includes(option.id))
    .map(option => {
      const levels = option.effortLevels;
      const caps = providers[0].models.find(item => item.slug === option.id)?.capabilities;
      const descriptors = caps?.optionProfileId
        ? config.modelCapabilityProfiles?.[caps.optionProfileId] : caps?.optionDescriptors;
      const descriptor = descriptors?.find(item => item.id === option.effortOptionId);
      const value = descriptor?.currentValue ?? descriptor?.options?.find(item => item.isDefault)?.id;
      const defaultEffort = isEffortLevel(value) && isEffortOffered(profile.driverKind, option.id, value, levels)
        ? value : undefined;
      return { ...option, defaultEffort };
    });
  const instance: InstanceInfo = { ...profile, models: { ...profile.models, options, nativeCatalog: "thread" } };
  const selected = options.find(option => option.id === model);
  if (!selected) throw new Error("Unavailable thread model");
  const values = (current.options ?? []).filter(item => item.id === selected.effortOptionId);
  const effort = values.length ? values[0].value : selected.defaultEffort;
  if (values.length > 1 || (effort !== undefined && !isEffortLevel(effort))) throw new Error("Unexpected thread effort");
  const selection: ModelSelection = { instanceId, model, ...(effort !== undefined && { effort }) };

  function resolve(next: ModelSelection) {
    const option = options.find(item => item.id === next.model);
    if (!option || next.instanceId !== instanceId || (next.effort !== undefined &&
        !isEffortOffered(instance.driverKind, next.model, next.effort, option.effortLevels))) {
      throw new Error("Unavailable thread selection");
    }
    return toT3Selection(selectModel(instances, next));
  }
  resolve(selection);
  return { instance, selection, resolve };
}

export type ThreadPicker = {
  instance: InstanceInfo;
  selection: ModelSelection;
  choose: (next: ModelSelection) => void;
  refresh: () => Promise<void>;
};

// These are the pinned 0.1.16 web client's own modules, already loaded by the thread route.
const loadAsset = (file: string) => import(/* @vite-ignore */ "/assets/" + file + ".js");
export type ThreadClient = { document: Document; load: typeof loadAsset; setAuto?: (auto: boolean) => void };
export async function watchThread(target: Target, url: string, publish: (value?: ThreadPicker) => void,
  frame?: ThreadClient) {
  const load = frame?.load ?? loadAsset;
  const { bw: registry, Di: server, Fo: drafts, Ai: session, Pi: hasScope, wE: run } = await load("diffRendering-C4CKImKg");
  const { KS: shells, XS: commands } = await load("collapsible-W_gtMjcM");
  const { environmentId, threadId } = target;
  const configAtom = server.configValueAtom(environmentId);
  const threadAtom = shells.threadShellAtom(target);
  const sessionAtom = session.sessionStateAtom(environmentId);
  const command = commands.setModelSelection;
  if (command?.label !== "environment-data:commands:thread:set-model-selection") throw new Error("Unexpected T3 client");
  let closed = false;
  let cached: { config: Config; current: Selection; state: ReturnType<typeof pickerCatalog> } | undefined;

  function canOperate() {
    const active = frame ? frame.document.location?.href === url : window === top && location.href === url;
    return !closed && active && hasScope(environmentId, "orchestration:operate") && registry.get(threadAtom)?.id === threadId;
  }

  function read() {
    if (!canOperate()) return;
    const thread = registry.get(threadAtom);
    const config = registry.get(configAtom);
    if (!config) return;
    const draft = drafts.getState().getComposerDraft(target);
    const current = draft?.modelSelectionExplicit
      ? draft.modelSelectionByProvider[draft.activeProvider] : thread.modelSelection;
    if (!current || current.instanceId !== thread.modelSelection?.instanceId) return;
    if (!cached || cached.config !== config || cached.current !== current) {
      cached = { config, current, state: pickerCatalog(config, current) };
    }
    return cached.state;
  }

  async function choose(next: ModelSelection) {
    // A catalog change can invalidate the open menu before React replaces it.
    let modelSelection;
    try {
      modelSelection = read()?.resolve(next);
    } catch {
      return refresh();
    }
    if (!modelSelection) return;
    // Release only this pick, never the prompt or a later choice.
    const store = drafts.getState();
    store.setModelSelection(target, modelSelection, { explicit: true, replaceOptions: true });
    const pick = store.getComposerDraft(target)?.modelSelectionByProvider[next.instanceId];
    if (!pick) return;
    try {
      await run(registry, command, { environmentId, input: { threadId, modelSelection: pick } });
    } finally {
      drafts.getState().releaseModelSelection(target, pick);
    }
  }

  let shown: ReturnType<typeof pickerCatalog> | undefined;
  async function refresh() {
    if (closed) return;
    let state;
    try {
      state = read();
    } catch {
      state = undefined;
    }
    if (state === shown) return;
    shown = state;
    publish(state && { instance: state.instance, selection: state.selection, choose, refresh });
  }
  // A reload can restore the thread and catalog before the session grant arrives.
  const off = [threadAtom, configAtom, sessionAtom].map(atom => registry.subscribe(atom, refresh, { immediate: true }));
  // The menu writes a draft override for the next send. Leave the server's
  // thread mode visible and never apply a restored draft as a new choice.
  if (frame?.setAuto) drafts.getState().setRuntimeMode(target, null);
  off.push(drafts.subscribe(() => {
    const store = drafts.getState();
    const mode = store.getComposerDraft(target)?.runtimeMode;
    if (frame?.setAuto && mode != null) {
      store.setRuntimeMode(target, null);
      if (canOperate() && (mode === "full-access" || mode === "approval-required")) frame.setAuto(mode === "full-access");
    }
    void refresh();
  }));
  return () => {
    closed = true;
    for (const disconnect of off) disconnect();
  };
}
