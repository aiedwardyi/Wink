import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStoreDispatch: () => () => undefined,
    useStore: () => ({
      state: {},
      dispatch: () => undefined,
    }),
  };
});

import { applyLocale, I18nProvider, t } from "@/lib/i18n";
import { connectedInventoryCopy, connectorActionLabel, PluginsPanel } from "./PluginsPanel";

let root: Root | null = null;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("PluginsPanel Korean connected apps", () => {
  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    applyLocale("en");
  });

  it("names the connection check and the second account action in Korean", () => {
    applyLocale("ko");
    expect(connectedInventoryCopy("loading")).toEqual({
      title: "연결 앱 확인 중…",
      description: "보안 연결 확인이 끝나면 여기에 계정이 표시돼요.",
    });
    expect(connectedInventoryCopy("error")).toEqual({
      title: "연결 앱을 불러오지 못했어요",
      description: "다른 계정을 추가하기 전에 연결 상태를 다시 확인해 주세요.",
    });
    expect(connectorActionLabel("ready", {
      busy: false, included: false, canContinue: false, hasAccounts: true, failed: false,
    })).toBe("계정 추가");
  });

  it.each([
    ["en", ["Included", "Checking…", "Unavailable", "Continue", "Retry", "Connect"]],
    ["ko", ["기본 포함", "확인 중…", "사용 불가", "계속", "다시 시도", "연결"]],
  ] as const)("names every app button in %s", (locale, names) => {
    applyLocale(locale);
    const idle = { busy: false, included: false, canContinue: false, hasAccounts: false, failed: false };
    expect([
      connectorActionLabel("ready", { ...idle, included: true }),
      connectorActionLabel("loading", idle),
      connectorActionLabel("error", idle),
      connectorActionLabel("ready", { ...idle, canContinue: true }),
      connectorActionLabel("ready", { ...idle, failed: true }),
      connectorActionLabel("ready", idle),
    ]).toEqual(names);
  });

  it.each([
    ["en", "Loading catalog…", "Showing featured apps. Update your Composio key for the full catalog.", "Add account", "Continue"],
    ["ko", "앱 목록 불러오는 중…", "추천 앱만 보여 드려요. Composio 키 업데이트 후 전체 목록을 볼 수 있어요.", "계정 추가", "계속"],
  ])("shows the loading line, the featured apps notice and the account form in %s", async (locale, loading, featured, add, submit) => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "omb-locale" ? locale : null, setItem() {}, removeItem() {} });
    applyLocale(locale as "en" | "ko");
    let answer!: () => void;
    const catalog = new Promise<void>((done) => { answer = done; });
    vi.stubGlobal("fetch", async (input: RequestInfo) => {
      if (String(input).includes("/catalog")) await catalog;
      const body = String(input).includes("/catalog")
        ? { cards: [{ slug: "gmail", label: "Gmail", blurb: "Mail", logo: null, domain: null }], source: "curated", configured: true, mode: "self-hosted" }
        : { services: { gmail: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE" }] } } };
      return { ok: true, status: 200, statusText: "OK", json: async () => body };
    });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(PluginsPanel))));
    expect(host.textContent).toContain(loading);
    await act(async () => answer());
    await vi.waitFor(() => expect(host.textContent).toContain(featured));
    const button = (name: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === name);
    await vi.waitFor(() => expect(Boolean(button(add))).toBe(true));
    await act(async () => button(add)!.click());
    expect(button(submit)?.type).toBe("submit");
  });

  it("points Korean notes at the names on screen", () => {
    applyLocale("ko");
    expect(t("connectedApps.emptyHint")).toContain("Marketplace");
    expect(t("connectedApps.popupBlocked")).toContain(`‘${connectorActionLabel("ready", { busy: false, included: false, canContinue: true, hasAccounts: false, failed: false })}’`);
    expect(t("connectedApps.expired")).toMatch(/\.$/);
  });

  it("renders the title, view tabs, and unavailable notice in Korean", async () => {
    const backing = new Map<string, string>([["omb-locale", "ko"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    });
    vi.stubGlobal("fetch", async (input: RequestInfo) => {
      const url = String(input);
      const body = url.includes("/api/connectors/catalog")
        ? { cards: [], source: "curated", configured: false, mode: "unavailable" }
        : url.includes("/api/connectors/connected")
          ? { services: {}, authoritative: true }
          : {};
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => body,
      };
    });

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(I18nProvider, null, createElement(PluginsPanel)));
    });
    await flush();
    await flush();

    const title = host.querySelector("#connected-apps-title");
    expect(title?.textContent).toBe("연결 앱");
    expect(host.querySelector("input")?.placeholder).toBe("앱 검색");
    expect(host.textContent).toContain("봇이 쓸 앱을 연결해 주세요.");
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.click());
    expect(host.textContent).toContain("아직 연결한 앱이 없어요");

    const tablist = host.querySelector('[role="tablist"]');
    expect(tablist?.getAttribute("aria-label")).toBe("연결 앱 보기");

    const body = host.textContent ?? "";
    expect(body).toContain("지금은 연결 앱을 쓸 수 없어요. Wink를 다시 시작한 뒤 다시 해 보세요.");
    expect(body).not.toContain("Connected apps view");
    expect(body).not.toContain("temporarily unavailable");
  });
});
