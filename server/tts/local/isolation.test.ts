import { afterAll, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { writeBackup } from "../../backup.ts";
import { writeDeviceRecord } from "../../device-sync.ts";
import { drivePathRule } from "../../drive-mirror.ts";
import { createTempDirs } from "../../testing/cleanup.ts";
import { voiceFolder } from "./files.ts";

const dirs = createTempDirs();
afterAll(dirs.remove);
const home = dirs.make(join(tmpdir(), "voice-backup-"));
const dir = join(home, "test-data");
const model = voiceFolder(dir);
mkdirSync(model, {recursive:true});
writeFileSync(join(model,"F1.json"),"private voice");
it("daily backup omits downloaded voices", async () => {
  const backup = join(home,"daily");
  await writeBackup({dataDir:dir,dir:backup,maxBytes:1e7,syncFolders:[],pauseMs:0});
  const copied = readdirSync(backup,{recursive:true});
  expect(copied.length).toBeGreaterThan(0);
  expect(copied.join()).not.toContain("F1.json");
});
it("device sync publishes presence without local model files", () => {
  const sync = join(home,"sync");
  writeDeviceRecord(sync, {deviceId:"pc",name:"Test",host:"pc.local"}, 1);
  expect(readdirSync(sync,{recursive:true}).join()).toContain("pc.json");
  expect(readdirSync(sync,{recursive:true}).join()).not.toContain("F1.json");
});
it("Drive never mirrors the local voice tree", () => {
  expect(drivePathRule(voiceFolder("").replaceAll("\\","/")+"/F1.json",
    {profileDeviceId:"pc",writerId:"pc",memoryDeviceId:"0123456789ab"})).toBe("ignore");
});
