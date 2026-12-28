// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeIdentityCanary, scanForCanary, type IdentityCanary } from "@/lib/identity-canary";
import { usageBoardFixture } from "@/lib/usage-board.fixture";
import type { UsageBoard } from "@/lib/usage-board";
import { usageOrderHost } from "@/lib/usage-order.test-host";
import type { AppSettingsSection, InstanceInfo } from "@/state/store";

let m: {
  store: typeof import("@/state/store");
  connections: typeof import("./AccountConnections");
  settings: typeof import("./SettingsModal");
  i18n: typeof import("@/lib/i18n");
  client: typeof import("@/lib/usage-board-client");
};
let root: Root;
let host: HTMLDivElement;
let store: ReturnType<typeof m.store.useStore>;
let canary: IdentityCanary;
let board: UsageBoard;
let accounts: InstanceInfo[];
let reply: (() => Promise<Response>) | null;
let boardReply: (() => Promise<Response>) | null;
let mutationReply: (() => Promise<Response>) | null;
let routes: Record<string, unknown>;
let calls: { path: string; init?: RequestInit }[];
let wink: ReturnType<typeof usageOrderHost>;
const matchMedia = window.matchMedia;
const row = () => host.querySelector<HTMLElement>('[data-connection-account="claude"]');
const button = (label: string, scope: ParentNode | null = host) => [...(scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((node) => node.textContent === label);
const settle = () => act(async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
async function click(node: HTMLElement | null | undefined) {
  expect(node, "control to click").toBeTruthy();
  await act(async () => node!.click());
  await settle();
}
async function input(value: string) {
  const node = host.querySelector<HTMLInputElement>('[data-account-name-editor] input');
  expect(node, "nickname input").not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function Capture({ settings }: { settings: boolean }) {
  store = m.store.useStore();
  return settings ? createElement(m.settings.SettingsModal) : createElement(m.connections.AccountConnections, { accounts, reload: store.refreshInstances });
}
async function mount({ phone = false, locale = "en", settings = false }: { phone?: boolean; locale?: "en" | "ko"; settings?: boolean } = {}) {
  window.matchMedia = ((query: string) => ({ matches: phone && (query.includes("max-width") || query.includes("pointer: coarse")), media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  m.i18n.persistPreference(locale);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(m.i18n.I18nProvider, null,
    createElement(m.store.StoreProvider, null, createElement(Capture, { settings })))));
  await act(async () => {
    store.dispatch({ type: "instances", instances: accounts });
    if (settings) store.dispatch({ type: "toggleAppSettings", section: "connections", open: true });
  });
  await settle();
}
async function unmount() {
  await act(async () => root.unmount());
  host.remove();
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  canary = makeIdentityCanary();
  board = structuredClone(usageBoardFixture);
  accounts = board.engines[0]!.accounts.map((account): InstanceInfo => ({
    instanceId: account.id, accountOf: "claude", accountMain: account.main, accountState: "ready",
    driverKind: "claudeAgent", displayName: "Claude", models: { default: "model", options: [] },
    // Every row signs in with the same address, so each shows its slot number after the email's name.
    snapshot: { state: "available", authenticated: true, account: canary.address },
    install: { login: { args: ["login"], deviceArgs: ["login", "--device"] } },
  }));
  calls = [];
  wink = usageOrderHost();
  reply = null;
  boardReply = null;
  mutationReply = null;
  routes = {};
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push({ path, init });
    if (path in routes) return Response.json(routes[path]);
    if (path.startsWith("/api/usage/board")) return boardReply ? boardReply() : Response.json(structuredClone(board));
    const order = wink.answer(path, init);
    if (order) return Response.json(await order);
    if (path.endsWith("/name")) return reply ? reply() : Response.json({ id: "claude", number: 1, nickname: "Studio", name: "Studio" });
    if (path === "/api/accounts" && init?.method === "POST" && mutationReply) return mutationReply();
    return new Promise<Response>(() => {});
  }));
  m = { store: await import("@/state/store"), connections: await import("./AccountConnections"), settings: await import("./SettingsModal"),
    i18n: await import("@/lib/i18n"), client: await import("@/lib/usage-board-client") };
});
afterEach(async () => {
  if (host?.isConnected) await unmount();
  document.body.replaceChildren();
  window.matchMedia = matchMedia;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["en", "ko"] as const)("marks a promo account in Connections: %s", async (locale) => {
  const codex = board.engines.find((engine) => engine.engine === "codex")!;
  Object.assign(codex.accounts[0]!, { codexPromo: true });
  accounts = codex.accounts.map((account) => ({ ...accounts[0]!, instanceId: account.id, accountOf: "codex", driverKind: "codex", displayName: "Codex" }));
  await mount({ locale });
  const row = host.querySelector('[data-connection-account="codex"]');
  expect(row?.textContent).toContain(locale === "en" ? "Codex can't use this key's free credit" : "Codex는 이 키의 무료 크레딧을 쓸 수 없어요");
});

it("keeps account identities inside Connections account rows", async () => {
  for (const [phone, locale] of [[false, "en"], [true, "en"], [false, "ko"], [true, "ko"]] as const) {
    await mount({ phone, locale, settings: true });
    const scan = () => {
      const rows = [...host.querySelectorAll<HTMLElement>("[data-connection-account]")];
      expect(rows, "scoped Connections account rows").toHaveLength(3);
      for (const account of rows) {
        expect(scanForCanary(canary, account).filter((hit) => hit.where !== "text"), "identity is text only").toEqual([]);
      }
      const clone = document.body.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("[data-connection-account]").forEach((node) => node.remove());
      expect(scanForCanary(canary, clone), "outside account rows").toEqual([]);
    };
    scan();
    for (const node of host.querySelectorAll<HTMLElement>("button, svg")) {
      await act(async () => {
        node.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        node.focus();
        node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
      });
      scan();
    }
    if (phone) await click(row()!.querySelector<HTMLElement>('[data-connection-menu]'));
    await click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
    expect(host.querySelector<HTMLInputElement>("[data-account-name-editor] input")!.value).toBe("");
    expect(scanForCanary(canary, host.querySelector("[data-account-name-editor]")!)).toEqual([]);
    await input("Studio");
    reply = async () => Response.json({ code: "taken", error: canary.address }, { status: 400 });
    await click(button(locale === "en" ? "Save" : "저장"));
    scan();
    await click(button(locale === "en" ? "Cancel" : "취소", host.querySelector("[data-account-name-editor]")!));
    mutationReply = async () => Response.json({ error: `Busy ${canary.address} ${canary.local} ${canary.domain}` }, { status: 409 });
    await click(button(locale === "en" ? "Add Account" : "계정 추가"));
    expect(host.querySelector('[role="alert"]'), "Add Account failure").not.toBeNull();
    scan();
    for (const section of ["usage", "general", "account", "companion", "themes", "team", "models-index", "shortcuts"] satisfies AppSettingsSection[]) {
      await act(async () => store.dispatch({ type: "toggleAppSettings", section, open: true }));
      await settle();
      const clone = document.body.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("[data-account-email], [data-account-email-name]").forEach((el) => { el.textContent = ""; });
      expect(scanForCanary(canary, clone), `${section}, phone=${phone}, ${locale}`).toEqual([]);
    }
    await unmount();
  }
});

it.each([false, true])("names a row without a nickname by its email in Connections (phone=%s)", async (phone) => {
  accounts[1] = { ...accounts[1]!, snapshot: { ...accounts[1]!.snapshot, account: canary.address } };
  accounts[2] = { ...accounts[2]!, snapshot: { ...accounts[2]!.snapshot, account: undefined } };
  board.engines[0]!.accounts[2]!.nickname = null;
  board.engines[0]!.accounts[2]!.name = "Claude 3";
  await mount({ phone });
  const name = (account: InstanceInfo) => host.querySelector(`[data-connection-account="${account.instanceId}"] [data-edit-name]`)?.textContent;
  expect(name(accounts[0]!), "an email part two accounts share carries the slot number").toBe(`${canary.local} 1`);
  expect(name(accounts[1]!)).toBe(`${canary.local} 2`);
  expect(name(accounts[2]!), "no email known: the board name").toBe("Claude 3");
  expect(row()?.getAttribute("aria-label") ?? "", "labels keep the board name").not.toContain(canary.local);
});

it.each([false, true])("names accounts in its messages the way their rows do (phone=%s)", async (phone) => {
  const emails = ["ana@example.com", "ben@example.com", "cho@example.com"];
  accounts = accounts.map((account, i) => ({ ...account, snapshot: { ...account.snapshot, account: emails[i] } }));
  const second = accounts[1]!.instanceId;
  routes["/api/accounts/claude/destination"] = { destinationId: second };
  await mount({ phone });
  const name = (id: string) => host.querySelector(`[data-connection-account="${id}"] [data-edit-name]`)?.textContent;
  expect(accounts.map(({ instanceId }) => name(instanceId))).toEqual(["ana", "ben", "Studio"]);
  if (phone) await click(row()!.querySelector<HTMLElement>("[data-connection-menu]"));
  await click(button("Sign Out", row()));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog?.textContent).toContain("Sign out and move bots to ben?");
  await click(button("Cancel", dialog));
  mutationReply = async () => Response.json({ id: "duplicate" });
  routes["/api/accounts/duplicate/sign-in"] = { state: "duplicate", existingId: second };
  await click(button("Add Account"));
  expect(host.querySelector("[data-existing-account]")?.textContent).toBe("Already added: ben");
  expect(document.body.textContent).not.toContain("Claude 2");
});

it.each(["signed-out", "unknown"] as const)("keeps each row's email name when an earlier account is %s", async (signIn) => {
  accounts = accounts.map((account, i) => ({ ...account, snapshot: { ...account.snapshot, account: `dad@${"abc"[i]}.example.com` } }));
  board.engines[0]!.accounts[2]!.nickname = null;
  board.engines[0]!.accounts[2]!.name = "Claude 3";
  await mount();
  const names = () => accounts.map(({ instanceId }) => host.querySelector(`[data-connection-account="${instanceId}"] [data-edit-name]`)?.textContent);
  expect(names()).toEqual(["dad 1", "dad 2", "dad 3"]);
  board.engines[0]!.accounts[0]!.signIn = signIn;
  board.revision++;
  accounts = accounts.map((account, i) => i ? account : { ...account, accountState: signIn === "unknown" ? "pending" : "stopped",
    snapshot: { ...account.snapshot, authenticated: undefined, account: undefined } });
  await act(async () => {
    store.dispatch({ type: "instances", instances: accounts });
    m.client.usageBoardFrame(board.revision);
  });
  await settle();
  expect(names().slice(1), "no name passes to another account").toEqual(["dad 2", "dad 3"]);
});

it("renames an account through the names API", async () => {
  await mount();
  expect(row()?.querySelector("[data-edit-name]")?.textContent).toBe(`${canary.local} 1`);
  expect(row()?.querySelector("[data-tile]")).toBeNull();
  await click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
  await input("  Studio  ");
  await click(button("Save"));
  expect(calls.find(({ path }) => path.endsWith("/name"))).toMatchObject({ path: "/api/accounts/claude/name", init: { method: "POST", body: '{"nickname":"Studio"}' } });
  expect(row()?.textContent).toContain("Studio");
  expect(host.querySelector("[data-account-name-editor]")).toBeNull();
  board.engines[0]!.accounts[0]!.nickname = "Remote";
  board.engines[0]!.accounts[0]!.name = "Remote";
  board.revision++;
  await act(async () => m.client.usageBoardFrame(board.revision));
  await settle();
  expect(row()?.textContent).toContain("Remote");
  expect(row()?.textContent).not.toContain("Studio");
  expect(calls.some(({ path }) => path === "/api/accounts")).toBe(false);
});

it.each([false, true])("returns focus to the rename opener after Save, Cancel and Escape (phone=%s)", async (phone) => {
  await mount({ phone });
  for (const inline of phone ? [true, false] : [true]) {
    for (const action of ["Save", "Cancel", "Escape"]) {
      if (!inline && phone) await click(row()!.querySelector<HTMLElement>("[data-connection-menu]"));
      await click(inline ? row()!.querySelector<HTMLElement>("[data-edit-name]") : button("Name", row()!));
      if (action === "Escape") await act(async () => host.querySelector<HTMLInputElement>("[data-account-name-editor] input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      else await click(button(action, host.querySelector("[data-account-name-editor]")));
      const target = row()!.querySelector(inline ? "[data-edit-name]" : "[data-connection-menu]");
      expect(document.activeElement, `${inline ? "inline" : "Name action"}: ${action}`).toBe(target);
    }
  }
});

it.each([[false, "en"], [false, "ko"], [true, "en"], [true, "ko"]] as const)("shows no number tile on an unnamed account row (phone=%s, %s)", async (phone, locale) => {
  await mount({ phone, locale });
  expect(host.querySelectorAll("[data-connection-account]").length).toBeGreaterThan(1);
  expect(host.querySelector("[data-tile], [data-account-number]")).toBeNull();
  expect(row()?.querySelector("[data-edit-name]")?.textContent).toBe(`${canary.local} 1`);
  expect(row()?.querySelector("[data-account-head] > div > div")?.firstElementChild?.getAttribute("data-edit-name")).toBe("");
});

it.each([false, true])("shows no number tile on a named account row (phone=%s)", async (phone) => {
  board.engines[0]!.accounts[0]!.nickname = "Studio";
  board.engines[0]!.accounts[0]!.name = "Studio";
  await mount({ phone });
  expect(row()?.querySelector("[data-edit-name]")?.textContent).toBe("Studio");
  expect(host.querySelector("[data-tile], [data-account-number]")).toBeNull();
});

it.each(["en", "ko"] as const)("renders each email as plain text, not a control, in %s", async (locale) => {
  await mount({ locale });
  const emails = [...host.querySelectorAll<HTMLElement>("[data-account-email]")];
  expect(emails).toHaveLength(accounts.length);
  for (const email of emails) {
    expect(email.textContent).toBe(canary.address);
    expect(email.closest("button")).toBeNull();
    expect(email.hasAttribute("title")).toBe(false);
  }
});

it("clears a nickname with an empty name", async () => {
  board.engines[0]!.accounts[0]!.nickname = "Studio";
  board.engines[0]!.accounts[0]!.name = "Studio";
  reply = async () => Response.json({ id: "claude", number: 1, nickname: null, name: "Claude 1" });
  await mount();
  await click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
  expect(host.querySelector<HTMLInputElement>("[data-account-name-editor] input")!.value).toBe("Studio");
  await input("   ");
  await click(button("Save"));
  expect(calls.find(({ path }) => path.endsWith("/name"))?.init?.body).toBe('{"nickname":null}');
  expect(row()?.querySelector("[data-edit-name]")?.textContent, "back to the email's name at once").toBe(`${canary.local} 1`);
});

it.each([["codex", "codex", "Codex"], ["grok", "grokAgent", "Grok"], ["gemini", "antigravityAgent", "Gemini"]])("renames a %s account through its own route", async (id, driverKind, displayName) => {
  accounts = [{ ...accounts[0]!, instanceId: id, accountOf: id, driverKind, displayName }];
  reply = async () => Response.json({ id, number: 1, nickname: "Studio", name: "Studio" });
  await mount();
  await click(host.querySelector<HTMLElement>("[data-edit-name]"));
  await input("Studio");
  await click(button("Save"));
  expect(calls.find(({ path }) => path.endsWith("/name"))?.path).toBe(`/api/accounts/${id}/name`);
  expect(host.querySelector(`[data-connection-account="${id}"]`)?.textContent).toContain("Studio");
});

it.each([["Cancel", true], ["Escape", true], ["Cancel", false]] as const)("says nothing about a refusal that comes after %s (new words: %s)", async (way, retyped) => {
  board.engines[0]!.accounts[0]!.nickname = "Fern";
  await mount();
  const edit = () => click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
  const field = () => host.querySelector<HTMLInputElement>("[data-account-name-editor] input")!;
  await edit();
  await input("a".repeat(25));
  let refuse!: () => void;
  reply = () => new Promise((resolve) => { refuse = () => resolve(Response.json({ code: "too-long" }, { status: 400 })); });
  await click(button("Save"));
  if (way === "Escape") await act(async () => field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  else await click(button(way, host.querySelector("[data-account-name-editor]")));
  if (retyped) {
    await edit();
    await input("Moss");
  }
  await act(async () => refuse());
  await settle();
  if (!retyped) await edit();
  expect(field().value).toBe(retyped ? "Moss" : "Fern");
  expect(field().getAttribute("aria-invalid")).toBe("false");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  reply = async () => Response.json({ code: "taken" }, { status: 400 });
  await click(button("Save"));
  expect(host.querySelector('[role="alert"]')?.textContent, "the next refusal is said again").toBeTruthy();
});

it("holds update reload while a name save is pending", async () => {
  const { reloadHeld } = await import("@/lib/reload-hold");
  await mount();
  await click(host.querySelector<HTMLElement>("[data-edit-name]"));
  await input("Studio");
  let finish!: (response: Response) => void;
  reply = () => new Promise((resolve) => { finish = resolve; });
  await click(button("Save"));
  try { expect(reloadHeld(), "the names mutation holds the update reload").toBe(true); }
  finally {
    await act(async () => finish(Response.json({ id: "claude", number: 1, nickname: "Studio", name: "Studio" })));
    await settle();
  }
  expect(reloadHeld()).toBe(false);
});

it.each([["gemini", "geminiAgent"], ["muse", "museAgent"]])("offers no Name control for %s even with a board row", async (id, driverKind) => {
  if (id === "muse") board.engines.push({ engine: "muse", base: id!, mainId: id!, events: [],
    accounts: [{ ...board.engines[0]!.accounts[0]!, id: id!, nickname: null, name: "Muse" }] });
  accounts = [{ ...accounts[0]!, instanceId: id!, accountOf: id!, driverKind: driverKind!, displayName: id! }];
  await mount();
  expect(host.querySelector("[data-edit-name]")?.textContent, "the board row is present").not.toBe("");
  expect(button("Name")).toBeUndefined();
  expect(host.querySelector<HTMLButtonElement>("[data-edit-name]")?.disabled).toBe(true);
});

const errors = [
  ["too-long", "Use 24 characters or fewer", "24자 이내로 입력하세요"],
  ["invalid-character", "This name contains a character that is not allowed", "이름에 사용할 수 없는 문자가 있어요"],
  ["taken", "This name is already used for this engine", "이 엔진에서 이미 사용 중인 이름이에요"],
  ["reserved", "Choose a different name", "다른 이름을 입력하세요"],
  ["unknown-account", "This account is no longer available", "이 계정은 더 이상 사용할 수 없어요"],
] as const;
it.each(["en", "ko"] as const)("shows each names API error in en and ko (%s)", async (locale) => {
  await mount({ locale });
  await click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
  await input("Studio");
  for (const [code, en, ko] of errors) {
    reply = async () => Response.json({ code, error: canary.address }, { status: code === "unknown-account" ? 404 : 400 });
    await click(button(locale === "en" ? "Save" : "저장"));
    expect(host.querySelector('[role="alert"]')?.textContent, code).toBe(locale === "en" ? en : ko);
    expect(scanForCanary(canary, host.querySelector("[data-account-name-editor]")!)).toEqual([]);
  }
});

it("hides the name editor until the board holds the account", async () => {
  boardReply = () => new Promise(() => {});
  await mount();
  expect(host.querySelector<HTMLButtonElement>("[data-edit-name]")?.disabled).toBe(true);
  expect(host.querySelector("[data-tile]")).toBeNull();
  expect(host.textContent).toContain(canary.address);
  await unmount();
  vi.resetModules();
  m.connections = await import("./AccountConnections");
  m.store = await import("@/state/store");
  m.i18n = await import("@/lib/i18n");
  boardReply = async () => Response.json({ error: "not found" }, { status: 404 });
  await mount();
  expect(host.querySelector<HTMLButtonElement>("[data-edit-name]")?.disabled).toBe(true);
  expect(host.querySelector("[data-tile]")).toBeNull();
  await unmount();
  vi.resetModules();
  m.connections = await import("./AccountConnections");
  m.store = await import("@/state/store");
  m.i18n = await import("@/lib/i18n");
  boardReply = null;
  board.engines[0]!.accounts = board.engines[0]!.accounts.slice(1);
  await mount();
  expect(row()?.querySelector<HTMLButtonElement>("[data-edit-name]")?.disabled).toBe(true);
  expect(row()?.querySelector("[data-tile]") ?? null).toBeNull();
  expect(host.querySelector<HTMLButtonElement>(`[data-connection-account="${accounts[1]!.instanceId}"] [data-edit-name]`)?.disabled).toBe(false);
});

it.each([false, true])("shows no second copy when the email is tapped (phone=%s)", async (phone) => {
  await mount({ phone });
  const email = row()!.querySelector<HTMLElement>("[data-account-email]")!;
  const copies = () => row()!.textContent!.split(canary.address).length - 1;
  expect(copies()).toBe(1);
  await act(async () => {
    email.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    email.click();
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(copies()).toBe(1);
  expect(row()!.querySelector("[data-edit-name]")?.textContent).toBe(`${canary.local} 1`);
  expect(row()!.querySelector("[aria-expanded=true]")).toBeNull();
});

it.each([false, true])("gives the address its own line under the name on a phone (phone=%s)", async (phone) => {
  await mount({ phone });
  const email = row()!.querySelector<HTMLElement>("[data-account-head] [data-account-email]")!;
  expect(email.textContent).toBe(canary.address);
  expect(email.previousElementSibling?.querySelector("[data-edit-name]")?.textContent).toBe(`${canary.local} 1`);
  expect(email.classList.contains("usage-email"), "Usage's full-width address line").toBe(true);
  if (!phone) {
    expect(row()!.querySelector("[data-connection-menu]")).toBeNull();
    return;
  }
  const more = row()!.querySelector<HTMLElement>("[data-connection-menu]")!;
  expect(more.closest(".usage-control")?.contains(email), "the address runs under the more button").toBe(false);
  expect(more.querySelector("svg"), "an icon, not a text glyph").not.toBeNull();
  expect(more.textContent).toBe("");
});

it("keeps a signed-out account's editor on its name row", async () => {
  accounts[0]!.snapshot.authenticated = false;
  await mount();
  await click(row()!.querySelector<HTMLElement>("[data-edit-name]"));
  const nameLine = row()!.querySelector("[data-account-name-editor]")!.parentElement!;
  expect(nameLine.querySelector("[data-account-name-editor] input")).not.toBeNull();
});

it.each([true, false])("renames by name without a desktop Name action (ready=%s)", async (ready) => {
  accounts[0]!.snapshot.authenticated = ready;
  await mount();
  expect(button("Name", row()!)).toBeUndefined();
  const opener = row()!.querySelector<HTMLButtonElement>("button[data-edit-name]");
  expect(opener?.disabled).toBe(false);
  await click(opener);
  expect(row()!.querySelector("[data-account-name-editor] input")).not.toBeNull();
  await click(button("Cancel"));
  expect(document.activeElement).toBe(row()!.querySelector("[data-edit-name]"));
});

it("persists Connections order in Usage and brings Usage changes back", async () => {
  await mount({ settings: true });
  const ids = accounts.map((account) => account.instanceId);
  const connectionOrder = () => [...host.querySelectorAll<HTMLElement>("[data-connection-account]")].map((node) => node.dataset.connectionAccount);
  const usageOrder = () => [...host.querySelectorAll<HTMLElement>('[data-usage-base="claude"] [data-account-row]')].map((node) => node.dataset.accountRow);
  const move = async (node: Element | null, key: string) => {
    expect(node, "shared reorder row").toBeTruthy();
    await act(async () => node!.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true })));
  };
  await move(row(), "ArrowDown");
  const changed = [ids[1], ids[0], ids[2]];
  expect(connectionOrder()).toEqual(changed);
  await settle();
  expect(wink.orders?.claude).toEqual(changed);
  await act(async () => store.dispatch({ type: "toggleAppSettings", section: "usage", open: true }));
  await settle();
  expect(usageOrder()).toEqual(changed);
  await move(host.querySelector(`[data-account-row="${ids[0]}"]`), "ArrowUp");
  expect(usageOrder()).toEqual(ids);
  await act(async () => store.dispatch({ type: "toggleAppSettings", section: "connections", open: true }));
  await settle();
  expect(connectionOrder()).toEqual(ids);
  await move(row(), "ArrowDown");
  await unmount();
  await mount({ settings: true });
  expect(connectionOrder()).toEqual(changed);
});

it.each([
  ["signed-out", "Sign In", {}],
  ["still signing in", "Cancel", { loginState: "pending" }],
] as const)("keeps one menu, on the name row, for a %s named account on a phone", async (_state, action, signIn) => {
  Object.assign(accounts[0]!, { snapshot: { state: "available", authenticated: false }, ...signIn });
  await mount({ phone: true });
  const menus = row()!.querySelectorAll<HTMLElement>("[data-connection-menu]");
  expect(menus, `no second menu floating over ${action}`).toHaveLength(1);
  expect(menus[0]!.closest(".absolute"), "the menu is not an overlay").toBeNull();
  let line = menus[0]!.parentElement;
  while (line && line !== row() && !line.textContent?.includes("Claude 1")) line = line.parentElement;
  expect(line, "it sits on the name row, not on the account as a whole").not.toBe(row());
  expect(button(action, row()), `${action} shows`).toBeTruthy();
  // ${action} takes its own slot beside the menu, in the head's one control box, as Sign Out does on a signed-in row.
  expect(button(action, row())!.closest(".usage-control"), `${action} sits in the menu's slot`).toBe(menus[0]!.parentElement);
});

it.each([[false, "en"], [true, "ko"]] as const)("gives a signed-out row a signed-in row's head, with Remove beside Sign In on desktop and in the phone menu, and drops it once the board folds it (phone=%s, %s)", async (phone, locale) => {
  const [remove, signIn, signOut] = locale === "en" ? ["Remove", "Sign In", "Sign Out"] : ["제거", "로그인", "로그아웃"];
  Object.assign(accounts[0]!, { accountMain: false, snapshot: { state: "available", authenticated: false } });
  accounts[1]!.accountMain = true;
  const fetchMock = vi.mocked(fetch);
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => String(url).endsWith("/sign-out") ? (calls.push({ path: String(url), init }), Response.json({})) : answer(url, init));
  await mount({ phone, locale });
  const other = host.querySelector<HTMLElement>('[data-connection-account]:not([data-connection-account="claude"])')!;
  // Same head as the signed-in row: name line, the status where the address goes, the controls in its one slot.
  expect(row()!.querySelectorAll("[data-account-head]")).toHaveLength(1);
  expect(row()!.querySelector("[data-account-email]")?.textContent).toBe(locale === "en" ? "Signed out." : "로그아웃됨");
  const slot = (node: HTMLElement) => [...node.querySelectorAll<HTMLButtonElement>(".usage-control > button")].map((button) => button.dataset.connectionMenu === undefined ? button.textContent : "…");
  if (phone) {
    expect(slot(row()!)).toEqual([signIn, "…"]);
    expect(slot(other)).toEqual(["…"]);
    await click(other.querySelector<HTMLElement>("[data-connection-menu]"));
    expect([...other.querySelectorAll("[data-fold] button")].map((button) => button.textContent)).not.toContain(remove);
    await click(row()!.querySelector<HTMLElement>("[data-connection-menu]"));
    const items = [...row()!.querySelectorAll<HTMLButtonElement>("[data-fold] button")];
    expect(items.map((button) => button.textContent).at(-1)).toBe(remove);
    // The menu row holds the same kind of buttons in the same container as a signed-in row's menu.
    expect(items.at(-1)!.parentElement!.className).toBe(other.querySelector("[data-fold] button")!.parentElement!.className);
    await click(items.at(-1));
  } else {
    expect(row()!.querySelector("[data-connection-menu]")).toBeNull();
    expect(slot(row()!)).toEqual([remove, signIn]);
    expect(slot(other)).toEqual([signOut]);
    expect(button(remove, row())!.className).toBe(button(signOut, other)!.className);
    await click(button(remove, row()));
  }
  expect(calls.filter((call) => call.path.endsWith("/sign-out")).map((call) => [call.path, call.init?.body])).toEqual([["/api/accounts/claude/sign-out", '{"login":null}']]);
  await unmount();
  const claude = board.engines[0]!;
  Object.assign(claude, { accounts: claude.accounts.filter((account) => account.id !== "claude"), duplicates: ["claude"] });
  Object.assign(board, { revision: board.revision + 1, cursor: "fixture-43" });
  await mount({ phone, locale });
  expect(row()).toBeNull();
});

it("writes a waiting sign-in's steps in its row's text size", async () => {
  accounts[1] = { ...accounts[1]!, loginState: "pending" };
  routes[`/api/accounts/${accounts[1]!.instanceId}/sign-in`] = { state: "pending", url: "https://auth.example/sign-in", inputGeneration: 7 };
  await mount();
  const row = host.querySelector(`[data-connection-account="${accounts[1]!.instanceId}"]`)!;
  expect(row.querySelector("[data-account-head]")).not.toBeNull();
  expect([...row.querySelector("form")!.parentElement!.classList]).toContain("text-[12px]");
});

it.each([false, true])("offers no Remove on a lone signed-out base, which nothing would clear (phone=%s)", async (phone) => {
  accounts = [Object.assign(accounts[0]!, { accountMain: true, snapshot: { state: "available", authenticated: false } })];
  board.engines[0]!.accounts = board.engines[0]!.accounts.filter((account) => account.id === "claude");
  await mount({ phone });
  expect(button("Sign In", row())).toBeTruthy();
  if (phone) await click(row()!.querySelector<HTMLElement>("[data-connection-menu]"));
  expect(row()!.querySelector("[data-remove-account]")).toBeNull();
});

it("names the login each row shows on Remove and Sign Out, and redraws without an error when another client changed it", async () => {
  Object.assign(accounts[0]!, { accountMain: false, snapshot: { state: "available", authenticated: false } });
  accounts[1]!.accountMain = true;
  const fetchMock = vi.mocked(fetch);
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/sign-out")) return calls.push({ path: String(url), init }), Response.json({ error: "changed", code: "login-changed" }, { status: 409 });
    if (String(url) === "/api/instances") return calls.push({ path: String(url), init }), Response.json({ instances: accounts });
    return answer(url, init);
  });
  await mount();
  const other = host.querySelector<HTMLElement>(`[data-connection-account="${accounts[2]!.instanceId}"]`);
  await click(button("Remove", row()));
  await click(button("Sign Out", other));
  expect(calls.filter((call) => call.path.endsWith("/sign-out")).map((call) => JSON.parse(String(call.init?.body)))).toEqual([{ login: null }, { login: canary.address }]);
  expect(calls.filter((call) => call.path === "/api/instances")).toHaveLength(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("reloads the engine rows once when the board shows a sign-in another client changed", async () => {
  await mount();
  const reloads = () => calls.filter((call) => call.path === "/api/instances").length;
  const before = reloads();
  await act(async () => m.client.usageBoardFrame(board.revision));
  await settle();
  expect(reloads(), "an unchanged board reloads nothing").toBe(before);
  board.engines[0]!.accounts[0]!.signIn = "signed-out";
  board.revision += 1;
  await act(async () => m.client.usageBoardFrame(board.revision));
  await settle();
  expect(reloads()).toBe(before + 1);
});

it("reloads the engine rows once when the board shows one login replaced by another", async () => {
  await mount();
  const reloads = () => calls.filter((call) => call.path === "/api/instances").length;
  const before = reloads();
  board.engines[0]!.accounts[0]!.login = 1;
  board.revision += 1;
  await act(async () => m.client.usageBoardFrame(board.revision));
  await settle();
  expect(reloads()).toBe(before + 1);
});

it("signs out the last Google Main directly when the signed-out base is hidden", async () => {
  const group = board.engines[0]!;
  const main = group.accounts[1]!;
  Object.assign(group, { engine: "gemini", base: "antigravity", accounts: [{ ...main, main: true }], duplicates: ["antigravity"], mainId: main.id });
  accounts = accounts.slice(0, 2).map((account, i) => ({ ...account, driverKind: "antigravityAgent", displayName: "Gemini",
    instanceId: i ? main.id : "antigravity", accountOf: "antigravity", accountMain: Boolean(i),
    snapshot: i ? account.snapshot : { state: "available", authenticated: false } }));
  await mount();
  expect(host.querySelectorAll("[data-connection-account]")).toHaveLength(1);
  expect(button("Sign Out")?.disabled).toBe(false);
  await click(button("Sign Out"));
  expect(calls.find(call => call.path === `/api/accounts/${main.id}/sign-out`)?.init?.body).toBe(JSON.stringify({ login: canary.address }));
});

it("shows a base signed in as an added account once, as Usage does", async () => {
  const claude = board.engines[0]!;
  const kept = claude.accounts.filter((account) => account.id !== "claude");
  Object.assign(claude, { accounts: kept, duplicates: ["claude"], mainId: kept[0]!.id });
  await mount();
  expect(row()).toBeNull();
  expect([...host.querySelectorAll<HTMLElement>("[data-connection-account]")].map((node) => node.dataset.connectionAccount)).toEqual(kept.map((account) => account.id));
  expect(button("Add Account")).toBeTruthy();
});
