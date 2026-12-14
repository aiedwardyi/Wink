import { mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { DEVICE_STALE_MS, listDevices, writeDeviceRecord, type DeviceRecord } from "./device-sync.ts";

// A directory pass sees the account records even when the local chat mirror is behind.
function simulation() {
  let now = 1_800_000_000_000;
  const account = new Map<string, DeviceRecord>();
  function pc(id: string) {
    const folder = mkdtempSync(join(homedir(), "devices-"));
    const publish = (name: string) => {
      const record = { deviceId: id, name, host: id + ".test.ts.net", lastSeen: now };
      account.set(id, record);
      writeDeviceRecord(folder, record, now);
    };
    publish(id);
    return {
      publish,
      mirror() {
        for (const record of account.values()) writeDeviceRecord(folder, record, record.lastSeen);
      },
      list: () => listDevices(folder, id, now, undefined, () => false, undefined, [...account.values()]),
    };
  }
  return { pc, advance: (ms: number) => { now += ms; } };
}

it("shows a second PC joining on the next account pass without restarting the first", () => {
  const { pc } = simulation();
  const laptop = pc("laptop");
  expect(laptop.list()).toHaveLength(1);
  const home = pc("home");
  for (const view of [laptop, home]) expect(view.list().map(row => row.name)).toEqual(["home", "laptop"]);
});

it("updates a renamed PC even when the previous name is still mirrored", () => {
  const { pc, advance } = simulation();
  const laptop = pc("laptop");
  const home = pc("home");
  laptop.mirror();
  advance(1);
  home.publish("Studio");
  expect(laptop.list().find(row => !row.current)?.name).toBe("Studio");
});

it("shows a missed heartbeat as offline during chat catch-up and recovers on return", () => {
  const { pc, advance } = simulation();
  const laptop = pc("laptop");
  const home = pc("home");
  laptop.mirror();
  advance(DEVICE_STALE_MS + 1);
  expect(laptop.list().find(row => !row.current)).toMatchObject({ offline: true, checking: false });
  home.publish("home");
  expect(laptop.list().find(row => !row.current)).toMatchObject({ offline: false, checking: false });
});

it("gives an older laptop mirror the same list as a fully synced PC", () => {
  const { pc } = simulation();
  const laptop = pc("laptop");
  const home = pc("home");
  laptop.mirror();
  pc("studio");
  home.mirror();
  expect(laptop.list().map(row => row.name)).toEqual(home.list().map(row => row.name));
});
