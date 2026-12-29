import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8").replace(/\r\n/g, "\n");

describe("packaging identity", () => {
  it("owns the auto-update feed, publisher, and homepage", () => {
    const pkg = JSON.parse(read("package.json"));
    const builder = read("electron-builder.yml");
    const workflow = read(".github/workflows/package-win.yml");

    assert.equal(pkg.author.name, "Edward Yi");
    assert.notEqual(pkg.author.name, "Milind Soni");
    assert.equal(pkg.homepage, "https://github.com/aiedwardyi/Wink");
    assert.equal(pkg.repository.url, "https://github.com/aiedwardyi/Wink.git");
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.notEqual(pkg.version, "1.0.0");

    assert.match(builder, /^    owner: aiedwardyi$/m);
    assert.match(builder, /^    repo: orbit-releases$/m);
    assert.match(builder, /^    schemes: \[orbit\]$/m);
    assert.doesNotMatch(builder, /milind-soni/);
    assert.doesNotMatch(builder, /openmausbot-releases/);
    assert.doesNotMatch(builder, /schemes: \[openmausbot\]/);

    assert.match(workflow, /owner: aiedwardyi/);
    assert.match(workflow, /repo: orbit-releases/);
    assert.doesNotMatch(workflow, /grep -q "openmausbot-releases"/);
  });

  it("shows Wink while keeping the installed Orbit identity", () => {
    const pkg = JSON.parse(read("package.json"));
    const builder = read("electron-builder.yml");
    const win = builder.match(/^win:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
    const nsis = builder.match(/^nsis:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";

    assert.match(builder, /^appId: com\.orbit\.agentdesk$/m);
    assert.equal(pkg.name, "orbit-desktop");
    assert.equal(pkg.productName, undefined);
    assert.match(builder, /^productName: Wink$/m);
    assert.match(win, /^  executableName: Orbit$/m);
    assert.doesNotMatch(builder, /^executableName:/m);
    assert.match(nsis, /^  oneClick: true$/m);
    assert.match(nsis, /^  perMachine: false$/m);
    assert.doesNotMatch(nsis, /^  guid:/m);
    for (const [name, script] of Object.entries(pkg.scripts)) {
      assert.doesNotMatch(script, /productName/, name);
    }
  });

  it("names the Linux and mac packages Wink", () => {
    const builder = read("electron-builder.yml");
    const mac = builder.match(/^mac:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
    const dmg = builder.match(/^dmg:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
    const linux = builder.match(/^linux:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";

    assert.match(builder, /^artifactName: Wink-\$\{version\}-\$\{arch\}\.\$\{ext\}$/m);
    assert.doesNotMatch(mac, /^  (productName|executableName|artifactName):/m);
    assert.doesNotMatch(dmg, /^  title:/m);
    assert.match(dmg, /^  artifactName: Wink-\$\{version\}-\$\{arch\}\.dmg$/m);
    assert.doesNotMatch(linux, /^  (productName|artifactName):/m);
    assert.match(linux, /^  executableName: orbit$/m);
    assert.match(linux, /^  vendor: Wink$/m);
    assert.match(linux, /^      Name: Wink$/m);
    assert.match(read("build/linux-after-install.sh"), /^  APP_ROOT=\/opt\/Wink$/m);
    assert.match(read("scripts/verify-linux-package.mjs"), /"Exec=\/opt\/Wink\/orbit %U"/);
    assert.match(read("scripts/after-pack.mjs"), /"Wink\.app"/);
    for (const file of [
      "build/linux-after-install.sh",
      "scripts/verify-linux-package.mjs",
      "scripts/run-linux-package-smoke.mjs",
      ".github/workflows/package-linux.yml",
      ".github/workflows/package-mac.yml",
    ]) {
      assert.doesNotMatch(read(file), /\/opt\/Orbit|Orbit\.app|release\/Orbit/, file);
    }
  });

  it("publishes the Windows release job to aiedwardyi/orbit-releases", () => {
    const release = read(".github/workflows/release.yml");

    assert.match(release, /--repo aiedwardyi\/orbit-releases/);
    assert.match(release, /grep -q "repo: orbit-releases"/);
    assert.doesNotMatch(release, /milind-soni\/openmausbot-releases/);
    assert.doesNotMatch(release, /grep -q "openmausbot-releases"/);
    assert.doesNotMatch(release, /milind-soni\/OpenMausBot/);
    assert.match(release, /cp "Wink-\$VERSION-setup\.exe" Wink-setup\.exe/);
    assert.match(release, /cp "Wink-\$VERSION-setup\.exe" Orbit-setup\.exe/);
    assert.match(release, /--title "Wink \$VERSION"/);
  });

  it("does not ship packaged phone-home defaults to Milind-hosted services", () => {
    const main = read("electron/main.mjs");
    const composio = read("electron/managed-composio.mjs");
    const companion = read("electron/companion-account-service.mjs");

    assert.doesNotMatch(main, /milindsoni201\.workers\.dev/);
    assert.doesNotMatch(composio, /milindsoni201\.workers\.dev/);
    assert.doesNotMatch(main, /accounts\.openmausbot\.com/);
    assert.doesNotMatch(composio, /accounts\.openmausbot\.com/);
    assert.doesNotMatch(companion, /accounts\.openmausbot\.com/);
    assert.doesNotMatch(
      companion,
      /isPackaged \? DEFAULT_COMPANION_CONTROL_PLANE_URL/,
    );
    assert.match(main, /startUpdater\(win, nativeText, \(\) => terminalHost\.liveWorkerCount\(\{ closing: true \}\), \(\) =>\s*fetch\(`http:\/\/127\.0\.0\.1:/);
    assert.match(main, /OMB_PACKAGED: "1"/);
  });

  it("expects DEB metadata to match the Orbit maintainer", () => {
    const linuxVerify = read("scripts/verify-linux-package.mjs");
    const builder = read("electron-builder.yml");

    assert.match(builder, /^  maintainer: Edward Yi /m);
    assert.match(linuxVerify, /"Maintainer: Edward Yi"/);
    assert.doesNotMatch(linuxVerify, /Maintainer: Milind Soni/);
  });

  it("asks for the microphone as Wink, under the bundle id people already allowed", () => {
    const plist = read("electron/resources/speech-helper-Info.plist");
    const value = (key) => plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))?.[1];
    assert.equal(value("CFBundleIdentifier"), "com.openmausbot.app.speech-helper");
    assert.equal(value("CFBundleDisplayName"), "Wink");
    assert.equal(value("CFBundleName"), "Wink");
    for (const key of ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"]) assert.match(value(key), /^Wink /);
  });

  it("tells a refused microphone from a broken one", () => {
    const helper = read("electron/resources/speech-helper.swift");
    assert.match(helper, /authorizationStatus\(for: \.audio\)[\s\S]*"mic-not-authorized"/);
    for (const reason of ["mic-failed", "recognition-error"]) assert.match(helper, new RegExp(`failListening\\("${reason}"\\)`));
  });

  it("asks the macOS permission prompts in Korean on a Korean Mac", () => {
    const builder = read("electron-builder.yml");
    const mac = builder.match(/^mac:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
    assert.match(mac, /^    - from: build\/mac\/ko\.lproj\n      to: ko\.lproj$/m);
    const strings = (file) => Object.fromEntries(read(file).trim().split("\n").map((line) => {
      const match = line.match(/^"(\w+)" = "([^"]+)";$/);
      assert.ok(match, `${file}: ${line}`);
      return [match[1], match[2]];
    }));
    for (const [keys, file] of [
      [[...mac.matchAll(/^    (NS\w+UsageDescription):/gm)].map(([, key]) => key), "build/mac/ko.lproj/InfoPlist.strings"],
      [[...read("electron/resources/speech-helper-Info.plist").matchAll(/<key>(NS\w+UsageDescription)<\/key>/g)].map(([, key]) => key), "electron/resources/speech-helper-ko.strings"],
    ]) {
      const ko = strings(file);
      assert.ok(keys.length > 0, file);
      assert.deepEqual(Object.keys(ko).sort(), [...keys].sort(), file);
      for (const text of Object.values(ko)) assert.match(text, /[가-힣]/, file);
    }
  });
});
