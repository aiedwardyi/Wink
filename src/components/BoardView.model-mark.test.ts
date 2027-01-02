// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ state: { bots: [], instances: [] as object[], selectedId: "", config: undefined } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: mock.state, dispatch: () => {} }),
  useStoreRead: () => () => mock.state,
  useStoreDispatch: () => () => {},
}));

import { I18nProvider } from "@/lib/i18n";
import * as models from "../../shared/replaced-models.ts";
import { BoardView } from "./BoardView";

afterEach(() => vi.unstubAllGlobals());

it("keeps the engine mark on a Forum post that was written on 1.0.359", async () => {
  // Codex's own list says "GPT-6-Sol". 1.0.359 took that name as it is, for the list and for the post.
  const named = (models as { spacedModelLabel?: (label: string) => string }).spacedModelLabel ?? ((label: string) => label);
  mock.state.instances = [{ instanceId: "codex-1", driverKind: "codex", models: { default: "gpt-6-sol", options: [{ id: "gpt-6-sol", label: named("GPT-6-Sol") }] } }];
  const post = {
    id: "pold", parent_id: null, author_bot_id: "astra", project_id: "made-up", kind: "stuck", title: "A made-up post", body: "Words", error_sig: "", status: "open",
    fix: "", source_ref: "pold", helped_bot_ids: [], created_at: 1, updated_at: 1, pc_id: "home",
    author: { name: "Astra", model: "GPT-6-Sol", color: "green", mascot_style: "" },
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ posts: [post] }), { headers: { "content-type": "application/json" } }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(BoardView))));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const model = host.querySelector('[data-board-post="pold"] [data-board-model]')!;
  expect(model.textContent).toContain("Sol");
  expect(model.querySelector("svg")).not.toBeNull();
  await act(async () => root.unmount());
});
