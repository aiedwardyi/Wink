// @vitest-environment happy-dom
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { ErrorRow } from "../src/components/ChatView";
import { I18nProvider } from "../src/lib/i18n";
import { AccountService } from "./accounts.ts";
import { createAccountRuntime } from "./account-runtime.ts";
import { createAccountRoutes } from "./account-routes.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { Store } from "./store.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { createUsageRefresh } from "./usage-refresh.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const registries: ProviderRegistry[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.disposeAll()));
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("Use other ChatGPT account picks a spare the Main route accepts for every visible chat on the profile", async () => {
  const root = join(DATA_DIR, `limit-card-main-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  const bases: InstanceConfigMap = { codex: { driver: "codex" } };
  const accounts = new AccountService(root, () => bases);
  const added = [];
  for (let i = 0; i < 2; i++) added.push(await accounts.identify((await accounts.add("codex")).id, `identity-${i}`));
  const fake = makeFakeDriver({ kind: "codex", effortLevels: ["low", "medium", "high"] }).driver;
  const create = fake.create;
  fake.create = async (input) => ({ ...await create(input), account: input.account,
    models: { ...fake.models, options: fake.models.options.map((option) => ({ ...option })) },
    snapshot: async () => ({ state: "available", authenticated: true, accountIdentity: accounts.get(input.instanceId)?.identity }),
  });
  const registry = new ProviderRegistry([fake]);
  registries.push(registry);
  const configs = () => instanceConfigs({ instances: bases }, accounts.snapshot);
  await registry.load(configs());
  const providers = new ProviderReload(registry, new EventBus(() => {}), configs());
  const store = new Store(() => ({ instanceId: "codex", model: "codex-1", mode: "automatic" }));
  store.bots.length = 0;
  store.groups.length = 0;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({ count: 0, unknown: 0, generations: {} })));
  const controller = createAccountRuntime({ accounts, registry, providers, store, reload: () => providers.reload(configs()), changed: vi.fn(),
    rateLimits: new Map(), saveRateLimits: () => {}, usage: createUsageRefresh(), availability: new Map(),
    invalidateWaits: vi.fn(), botActive: () => false, terminal: () => ({ url: "http://127.0.0.1:1", token: "fixture" }), configBusy: vi.fn(() => false) });
  const useDefault = async (id: string) => {
    const req = Object.assign(Readable.from(["{}"]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
    let status = 0;
    const res = { writeHead: (code: number) => { status = code; }, end: () => {} } as unknown as ServerResponse;
    await createAccountRoutes(controller, registry)(req, res, "POST", `/api/accounts/${id}/default`, "pc:");
    return status;
  };
  // B has the most room but only Sol; C has less room and both models. A visible Astra chat shares the profile.
  const [spareB, spareC] = added;
  const sol = "gpt-6.2-sol", astra = "gpt-6.2-astra";
  const selection = { instanceId: "codex", model: sol, effort: "high" } as const;
  for (const [id, models] of [["codex", [sol, astra]], [spareB!.id, [sol]], [spareC!.id, [sol, astra]]] as const) {
    Object.assign(registry.get(id)!.models, { default: models[0], options: models.map((model) => ({ id: model, label: model })) });
  }
  store.createBot({ name: "Sol chat", modelSelection: selection });
  store.createBot({ name: "Astra chat", modelSelection: { ...selection, model: astra } });
  const reset = Date.now() + 4 * 24 * 3_600_000;
  const used = (id: string) => id === spareB!.id ? 10 : id === spareC!.id ? 40 : 100;
  const instances = controller.bots!.accountInstances(await registry.describeCached()).map((row) => ({
    ...row, rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: used(row.instanceId), resetsAt: reset }] },
  }));
  const clicked = vi.fn();
  localStorage.setItem("omb-locale", "en");
  const host = document.createElement("div");
  document.body.append(host);
  const view = createRoot(host);
  await act(async () => view.render(createElement(I18nProvider, null, createElement(ErrorRow, {
    botId: "bot", message: "Usage limit reached.", usageLimit: { resetsAt: null, instanceId: "codex" }, instances, selection, bots: store.bots, onSwitch: clicked,
    usageWait: { id: "wait", ownerDeviceId: "pc-a", state: "waiting", resumesAt: reset, weekly: true, cancelable: true },
  }))));
  try {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-usage-switch]")!.click());
    const picked = clicked.mock.calls[0]![0].instanceId;
    expect(picked).toBe(spareC!.id);
    expect(await useDefault(picked)).toBe(200);
  } finally {
    await act(async () => view.unmount());
    host.remove();
  }
});
