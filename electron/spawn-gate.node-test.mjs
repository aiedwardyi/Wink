import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { startProcess, startTerminal } from "./spawn-gate.mjs";

const [ARRIVED, INSIDE, OVERLAPS, RUNS, PAUSE] = [0, 1, 2, 3, 4];

if (!isMainThread) {
  const { gate, state, first } = workerData;
  Atomics.add(state, ARRIVED, 1);
  Atomics.notify(state, ARRIVED);
  startTerminal(gate, () => {
    if (Atomics.add(state, INSIDE, 1)) Atomics.add(state, OVERLAPS, 1);
    if (first) {
      // Stays inside until the second is at the gate and has had time to walk through an open one.
      Atomics.wait(state, ARRIVED, 1, 10_000);
      Atomics.wait(state, PAUSE, 0, 200);
    }
    Atomics.add(state, RUNS, 1);
    Atomics.sub(state, INSIDE, 1);
  });
}

if (isMainThread) {
  test("an expired turn never starts a terminal or process inside another launch", t => {
    const gate = new Int32Array(new SharedArrayBuffer(8));
    gate[0] = 1;
    let now = 0;
    t.mock.method(Date, "now", () => now += 6000);
    for (const enter of [startTerminal, startProcess]) {
      assert.throws(() => enter(gate, () => assert.fail("entered")), /busy/);
      assert.deepEqual([...gate], [1, 0]);
    }
  });

  test("a second terminal waits at the gate until the first has left", { timeout: 30_000 }, async () => {
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const state = new Int32Array(new SharedArrayBuffer(20));
    const start = (first) => once(new Worker(new URL(import.meta.url), { workerData: { gate, state, first } }), "exit");
    const one = start(true);
    while (Atomics.load(state, INSIDE) !== 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await Promise.all([one, start(false)]);
    assert.deepEqual({ arrived: state[ARRIVED], inside: state[INSIDE], overlaps: state[OVERLAPS], runs: state[RUNS], gate: [...gate] }, { arrived: 2, inside: 0, overlaps: 0, runs: 2, gate: [0, 0] });
  });
}
