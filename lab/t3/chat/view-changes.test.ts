import assert from "node:assert/strict";
import test from "node:test";
import { en, type MessageKey } from "../../../src/lib/i18n-catalog.ts";
import type { Message, ModelSelection } from "../../../src/state/store-types.ts";
import { instance, openChat, threadId } from "./chat.ts";
import { eventFixture } from "./fixture.ts";
import { modelChanges } from "./view-changes.ts";

const t = (key: MessageKey) => en[key];
const pick = (model: string, effort?: ModelSelection["effort"]) => ({ instanceId: "codex", model, effort });

test("effort fixture shows only known changes, with the picker labels", () => {
  const row = (id: string, trialSelection?: ModelSelection, extra?: Partial<Message>) => ({
    id, trialSelection, role: "user" as const, kind: "text" as const, at: 0, ...extra,
  });
  const medium = pick("gpt-5.4", "medium");
  const high = pick("gpt-5.4", "high");
  const changes = modelChanges([
    row("first", medium),
    row("same", { ...medium, mode: "pinned" }),
    row("waiting", high, { placeholder: true }),
    row("steer", medium, { steered: true }),
    row("effort", high),
    row("both", pick("gpt-5.5", "medium")),
    row("unknown", pick("gpt-5.5")),
    row("model", high),
    row("legacy"),
    row("new baseline", medium),
    row("other provider", { instanceId: "acp", model: "scripted" }),
  ], instance, t);
  assert.deepEqual([...changes], [
    ["effort", "Medium → High"],
    ["both", "gpt-5.4 High → gpt-5.5 Medium"],
    ["model", "gpt-5.5 → gpt-5.4"],
  ]);
});

test("queued delivery keeps the choice at acceptance even if the picker changes again", async tctx => {
  const fixture = eventFixture();
  const chat = await openChat(fixture.open, "", () => {});
  tctx.after(() => chat.close());
  const changes = () => [...modelChanges(chat.snapshot().bots[0].messages, instance, t)];
  const choose = (model: string) => chat.patch({ modelSelection: { instanceId: "codex", model } });
  const send = (sendId: string) => chat.send({ threadId, sendId, text: sendId, deliver: "after" });
  await send("one");
  choose("gpt-5.5");
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  await send("two");
  choose("gpt-5.4");
  fixture.event(0, "done", "first answer");
  assert.deepEqual(changes(), []);
  fixture.event(1, "delta", "second");
  assert.deepEqual(changes(), [["two", "gpt-5.4 → gpt-5.5"]]);
  fixture.event(1, "done", "second answer");
  fixture.send = async () => ({ runId: "fixture-3", delivery: "started" });
  await send("three");
  await send("three");
  assert.deepEqual(fixture.calls.map(call => call.model), ["gpt-5.4", "gpt-5.5", "gpt-5.4"]);
  assert.deepEqual(changes(), [["two", "gpt-5.4 → gpt-5.5"], ["three", "gpt-5.5 → gpt-5.4"]]);
});
