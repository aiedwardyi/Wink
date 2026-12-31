// GroupWizard one card: checkbox picks, inline + rows with engine-default
// models, create, draft retention on failure.
import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { Action, Bot, Group, InstanceInfo } from "@/state/store";
import { MSP_MUSE_MODELS } from "../../server/drivers/msp/muse.ts";

const dispatched: Action[] = [];
const apiCalls: Array<{ path: string; init?: RequestInit }> = [];
const refreshed: unknown[][] = [];
let apiImpl: (path: string, init?: RequestInit) => Promise<{ bot: Pick<Bot, "id" | "name"> }> = () =>
  Promise.reject(new Error("unexpected api call"));

// SAFETY: picker rows read only id/name/hidden/modelSelection; the full Bot
// contract is server-owned and untouched by these rows.
const defaultBots = [
  { id: "b1", name: "Ada", hidden: false, modelSelection: { instanceId: "codex-1", model: "m" } },
  { id: "b2", name: "Bo", hidden: false, modelSelection: { instanceId: "muse-1", model: "c" } },
] as Bot[];
let bots: Bot[] = [...defaultBots];

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];

const engine =(instanceId: string, driverKind: string, displayName: string): InstanceInfo => ({
  instanceId,
  driverKind,
  displayName,
  snapshot: { state: "available", authenticated: true },
  models: { default: `${instanceId}-model`, options: [{ id: `${instanceId}-model`, label: `${displayName} Model` }] },
});

/** Antigravity fixture with a catalog-shaped option list, including tiers the
 * wizard must not offer (3.1-pro, 3.7/3.6/3.5, legacy customs). */
const antigravity = (
  instanceId: string,
  displayName: string,
  options: Array<{ id: string; label: string; custom?: boolean }>,
  modelDefault: string,
): InstanceInfo => ({
  instanceId,
  driverKind: "antigravityAgent",
  displayName,
  snapshot: { state: "available", authenticated: true },
  models: { default: modelDefault, options },
});

let instances: InstanceInfo[] = [engine("codex-1", "codex", "Codex"), engine("muse-1", "museAgent", "Meta Muse")];
let botSeq = 0;

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: (path: string, init?: RequestInit) => {
      apiCalls.push({ path, init });
      return apiImpl(path, init);
    },
    useStoreDispatch: () => (action: Action) => { dispatched.push(action); },
    useStore: () => ({
      state: { bots, instances },
      dispatch: (action: Action) => {
        dispatched.push(action);
      },
      refreshInstances: (...mode: unknown[]) => { refreshed.push(mode); return Promise.resolve(); },
    }),
  };
});

import { GroupWizard, NewBotRow } from "./GroupWizard";

async function renderWizard() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(GroupWizard, { onClose: () => undefined }));
  });
  const dialog = document.body.querySelector('[role="dialog"]');
  if (!(dialog instanceof HTMLElement)) throw new Error("wizard did not render");
  return { host: document.body, root };
}

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((b) => b.textContent === text);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`button "${text}" missing; saw: ${[...host.querySelectorAll("button")].map((b) => b.textContent).join(" | ")}`);
  return found;
}

/** Picker rows render avatar initials, so match the name inside the row. */
function pickRow(host: HTMLElement, name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button[role="checkbox"]')].find((b) =>
    b.textContent?.includes(name),
  );
  if (!(found instanceof HTMLButtonElement)) throw new Error(`picker row "${name}" missing`);
  return found;
}

/** The row's name and tick order, without the model line under them. */
function pickLabel(host: HTMLElement, name: string): string {
  const row = pickRow(host, name).cloneNode(true) as HTMLElement;
  row.querySelector("[data-bot-model-line]")?.remove();
  return row.textContent ?? "";
}

function nameInputs(host: HTMLElement): HTMLInputElement[] {
  // SAFETY: the selector targets only the wizard bot name fields rendered above.
  return [...host.querySelectorAll('input[id^="group-wizard-name-"]')] as HTMLInputElement[];
}

function menuTrigger(host: HTMLElement, label: string): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

async function menuOptions(trigger: HTMLButtonElement) {
  await act(async () => trigger.click());
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menu"]:not([data-closing]) [role="menuitemradio"]')];
}

async function closeMenu() {
  await act(async () => document.querySelector('[role="menu"]:not([data-closing])')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
}

async function toMembers(host: HTMLElement) {
  expect(host.querySelectorAll('button[role="checkbox"]').length).toBe(bots.filter((b) => !b.hidden).length);
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function findCreate(): Extract<Action, { type: "createGroup" }> {
  const create = dispatched.find((a): a is Extract<Action, { type: "createGroup" }> => a.type === "createGroup");
  if (!create) throw new Error("createGroup not dispatched");
  return create;
}

afterEach(() => {
  applyLocale("en");
  document.body.replaceChildren();
  dispatched.length = 0;
  apiCalls.length = 0;
  refreshed.length = 0;
  bots = [...defaultBots];
  instances = [engine("codex-1", "codex", "Codex"), engine("muse-1", "museAgent", "Meta Muse")];
  botSeq = 0;
  apiImpl = () => Promise.reject(new Error("unexpected api call"));
});

describe("GroupWizard members", () => {
  it("asks again for an AI that failed when it opens", async () => {
    const { root } = await renderWizard();
    expect(refreshed[0]).toEqual(["failed"]);
    await act(async () => root.unmount());
  });

  it("keeps the wizard open when Escape dismisses an engine menu", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onClose = vi.fn();
    try {
      await act(async () => root.render(createElement(GroupWizard, { onClose })));
      await act(async () => button(document.body, "+ New bot").click());
      await menuOptions(menuTrigger(document.body, "Switch engine"));
      await closeMenu();
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(document.activeElement).toBe(menuTrigger(document.body, "Switch engine"));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps Tab inside and closes on Escape from anywhere, but not under another window", async () => {
    const opener = document.body.appendChild(document.createElement("button"));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onClose = vi.fn();
    const press = (key: string, shiftKey = false) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    });
    try {
      await act(async () => root.render(createElement(GroupWizard, { onClose })));
      const name = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
      const create = button(document.body, "Create");
      create.focus();
      await press("Tab");
      expect(document.activeElement).toBe(name);
      await press("Tab", true);
      expect(document.activeElement).toBe(create);
      opener.focus();
      await press("Tab");
      expect(document.activeElement).toBe(name);

      const over = document.body.appendChild(document.createElement("div"));
      over.setAttribute("aria-modal", "true");
      opener.focus();
      await press("Escape");
      expect(onClose).not.toHaveBeenCalled();
      over.remove();
      await press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens over the screen with a card that fits a 360 px phone", async () => {
    const drawer = document.createElement("aside");
    document.body.append(drawer);
    const root = createRoot(drawer);
    await act(async () => {
      root.render(createElement(GroupWizard, { onClose: () => undefined }));
    });
    try {
      const card = document.body.querySelector('[role="dialog"]')!;
      expect(drawer.contains(card)).toBe(false);
      expect(card.parentElement!.parentElement).toBe(document.body);
      expect(card.parentElement!.className).toContain("p-4");
      expect(card.className).toContain("w-full");
      expect(card.className).toContain("max-w-[380px]");
      expect(card.className.split(" ")).not.toContain("w-[380px]");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("uses the gap above New bot to show the fifth model without moving the button", async () => {
    bots = Array.from({ length: 5 }, (_, i) => ({ ...defaultBots[0]!, id: String(i), name: `Bot ${i}` }));
    const { host, root } = await renderWizard();
    try {
      const last = pickRow(host, "Bot 4");
      expect(Boolean(last.querySelector("[data-bot-model-line]"))).toBe(true);
      const list = last.parentElement!;
      expect(list.className.split(" ")).toEqual(expect.arrayContaining(["overflow-y-auto", "box-content", "pb-2", "-mb-2"]));
      expect(button(host, "+ New bot").classList.contains("mt-2")).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the card inside a short screen: the body scrolls and Create stays in view", async () => {
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      const card = host.querySelector('[role="dialog"]')!;
      const scroller = (el: Element) => el.closest(".overflow-y-auto:not(.max-h-64)");
      expect(card.className).toContain("max-h-full");
      expect(scroller(nameInputs(host)[0]!)).not.toBeNull();
      expect(scroller(button(host, "Create"))).toBeNull();
      expect(scroller(button(host, "Cancel"))).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["en", "ko"] as const)("creates with a base engine among four Claude and two Codex accounts in %s", async (locale) => {
    applyLocale(locale);
    const bases = [engine("claude", "claudeAgent", "Claude"), engine("codex", "codex", "Codex")];
    instances = [...bases.flatMap((base, index) => Array.from({ length: index ? 1 : 3 }, (_, account) => ({
      ...base,
      instanceId: `acct_00000000-0000-0000-000${index}-${String(account).padStart(12, "0")}`,
      accountOf: base.instanceId,
      accountState: "ready" as const,
    }))), ...bases.map((base) => ({ ...base, accountOf: base.instanceId }))];
    apiImpl = () => Promise.resolve({ bot: { id: "new", name: "Research" } });
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, locale === "en" ? "+ New bot" : "+ 새 봇").click());
      const trigger = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
      expect(trigger.textContent).toBe("Codex");
      expect((await menuOptions(trigger)).map((option) => option.textContent)).toEqual(["Claude", "Codex"]);
      await closeMenu();
      await act(async () => {
        const input = nameInputs(host)[0]!;
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "Research");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, locale === "en" ? "Add bot" : "봇 추가").click());
      await flush();
      expect(JSON.parse(String(apiCalls[0]!.init?.body)).modelSelection).toEqual({ instanceId: "codex", model: "codex-model" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("never submits a saved account-copy override", async () => {
    const base = engine("codex", "codex", "Codex");
    const copy = { ...base, instanceId: "acct_00000000-0000-0000-0000-000000000000", accountOf: "codex" };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onAdd = vi.fn();
    try {
      await act(async () => root.render(createElement(NewBotRow, {
        row: { key: 1, name: "Research", instanceId: copy.instanceId, model: null, saving: false, error: null },
        preferIndex: 0, instances: [copy, base], onPatch: () => undefined, onAdd,
      })));
      expect(menuTrigger(host, "Switch engine").textContent).toBe("Codex");
      await act(async () => button(host, "Add bot").click());
      expect(onAdd.mock.calls[0]?.[0].instance.instanceId).toBe("codex");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["en", "ko"] as const)("offers the requested Ember model in %s", async (locale) => {
    applyLocale(locale);
    const muse = { ...engine("muse", "museAgent", "Meta Muse"), models: MSP_MUSE_MODELS };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onAdd = vi.fn();
    try {
      await act(async () => root.render(createElement(NewBotRow, {
        row: { key: 1, name: "Research", instanceId: "muse", model: "muse-ember-1.1", saving: false, error: null },
        preferIndex: 0, instances: [muse], onPatch: () => undefined, onAdd,
      })));
      const modelTrigger = menuTrigger(host, locale === "en" ? "Change model" : "모델 변경");
      expect(modelTrigger.textContent).toBe("Meta Muse Ember 1.1");
      const ember = (await menuOptions(modelTrigger)).find((option) => option.textContent === "Meta Muse Ember 1.1");
      expect(ember?.getAttribute("aria-checked")).toBe("true");
      await closeMenu();
      await act(async () => button(host, locale === "en" ? "Add bot" : "봇 추가").click());
      expect(onAdd.mock.calls[0]?.[0].instance.instanceId).toBe("muse");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["en", "+ New bot", "Name your bot", "For example, Researcher", "Add bot", "Add a name first."],
    ["ko", "+ 새 봇", "봇 이름 짓기", "예: 리서처", "봇 추가", "먼저 이름을 입력해 주세요."],
  ] as const)("names an inline bot directly in %s", async (locale, addRow, label, placeholder, add, required) => {
    applyLocale(locale);
    apiImpl = () => Promise.resolve({ bot: { id: "new", name: "research Desk v2 / Seoul HQ" } });
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, addRow).click());
      const [input] = nameInputs(host);
      expect(input).toBeDefined();
      expect(host.querySelector(`label[for="${input!.id}"]`)?.textContent).toBe(label);
      expect(input!.placeholder).toBe(placeholder);
      expect(input!.hasAttribute("maxlength")).toBe(false);
      await act(async () => button(host, add).click());
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(required);
      expect(apiCalls).toHaveLength(0);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "  research Desk v2 / Seoul HQ  ");
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      await flush();
      expect(JSON.parse(String(apiCalls[0]!.init?.body))).toEqual({
        name: "research Desk v2 / Seoul HQ",
        modelSelection: { instanceId: "codex-1", model: "codex-1-model" },
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the name, members and reply rule on one card", async () => {
    const { host, root } = await renderWizard();
    try {
      // SAFETY: the wizard always renders the labelled name input.
      const name = host.querySelector('input[aria-label="Name your group"]') as HTMLInputElement;
      expect(name.value).toBe("");
      expect(name.placeholder).toBe("Name your group");
      await toMembers(host);
      expect(host.textContent).toContain("Everyone responds unless you @mention specific bots.");
      expect(host.textContent).not.toContain("Step");
      expect(host.textContent).not.toContain("Next");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("creates on Enter in the name with a bot picked, named New group when blank", async () => {
    const { host, root } = await renderWizard();
    try {
      await act(async () => pickRow(host, "Ada").click());
      await act(async () => {
        host.querySelector('input[aria-label="Name your group"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(findCreate()).toMatchObject({ name: "New group", memberIds: ["b1"] });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("moves on to the bots on Enter in the name with no bot picked, and never on an IME confirm", async () => {
    const fetched = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetched);
    const { host, root } = await renderWizard();
    try {
      // SAFETY: the wizard always renders the labelled name input.
      const name = host.querySelector('input[aria-label="Name your group"]') as HTMLInputElement;
      name.focus();
      await act(async () => { name.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      expect(fetched).not.toHaveBeenCalled();
      expect(dispatched).toEqual([]);
      expect(document.activeElement).toBe(pickRow(host, "Ada"));
      await act(async () => pickRow(host, "Ada").click());
      await act(async () => { name.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })); });
      expect(dispatched).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
    }
  });

  it("checks existing bots and creates with the setup defaults", async () => {
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        pickRow(host, "Ada").click();
      });
      await act(async () => {
        pickRow(host, "Bo").click();
      });
      await act(async () => {
        button(host, "Create").click();
      });
      const create = findCreate();
      expect(create).toMatchObject({
        memberIds: ["b1", "b2"],
        setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
      });
      await act(async () => {
        // SAFETY: the wizard onSuccess closes the dialog and ignores its
        // argument; the stub carries only the id the effect reads.
        create.onSuccess?.({ id: "g1" } as Group);
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("answers in tick order, shows 1st 2nd 3rd and renumbers on untick", async () => {
    // SAFETY: same picker-only fields as defaultBots.
    bots = [...defaultBots, { id: "b3", name: "Cy", hidden: false, modelSelection: { instanceId: "codex-1", model: "m" } } as Bot];
    const { host, root } = await renderWizard();
    const order = () => ["Ada", "Bo", "Cy"].map((name) => pickLabel(host, name).match(/\d+(?:st|nd|rd|th|번째)$/)?.[0] ?? "");
    const tick = (name: string) => act(async () => pickRow(host, name).click());
    try {
      await tick("Cy");
      await tick("Ada");
      await tick("Bo");
      expect(order()).toEqual(["2nd", "3rd", "1st"]);
      await tick("Ada");
      expect(order()).toEqual(["", "2nd", "1st"]);
      await tick("Ada");
      expect(order()).toEqual(["3rd", "2nd", "1st"]);
      await act(async () => {
        button(host, "Create").click();
      });
      expect(findCreate()).toMatchObject({ memberIds: ["b3", "b2", "b1"] });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("shows the tick order in Korean", async () => {
    applyLocale("ko");
    const { host, root } = await renderWizard();
    try {
      await act(async () => pickRow(host, "Bo").click());
      await act(async () => pickRow(host, "Ada").click());
      expect(pickLabel(host, "Bo")).toMatch(/Bo첫 번째$/);
      expect(pickLabel(host, "Ada")).toMatch(/Ada두 번째$/);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("allows a single bot", async () => {
    const { host, root } = await renderWizard();
    try {
      await act(async () => {
        pickRow(host, "Ada").click();
      });
      await act(async () => {
        button(host, "Create").click();
      });
      expect(findCreate()).toMatchObject({ memberIds: ["b1"] });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("holds Create while a new bot is still saving", async () => {
    let finish: (value: { bot: { id: string; name: string } }) => void = () => undefined;
    apiImpl = () => new Promise((resolve) => (finish = resolve));
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "review my code");
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, "Add bot").click());
      expect(button(host, "Create").hasAttribute("disabled")).toBe(true);
      await act(async () => button(host, "Create").click());
      expect(dispatched.some((action) => action.type === "createGroup" || action.type === "groupPatched")).toBe(false);
      await act(async () => finish({ bot: { id: "nb1", name: "review my code" } }));
      await flush();
      await act(async () => button(host, "Create").click());
      expect(findCreate()).toMatchObject({ memberIds: ["nb1"] });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it.each([
    ["en", "Create", "Name your group"],
    ["ko", "만들기", "그룹 이름 정하기"],
  ] as const)("creates a people group from a name alone and opens it in %s", async (locale, create, label) => {
    applyLocale(locale);
    const group = { id: "g9", threadId: "t9", name: "Design team", memberIds: [], hosted: { roomId: "r9" } };
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ group }), { status: 201, headers: { "content-type": "application/json" } });
    }));
    const { host, root } = await renderWizard();
    try {
      expect(button(host, create).hasAttribute("disabled")).toBe(false);
      await act(async () => {
        const name = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Design team");
        name.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, create).click());
      await flush();
      expect(posts).toEqual([{ name: "Design team", hosted: true, peopleOnly: true, memberIds: [] }]);
      expect(dispatched).toEqual([{ type: "groupPatched", group }, { type: "select", id: "g9" }]);
    } finally {
      vi.unstubAllGlobals();
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("adds a people group without opening it after the wizard closed", async () => {
    const group = { id: "g9", threadId: "t9", name: "New group", memberIds: [], hosted: { roomId: "r9" } };
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { finish = resolve; }));
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "Create").click());
      await act(async () => root.unmount());
      await act(async () => finish(Response.json({ group })));
      expect(dispatched).toEqual([{ type: "groupPatched", group }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["the group", "a typed bot"])("names no next group after Cancel while %s is being created", async (what) => {
    const typesBot = what === "a typed bot";
    let finish!: (answer: never) => void;
    const answer = () => new Promise<never>((resolve) => { finish = resolve; });
    vi.stubGlobal("fetch", answer);
    apiImpl = answer;
    const type = (field: HTMLInputElement, text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const groupName = () => document.querySelector<HTMLInputElement>('input[aria-label="Name your group"]')!;
    const { host, root } = await renderWizard();
    try {
      await type(groupName(), "Clover");
      if (typesBot) {
        await act(async () => button(host, "+ New bot").click());
        await type(nameInputs(host)[0]!, "Mira");
      }
      await act(async () => button(host, "Create").click());
      await act(async () => button(host, "Cancel").click());
      await act(async () => root.unmount());
      const group = { id: "g9", threadId: "t9", name: "Clover", memberIds: [], hosted: { roomId: "r9" } };
      await act(async () => finish((typesBot ? { bot: { id: "nb1", name: "Mira" } } : Response.json({ group })) as never));
      await flush();
      const next = await renderWizard();
      expect(groupName().value).toBe("");
      await act(async () => next.root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("adds a typed bot that was never confirmed when Create is pressed", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "Mira" } });
    const { host, root } = await renderWizard();
    try {
      await act(async () => pickRow(host, "Ada").click());
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Mira");
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, "Create").click());
      await flush();
      expect(apiCalls.map((call) => call.path)).toEqual(["/api/bots"]);
      expect(JSON.parse(String(apiCalls[0]!.init?.body))).toEqual({
        name: "Mira",
        modelSelection: { instanceId: "codex-1", model: "codex-1-model" },
      });
      expect(findCreate()).toMatchObject({ memberIds: ["b1", "nb1"] });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("warns, without blocking, when a new bot repeats a name you already have", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "ada" } });
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      const typeName = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, value);
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await typeName("Research");
      expect(host.querySelector('[data-name-taken]')).toBeNull();
      await typeName(" ada ");
      expect(host.querySelector('[data-name-taken]')!.textContent).toBe("You already have a bot called ada. Same names are hard to tell apart.");
      await act(async () => button(host, "Add bot").click());
      await flush();
      expect(apiCalls.map((call) => call.path)).toEqual(["/api/bots"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("tells a too-long new bot name in plain words, without cutting it, and does not send it", async () => {
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "a".repeat(101));
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(name!.value).toHaveLength(101);
      expect(host.querySelector("[data-name-too-long]")!.textContent).toBe("Use 100 characters or fewer.");
      await act(async () => button(host, "Add bot").click());
      await act(async () => button(host, "Create").click());
      await flush();
      expect(apiCalls).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("says a new bot is saved right away, even if the group is cancelled", async () => {
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      expect(host.querySelector("[data-bot-kept]")!.textContent).toBe("The bot is saved now, even if you cancel the group.");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("adds two inline bots on suggested engines and counts them", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "New bot" } });
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      const [name1] = nameInputs(host);
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(name1, "review my code");
        name1!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        button(host, "Add bot").click();
      });
      await flush();
      expect(JSON.parse(String(apiCalls[0]!.init?.body))).toEqual({
        name: "review my code",
        modelSelection: { instanceId: "codex-1", model: "codex-1-model" },
      });
      await act(async () => {
        button(host, "Add another").click();
      });
      const models = [...host.querySelectorAll('button[aria-label="Change model"]')];
      expect(models).toHaveLength(1);
      expect(models[0]!.textContent).toBe("Meta Muse Model");
      const [name2] = nameInputs(host);
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(name2, "plan trips");
        name2!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        button(host, "Add bot").click();
      });
      await flush();
      expect(JSON.parse(String(apiCalls[1]!.init?.body))).toMatchObject({
        modelSelection: { instanceId: "muse-1", model: "muse-1-model" },
      });
      expect(dispatched).toContainEqual(expect.objectContaining({ type: "botAdded", activate: false, focusComposer: false }));
      await act(async () => {
        button(host, "Create").click();
      });
      expect(findCreate()).toMatchObject({ memberIds: ["nb1", "nb2"] });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("flags the substitute when the preferred engine is down", async () => {
    instances = [
      { ...engine("codex-1", "codex", "Codex"), snapshot: { state: "available", authenticated: false } },
      engine("muse-1", "museAgent", "Meta Muse"),
    ];
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      expect(host.textContent).toContain("Codex isn't connected");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("names Meta Muse in the row-2 substitute notice when muse is down", async () => {
    instances = [
      engine("codex-1", "codex", "Codex"),
      { ...engine("muse-1", "museAgent", "Meta Muse"), snapshot: { state: "available", authenticated: false } },
    ];
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "New bot" } });
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      const [name1] = nameInputs(host);
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(name1, "review my code");
        name1!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        button(host, "Add bot").click();
      });
      await flush();
      // Second row prefers museAgent (preferIndex 1): muse is down, so the
      // notice must name Meta Muse, never the raw driver kind.
      await act(async () => {
        button(host, "Add another").click();
      });
      expect(host.textContent).toContain("Meta Muse isn't connected");
      expect(host.textContent).not.toContain("museAgent");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("offers the connect CTA when no engine is connected", async () => {
    instances = [];
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      await act(async () => {
        button(host, "Connect an engine").click();
      });
      expect(dispatched).toContainEqual(
        expect.objectContaining({ type: "toggleAppSettings", section: "connections" }),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("leads with the create form when no bots exist", async () => {
    bots = [];
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      expect(nameInputs(host)).toHaveLength(1);
      expect(host.querySelectorAll('button[role="checkbox"]')).toHaveLength(0);
      expect(host.textContent).not.toContain("+ New bot");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("validates an empty bot name inline and clears it on input", async () => {
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      const [nameInput] = nameInputs(host);
      expect(host.textContent).not.toContain("unlock Add bot");
      await act(async () => {
        button(host, "Add bot").click();
      });
      expect(document.activeElement).toBe(nameInput);
      expect(nameInput!.getAttribute("aria-invalid")).toBe("true");
      const errorId = nameInput!.getAttribute("aria-describedby");
      expect(errorId).toBeTruthy();
      const error = document.getElementById(errorId!);
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toBe("Add a name first.");
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(nameInput, "review my code");
        nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(nameInput!.getAttribute("aria-invalid")).toBeNull();
      expect(nameInput!.getAttribute("aria-describedby")).toBeNull();
      expect(host.textContent).not.toContain("Add a name first.");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("keeps drafts and shows the error when creation fails", async () => {
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        pickRow(host, "Ada").click();
      });
      await act(async () => {
        button(host, "Create").click();
      });
      const create = findCreate();
      await act(async () => {
        create.onError?.();
      });
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(pickRow(host, "Ada").getAttribute("aria-checked")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("switches the row engine across every connected engine", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "New bot" } });
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      const engineTrigger = menuTrigger(host, "Switch engine");
      expect(engineTrigger.textContent).toBe("Codex");
      const options = await menuOptions(engineTrigger);
      expect(options.map((option) => option.textContent)).toEqual(["Codex", "Meta Muse"]);
      await act(async () => options[1]!.click());
      expect(menuTrigger(host, "Change model").textContent).toBe("Meta Muse Model");
      const [nameInput] = nameInputs(host);
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(nameInput, "plan trips");
        nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        button(host, "Add bot").click();
      });
      await flush();
      expect(JSON.parse(String(apiCalls[0]!.init?.body))).toMatchObject({
        modelSelection: { instanceId: "muse-1", model: "muse-1-model" },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("offers Carbon, Neon and Hydrogen tiers for an antigravity row, never Argon or 3.8 Flash, and never blanks the model", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "New bot" } });
    instances = [
      antigravity(
        "ag-1",
        "Antigravity",
        [
          { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon Low" },
          { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon XHigh" },
          { id: "gemini-helium-high", label: "Gemini Helium High" },
          { id: "gemini-helium-xhigh", label: "Gemini Helium XHigh" },
          { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen High" },
          { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" },
          { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen XHigh" },
          { id: "gemini-4-argon-high", label: "Gemini 4 Argon High" },
          { id: "gemini-4-argon-low", label: "Gemini 4 Argon Low" },
          { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash High" },
          { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash Medium" },
          { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
          { id: "legacy-custom", label: "Legacy custom", custom: true },
        ],
        "gemini-2.5-flash",
      ),
    ];
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      const modelTrigger = menuTrigger(host, "Change model");
      expect((await menuOptions(modelTrigger)).map((option) => option.textContent)).toEqual([
        "Gemini 4 Carbon Low",
        "Gemini 4 Neon XHigh",
        "Gemini Helium High",
        "Gemini Helium XHigh",
        "Gemini 4 Hydrogen High",
        "Gemini 4 Hydrogen Medium",
        "Gemini 4 Hydrogen XHigh",
      ]);
      expect(modelTrigger.textContent).toBe("Gemini 4 Hydrogen High");
      await closeMenu();
      const [nameInput] = nameInputs(host);
      await act(async () => {
        const native = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
        native.call(nameInput, "summarize docs");
        nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        button(host, "Add bot").click();
      });
      await flush();
      expect(JSON.parse(String(apiCalls[0]!.init?.body))).toMatchObject({
        modelSelection: { instanceId: "ag-1", model: "gemini-4-hydrogen-high" },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it.each(RETIRED_KINDS)("hides a connected retired %s engine from the engine dropdown", async (kind) => {
    instances = [
      engine("codex-1", "codex", "Codex"),
      engine("old-1", kind, "Old engine"),
      engine("muse-1", "museAgent", "Meta Muse"),
    ];
    const { host, root } = await renderWizard();
    try {
      await toMembers(host);
      await act(async () => {
        button(host, "+ New bot").click();
      });
      expect((await menuOptions(menuTrigger(host, "Switch engine"))).map((option) => option.textContent)).toEqual(["Codex", "Meta Muse"]);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
it("never adds a bot on an IME confirm Enter in its name", async () => {
    apiImpl = () => Promise.resolve({ bot: { id: `nb${++botSeq}`, name: "미라" } });
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "미라 연구");
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { name!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })); });
      await flush();
      expect(apiCalls).toEqual([]);
      expect(nameInputs(host)).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a bot name changed while the previous name is being added", async () => {
    let finish!: (value: { bot: Pick<Bot, "id" | "name"> }) => void;
    apiImpl = () => new Promise((resolve) => { finish = resolve; });
    const { host, root } = await renderWizard();
    try {
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      const type = (text: string) => act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, text);
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await type("Mira");
      await act(async () => button(host, "Create").click());
      await type("Brie");
      await act(async () => finish({ bot: { id: "nb1", name: "Mira" } }));
      await flush();
      expect(nameInputs(host)[0]?.value).toBe("Brie");
      expect(dispatched.some((action) => action.type === "createGroup")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("makes no group when the wizard closes while Create is adding a typed bot", async () => {
    let finish: (value: { bot: Pick<Bot, "id" | "name"> }) => void = () => undefined;
    apiImpl = () => new Promise((resolve) => { finish = resolve; });
    const { host, root } = await renderWizard();
    try {
      await act(async () => pickRow(host, "Ada").click());
      await act(async () => button(host, "+ New bot").click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Mira");
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, "Create").click());
      await act(async () => root.render(createElement(GroupWizard, { onClose: () => undefined, closing: true })));
      await act(async () => finish({ bot: { id: "nb1", name: "Mira" } }));
      await flush();
      expect(dispatched.some((action) => action.type === "createGroup")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["en", "+ New bot", "Create", "No engine is connected yet."],
    ["ko", "+ 새 봇", "만들기", "연결된 엔진이 없습니다."],
  ] as const)("keeps the wizard open and says so when a typed bot has no engine (%s)", async (locale, newBot, create, hint) => {
    applyLocale(locale);
    instances = [];
    const { host, root } = await renderWizard();
    try {
      await act(async () => pickRow(host, "Ada").click());
      await act(async () => button(host, newBot).click());
      const [name] = nameInputs(host);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Mira");
        name!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(host, create).click());
      await flush();
      expect(dispatched.some((action) => action.type === "createGroup")).toBe(false);
      expect([...host.querySelectorAll('[role="alert"].text-danger')].map((each) => each.textContent)).toContain(hint);
      expect(nameInputs(host)[0]!.value).toBe("Mira");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
