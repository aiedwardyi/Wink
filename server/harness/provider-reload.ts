import type { InstanceConfigMap, ProviderInstance } from "../contracts.ts";
import { EventBus } from "./bus.ts";
import { ProviderRegistry } from "./registry.ts";

export class ProviderReload {
  private loaded = new Map<string, string>();
  private desired: InstanceConfigMap;
  private active = new Map<string, { instance: ProviderInstance; owner?: object }>();
  private pending = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  private queue: Promise<void> = Promise.resolve();
  private registry: ProviderRegistry;
  private bus: EventBus;

  constructor(registry: ProviderRegistry, bus: EventBus, configs: InstanceConfigMap) {
    this.registry = registry;
    this.bus = bus;
    this.desired = configs;
    for (const [id, config] of Object.entries(configs)) this.loaded.set(id, JSON.stringify(config));
  }

  /** Current instance for a dispatch; one captured before an await may already be disposed. */
  started(threadId: string, instanceId: string, owner?: object): ProviderInstance | null {
    if (this.registry.accountBlocked(instanceId)) return null;
    const live = this.registry.get(instanceId);
    if (live) this.active.set(threadId, { instance: live, owner });
    return live;
  }

  inUse(instanceId: string): boolean { return [...this.active.values()].some((entry) => entry.instance.instanceId === instanceId); }
  current(threadId: string): ProviderInstance | null { return this.active.get(threadId)?.instance ?? null; }

  settled(threadId: string, owner?: object) {
    const active = this.active.get(threadId);
    if (!active || (owner && active.owner !== owner)) return false;
    this.active.delete(threadId);
    if (this.pending.has(active.instance.instanceId) || this.registry.retiring.has(active.instance)) void this.reload(this.desired).catch(console.error);
    return true;
  }

  wait(instanceId: string): Promise<void> {
    return this.pending.get(instanceId)?.promise ?? Promise.resolve();
  }

  reload(configs: InstanceConfigMap): Promise<void> {
    this.desired = configs;
    for (const id of new Set([...this.loaded.keys(), ...Object.keys(configs)])) {
      if (this.loaded.get(id) === (configs[id] ? JSON.stringify(configs[id]) : undefined)) continue;
      if (this.pending.has(id)) continue;
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      this.pending.set(id, { promise, resolve });
    }
    const next = this.queue.then(() => this.apply());
    this.queue = next.catch(() => {});
    return next;
  }

  private async apply() {
    const configs = this.desired;
    // A peer can need the new sign-in before its caller lets go of the old one.
    const changed = [...this.pending.keys()].filter((id) => !this.inUse(id) || this.registry.geminiAuthChanged(id, configs[id]));
    const replacements: InstanceConfigMap = {};
    const previous = changed.flatMap((id) => {
      const live = this.registry.get(id);
      if (configs[id] && this.loaded.get(id) !== JSON.stringify(configs[id])) replacements[id] = configs[id];
      return live ? [live] : [];
    });
    if (Object.keys(replacements).length) await this.registry.load(replacements);
    for (const id of changed) {
      if (!configs[id]) this.registry.remove(id);
    }
    const replaced = changed.filter((id) => this.loaded.get(id) !== (configs[id] ? JSON.stringify(configs[id]) : undefined));
    const retiring = this.registry.retiring;
    for (const instance of previous) if (replaced.includes(instance.instanceId)) retiring.add(instance);
    const held = new Set([...this.active.values()].map((entry) => entry.instance));
    const done = [...retiring].filter((instance) => !held.has(instance));
    if (replaced.length || done.length) {
      for (const instance of done) retiring.delete(instance);
      this.bus.detachAll();
      this.bus.attach([...this.registry.instances(), ...retiring]);
      await Promise.allSettled(done.map((instance) => instance.dispose()));
    }
    for (const id of changed) {
      const config = configs[id];
      if (config) this.loaded.set(id, JSON.stringify(config));
      else this.loaded.delete(id);
      if (this.loaded.get(id) !== (this.desired[id] ? JSON.stringify(this.desired[id]) : undefined)) continue;
      this.pending.get(id)?.resolve();
      this.pending.delete(id);
    }
  }
}
