import assert from "node:assert/strict";
import test from "node:test";

import { createLink } from "./link.mjs";

function trial(t) {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const opened = [], ended = [];
  const state = { opened, ended, fail: undefined };
  state.link = createLink({
    async open(requested) {
      opened.push(requested);
      if (state.fail) throw state.fail;
    },
    lost: error => ended.push(error.message),
  });
  return state;
}
const settle = async () => { for (let i = 0; i < 10; i++) await undefined; };

test("a drop opens the connection once, without waiting for a request", async t => {
  const { link, opened, ended } = trial(t);
  await link.ready();
  link.dropped(new Error("closed"));
  await Promise.all([link.ready(), link.ready()]);
  assert.deepEqual(opened, [true, false]);
  assert.deepEqual(ended, []);
});

test("a failed reopening is not repeated until a request needs it", async t => {
  const state = trial(t);
  await state.link.ready();
  state.fail = new Error("unreachable");
  state.link.dropped(new Error("closed"));
  await settle();
  t.mock.timers.tick(600000);
  await settle();
  assert.deepEqual(state.opened, [true, false]);
  assert.deepEqual(state.ended, ["closed"], "the drop is the cause to report");
  await assert.rejects(state.link.ready(), /unreachable/);
  state.fail = undefined;
  await state.link.ready();
  assert.deepEqual(state.opened, [true, false, true, true]);
});

test("a connection that drops again at once waits for a request, one that held opens again", async t => {
  const { link, opened, ended } = trial(t);
  await link.ready();
  link.dropped(new Error("first"));
  await link.ready();
  t.mock.timers.tick(30000);
  link.dropped(new Error("second"));
  await link.ready();
  assert.deepEqual(opened, [true, false, false]);
  link.dropped(new Error("third"));
  await settle();
  assert.deepEqual(opened, [true, false, false]);
  assert.deepEqual(ended, ["third"]);
  await link.ready();
  assert.deepEqual(opened, [true, false, false, true]);
});

test("a stopped connection stays closed", async t => {
  const { link, opened } = trial(t);
  await link.ready();
  link.stop();
  link.dropped(new Error("closed"));
  await assert.rejects(link.ready(), /closed/);
  assert.deepEqual(opened, [true]);
});
