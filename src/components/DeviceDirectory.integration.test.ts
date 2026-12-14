// @vitest-environment happy-dom
import { mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider } from "@/state/store";
import { DeviceSwitcher } from "./DeviceSwitcher";
import { createDeviceDirectory } from "../../server/device-directory.ts";
import { listDevices, pickerDevices, viewerDevices, writeDeviceRecord } from "../../server/device-sync.ts";
import { drivePathHash, encodeDrivePath } from "../../server/drive-mirror.ts";
import { GoogleAccount } from "../../server/google-account.ts";
import { FakeDrive } from "../../server/testing/fake-drive.ts";

it.each(["slow", "disabled"])("opens 5090 by name from a freshly signed-in laptop without visiting Home with %s chat sync", async (sync) => {
  const now = 1_800_000_000_000;
  const base = "relay.test";
  const drive = new FakeDrive();
  const account = new GoogleAccount({ id: "test", secret: "test" }, null, {
    fetch: async () => Response.json({ access_token: "test", expires_in: 3600 }),
  });
  const folder = mkdtempSync(join(homedir(), "picker-"));
  const pc = (deviceId: string, name: string, label: string) => {
    const host = `${label.repeat(16)}.${base}`;
    const record = { deviceId, name, host, relayHost: host, lastSeen: now };
    const path = `devices/${deviceId}.json`;
    drive.add(encodeDrivePath(path), { ph: drivePathHash(path) }, Buffer.from(JSON.stringify(record)), [drive.root().id]);
    return record;
  };
  const laptop = pc("local", "Laptop", "a");
  const home = pc("home", "Home", "b");
  const target = pc("studio", "5090", "c");
  writeDeviceRecord(folder, laptop, now);
  writeDeviceRecord(folder, home, now);
  const picture = drive.add(encodeDrivePath("pictures/slow.png"), {}, Buffer.from("picture"), [drive.root().id]);
  let emit: (kind: string) => void;
  vi.stubGlobal("EventSource", class {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      emit = (kind) => this.onmessage?.({ data: JSON.stringify({ kind }) });
    }
    close() {}
  });
  const directory = createDeviceDirectory({
    dataDir: folder, account, self: () => laptop, now: () => now, fetch: drive.fetch,
    changed: (reset) => emit(reset ? "devices.reset" : "devices"),
  });
  vi.stubGlobal("fetch", async (path: string) => {
    if (!path.startsWith("/api/devices")) return Response.json({});
    const devices = pickerDevices(viewerDevices({
      local: true, relay: false, owner: () => false,
      list: (owner) => listDevices(sync === "slow" ? folder : null, laptop.deviceId, now, undefined, () => false, undefined, owner ? directory.read() : []),
    }), null, base, now, true);
    return Response.json({ devices });
  });

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const open = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("ogb", { deviceWindow: { open } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    const children = createElement(DeviceSwitcher);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, { children }))));
    await act(async () => {
      account.setSession({ sub: "one", refreshToken: "test", email: "" });
      await directory.refresh();
    });
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const row = document.querySelector<HTMLButtonElement>('[data-device-id="studio"]');
    expect(row?.textContent).toBe("5090");
    await act(async () => row!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith(target.host, target.name, undefined);
    expect(drive.downloads).not.toContain(picture.id);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
