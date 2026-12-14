import { useSyncExternalStore } from "react";
import type { InstanceInfo } from "../../../src/state/store";
export * from "../../../src/state/store";

const params = new URLSearchParams(location.search);
export const settings = params.get("screen") === "connections";
const stage = params.get("state") ?? (settings ? "paste" : "missing");
const stress = params.has("stress");
const failure = params.get("fail");
const calls = { installs: 0, starts: 0, submissions: 0, cancels: 0, invalid: 0 };
const pending = ["paste", "site", "browser"].includes(stage);
const flow = params.get("flow") ?? (pending ? stage : "paste");
const target = flow === "site" ? "codex" : "claude";
const session = new Map<string, number>();
const initial = [
  ["claude", "claudeAgent", "Claude"],
  ["codex", "codex", "Codex"],
  ["gemini", "antigravityAgent", "Gemini (Antigravity)"],
  ["grok", "grokAgent", "Grok"],
  ["muse", "museAgent", "Meta Muse"],
];
let instances: InstanceInfo[] = initial.map(([instanceId, driverKind, displayName]) => {
  const chosen = instanceId === target;
  const missing = stage === "missing" || (!chosen && (!settings || instanceId !== "codex"));
  const authenticated = !missing && (!chosen || stage === "ready");
  if (chosen && pending) session.set(instanceId, 1);
  return {
    instanceId, driverKind, displayName, models: { default: "", options: [] }, installHost: "win32",
    snapshot: missing ? { state: "unavailable" } : { state: "available", authenticated,
      account: authenticated && stress ? "long-disposable-profile-0000@example.invalid" : undefined },
    loginState: chosen && pending ? "pending" : undefined,
    install: { command: { win32: "offline-preview", linux: "offline-preview" }, logout: ["offline"],
      login: { args: ["offline"], deviceArgs: ["offline", "device"] } },
  };
});
const listeners = new Set<() => void>();
const subscribe = (update: () => void) => {
  listeners.add(update);
  return () => { listeners.delete(update); };
};
const refreshInstances = async () => { for (const update of listeners) update(); };
const dispatch = () => {};
export function useStore() {
  const rows = useSyncExternalStore(subscribe, () => instances);
  return { state: { instances: rows, bots: [], groups: [], appSettingsSection: "connections", appSettingsPage: true },
    refreshInstances, dispatch };
}

function update(id: string, change: Partial<InstanceInfo>) {
  instances = instances.map((row) => row.instanceId === id ? { ...row, ...change } : row);
  void refreshInstances();
}

function finish(id: string, generation: number) {
  if (session.get(id) !== generation) return;
  session.delete(id);
  update(id, { loginState: "complete", snapshot: { state: "available", authenticated: true } });
}

async function install(id: string) {
  if (!instances.some((row) => row.instanceId === id && row.snapshot.state === "unavailable")) {
    calls.invalid++;
    throw new Error("Invalid trial install");
  }
  calls.installs++;
  if (failure === "install" && calls.installs === 1) throw new Error("No handler registered");
  setTimeout(() => update(id, { snapshot: { state: "available", authenticated: false } }), 1200);
  return "running";
}

const methodFor = (id: string) => id === target ? flow : id === "codex" || id === "muse" ? "site" : "browser";
const capture = (id: string) => {
  const generation = session.get(id);
  if (!generation) return {};
  const url = location.origin + "/#offline";
  const method = methodFor(id);
  if (method === "paste") return { url, inputGeneration: generation };
  if (method === "site") return { url, code: "DEMO-ONLY" };
  return { url };
};

const json = (value: unknown, status = 200) => Response.json(value, { status });
const rejected = () => json({ error: "Offline preview" }, 503);
const sent = new Set<string>();
let next = 1;

async function respond(path: string, init: RequestInit = {}) {
  if (path === "/api/instances" || path === "/api/instances?refresh=1") return json({ instances });
  if (path === "/api/bots?messages=0") return json({ bots: [] });
  if (path === "/api/google-account" || path === "/api/key-uses") return json({});
  if (path.startsWith("/api/usage/board")) return json({
    version: 1, revision: next, full: true,
    engines: instances.map(({ instanceId: id, displayName, snapshot }) => ({
      base: id, engine: id, accounts: [{ id, signIn: snapshot.authenticated ? "signed-in" : "signed-out",
        name: stress ? displayName + " · 프로젝트 테스트 환경 · Long disposable profile" : displayName + " 1",
        number: 1, nickname: null, workers: [] }],
    })),
  });
  const match = /^\/api\/(accounts|instances)\/([\w-]+)\/sign-in(\/code)?$/.exec(path);
  if (!match || !instances.some((row) => row.instanceId === match[2])) return rejected();
  const [, resource, id, code] = match;
  if (resource === "accounts" && !code && !init.method) return json(sent.has(id) ? {} : capture(id));
  if (resource === "instances" && init.method === "DELETE") {
    calls.cancels++;
    session.delete(id);
    sent.delete(id);
    update(id, { loginState: "cancelled" });
    return json({});
  }
  if (resource === "instances" && init.method === "POST") {
    calls.starts++;
    if (failure === "start" && calls.starts === 1) return rejected();
    session.set(id, ++next);
    sent.delete(id);
    update(id, { loginState: "pending" });
    return json(capture(id));
  }
  if (resource === "accounts" && code && init.method === "POST") {
    const { code: value, generation } = JSON.parse(String(init.body));
    if (session.get(id) !== generation || sent.has(id) || methodFor(id) !== "paste" || !value?.trim()) {
      calls.invalid++;
      return json({}, 409);
    }
    calls.submissions++;
    if (failure === "submit" && calls.submissions === 1) return rejected();
    sent.add(id);
    setTimeout(() => finish(id, generation), 1250);
    return json({});
  }
  return rejected();
}

Object.assign(window, { fetch: respond, setupTrial: calls });
if (!window.matchMedia("(pointer: coarse)").matches) {
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall: install } });
}
Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {
  if (failure === "install") throw new Error("Offline clipboard");
} } });
window.open = () => null;
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element && event.target.closest("a");
  if (!link) return;
  event.preventDefault();
  if (link.hash !== "#offline") return;
  const id = link.closest<HTMLElement>("[data-engine-connect]")?.dataset.engineConnect
    ?? link.closest<HTMLElement>("[data-engine-row]")?.dataset.engineRow;
  if (id && methodFor(id) !== "paste" && session.has(id)) finish(id, session.get(id)!);
}, true);
document.addEventListener("auxclick", (event) => event.preventDefault(), true);
