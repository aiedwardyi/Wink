import assert from "node:assert/strict";
import test from "node:test";
import { runInContext } from "node:vm";
import { Window } from "happy-dom";
import { buildNativeShell } from "./shell-build.ts";
import { pickerCatalog } from "./shell-thread.ts";
import { movePicker, pickerEfforts, pickerRows, selectPickerModel } from "./shell-models.ts";

test("the composer offers only this instance's visible models and each model's supported effort", () => {
  const provider = {
    instanceId: "local", driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" },
    models: ["first", "second", "fixed", "hidden"].map((slug, i) => ({
      slug, name: slug, isCustom: false, capabilities: i > 1 ? {} : { optionProfileId: slug },
    })),
  };
  const config = {
    providers: [provider, { ...provider, instanceId: "other" }],
    settings: { providerModelPreferences: { local: { hiddenModels: ["hidden"] } } },
    modelCapabilityProfiles: {
      first: [{ id: "reasoningEffort", type: "select", currentValue: "medium",
        options: [{ id: "medium" }, { id: "high" }, { id: "max" }], promptInjectedValues: ["max"] }],
      second: [{ id: "variant", type: "select", options: [{ id: "low", isDefault: true }] }],
    },
  };
  const current = { instanceId: "local", model: "first", options: [{ id: "reasoningEffort", value: "high" }] };
  const { instance, selection, resolve } = pickerCatalog(config, current);
  assert.equal(selection.effort, "high");
  assert.deepEqual(resolve(selection), current);
  assert.equal(pickerCatalog(config, { ...current, options: [] }).selection.effort, "medium");
  assert.throws(() => pickerCatalog(config, { ...current, options: [...current.options, ...current.options] }));
  const [row] = pickerRows([instance], selection);
  assert.deepEqual(row.cells.map(cell => cell.label), ["first", "second", "fixed"]);
  assert.deepEqual(row.cells.map(cell => pickerEfforts(row, cell).map(item => item.id)), [["medium", "high"], ["low"], []]);
  assert.deepEqual(resolve(selectPickerModel(instance, "second", selection)),
    { instanceId: "local", model: "second", options: [{ id: "variant", value: "low" }] });
  assert.deepEqual(resolve(selectPickerModel(instance, "fixed", selection)), { instanceId: "local", model: "fixed" });
  assert.throws(() => resolve({ ...selection, model: "second" }));
  assert.throws(() => resolve({ ...selection, effort: "max" }));
  assert.throws(() => resolve({ ...selection, instanceId: "other" }));
  assert.throws(() => resolve({ ...selection, model: "hidden", effort: undefined }));
  assert.throws(() => pickerCatalog({ ...config, providers: [] }, current));
  assert.throws(() => pickerCatalog({ ...config, providers: [{ ...provider, enabled: false }] }, current));
  assert.throws(() => pickerCatalog(config, { ...current, model: "missing" }));

  const next = { ...provider.models[1], slug: "gpt-6.1-terra" };
  const variants = pickerCatalog({
    providers: [{ ...provider, models: [provider.models[0], next] }],
    modelCapabilityProfiles: {
      ...config.modelCapabilityProfiles,
      second: [{ id: "variant", type: "select", currentValue: "low", options: [{ id: "low" }, { id: "medium" }] }],
    },
  }, current);
  const rows = pickerRows([variants.instance], selection);
  assert.equal(selectPickerModel(variants.instance, next.slug, selection).effort, "low");
  assert.equal(movePicker(rows, selection, "ArrowDown").effort, "low");
  assert.equal(selectPickerModel(variants.instance, next.slug, { ...selection, effort: "medium" }).effort, "medium");
});

test("the guarded top-level thread keeps its own root, editor and transport", async t => {
  const url = "http://127.0.0.1:5712/lab/native";
  const page = new Window({ url, settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true,
  } });
  t.after(() => page.happyDOM.close());
  const { document } = page;
  document.body.innerHTML = '<div id="root" data-wink-inner><main data-chat-column><textarea data-testid="composer-editor"></textarea></main></div>';
  const root = document.getElementById("root")!;
  const editor = document.querySelector("textarea")!;
  editor.value = "private draft";
  const request = t.mock.fn(async () => { throw new Error("Unexpected request"); });
  page.fetch = request;
  const storage = page.localStorage;
  const history = page.history.length;
  const script = await buildNativeShell();
  const mount = runInContext(script + "\nWinkDisplay.mountNativeShell", page);
  const options = { labMode: "native", url, environmentId: "lab", threadId: "native", name: "Wink",
    selection: { instanceId: "local", model: "test" } };
  assert.throws(() => mount({ ...options, labMode: "wink" }));
  assert.throws(() => mount({ ...options, threadId: "other" }));
  assert.throws(() => mount({ ...options, environmentId: "other" }));
  assert.throws(() => mount({ ...options, url: url + "?thread=other" }));
  assert.equal(root.parentElement, document.body);

  assert.throws(() => mount({ ...options, selection: undefined }));
  root.removeAttribute("data-wink-inner");
  assert.throws(() => mount(options));
  root.setAttribute("data-wink-inner", "");
  const unmount = mount(options);
  const shadow = root.parentElement!.shadowRoot!;
  assert.ok(shadow.querySelector('aside[data-phone-drawer] [data-sidebar-row-id="native"]'));
  assert.match(shadow.querySelector("aside img")?.getAttribute("src") ?? "", /^data:image\/png;base64,/);
  const style = shadow.querySelector("style")?.textContent ?? "";
  assert.ok(style.includes(".bg-panel") && style.includes(".flex-1") && style.includes("precision-arcade-light"));
  assert.ok(shadow.querySelector("[data-wink-inner-slot] slot"));
  assert.ok(shadow.querySelector("[data-board-button]:disabled"));
  assert.equal(shadow.querySelector("[data-sidebar-footer] button:enabled"), null);
  assert.equal(shadow.querySelector("[data-orbit-composer], iframe"), null);
  assert.equal(document.querySelector("textarea"), editor);
  assert.equal(editor.value, "private draft");
  assert.equal(page.location.href, url);
  assert.equal(root.getRootNode(), document);
  assert.equal(document.querySelectorAll("#root").length, 1);
  assert.throws(() => mount(options));
  unmount();
  assert.equal(root.parentElement, document.body);
  assert.equal(document.querySelector("textarea"), editor);
  assert.equal(page.history.length, history);
  assert.equal(page.localStorage, storage);
  assert.equal(page.fetch, request);
  assert.equal(request.mock.callCount(), 0);
});
