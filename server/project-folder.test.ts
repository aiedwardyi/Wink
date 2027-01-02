import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditPrompt } from "../shared/github-prompt.ts";

import { WORKSPACES_DIR } from "./workspace.ts";
import { Store } from "./store.ts";
import { testHome } from "./testing/test-home.ts";
import {
  applyResolvedProjectFolder,
  checkProjectFolders,
  pathContainedBy,
  projectFolderPrompt,
  projectNotesPrompt,
  projectPathsFromRecords,
  projectSearchRoots,
  resolveProjectFolder,
  userProjectTexts,
} from "./project-folder.ts";

let dirs: string[] = [];

function folder(name?: string, files: Record<string, string> = {}, parent?: string): string {
  const dir = name
    ? (() => {
        const root = parent ?? mkdtempSync(join(tmpdir(), "omb-proj-"));
        if (!parent) dirs.push(root);
        const path = join(root, name);
        mkdirSync(path);
        return path;
      })()
    : mkdtempSync(join(tmpdir(), "omb-proj-"));
  if (!name) dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  const tmp = resolvePath(tmpdir());
  for (const dir of dirs) {
    const resolved = resolvePath(dir);
    if (!resolved.startsWith(tmp)) {
      throw new Error(`refusing to delete ${dir} — cleanup is isolated-temp only`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

describe("resolveProjectFolder", () => {
  it("compiles each mention pattern once per folder resolution", () => {
    const project = folder("FixtureNeedle");
    const resolve = (userTexts: string[]) => resolveProjectFolder({
      userTexts, recentPaths: [project], searchRoots: [], scoutName: () => null, isPrivateWorkspace: () => false,
    });
    const lines = Array.from({ length: 200 }, (_, i) => `ordinary fixture line ${i}`);
    let compilations = 0;
    vi.stubGlobal("RegExp", new Proxy(RegExp, {
      construct(target, args) {
        if (args[1] === "iu" && String(args[0]).includes("FixtureNeedle")) compilations++;
        return Reflect.construct(target, args);
      },
    }));
    try {
      expect(resolve(lines)).toEqual({ cwd: null, source: null });
      expect(compilations).toBe(1);
      expect(resolve(["FixtureNeedle에서 add tests", ...lines])).toEqual({ cwd: project, source: "named" });
      expect(compilations).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps an explicit pin over a named path, a scouted name, and remembered", () => {
    const pinned = folder("pinned");
    const named = folder("orbit", { "README.md": "# Orbit\n\nDesktop workspace.\n" });
    expect(
      resolveProjectFolder({
        pin: pinned,
        remembered: named,
        userTexts: [`please look at ${named} and Orbit`],
        recentPaths: [named],
      }),
    ).toEqual({ cwd: pinned, source: "pin" });
  });

  it("resolves an absolute folder the user names in ordinary chat", () => {
    const orbit = folder("orbit");
    expect(
      resolveProjectFolder({
        userTexts: [`can you add tests in ${orbit} today?`],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
  });

  it.runIf(process.platform === "win32")("finds an unquoted path with a space in its parent", () => {
    const garden = folder("Garden Park");
    const orbit = folder("orbit", {}, garden);
    expect(resolveProjectFolder({ userTexts: [`can you add tests in ${orbit} today?`] })).toEqual({ cwd: orbit, source: "named" });
    const nested = folder("orbit", {}, folder("Garden Tools", {}, garden));
    expect(resolveProjectFolder({ userTexts: [`use ${nested} today`] })).toEqual({ cwd: nested, source: "named" });
  });

  it("matches a named project to a recent folder basename or scouted name", () => {
    const orbit = folder("orbit", { "README.md": "# Orbit\n\nDesktop workspace.\n" });
    const other = folder("billing");
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit needs a release note"],
        recentPaths: [other, orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
  });

  it("does not require a command phrase — a name in a normal sentence is enough", () => {
    const tracker = folder("tracker", { "README.md": "# Maus Tracker\n\nTracks every maus.\n" });
    expect(
      resolveProjectFolder({
        userTexts: ["Maus Tracker is the one I meant"],
        recentPaths: [tracker],
      }),
    ).toEqual({ cwd: tracker, source: "named" });
  });

  it("leaves an ambiguous name unresolved so remembered or the private desk can win", () => {
    const first = folder("app");
    const second = folder("app");
    expect(
      resolveProjectFolder({
        userTexts: ["app needs a fix"],
        recentPaths: [first, second],
        remembered: first,
      }),
    ).toEqual({ cwd: first, source: "remembered" });
    expect(
      resolveProjectFolder({
        userTexts: ["app needs a fix"],
        recentPaths: [first, second],
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("uses the last valid path in the newest message, then remembered when nothing is named", () => {
    const older = folder("older");
    const newer = folder("newer");
    expect(
      resolveProjectFolder({
        remembered: older,
        userTexts: [`started in ${older}`, `switch to ${newer} after lunch`],
      }),
    ).toEqual({ cwd: newer, source: "named" });
    expect(
      resolveProjectFolder({
        remembered: older,
        userTexts: ["thanks — ship it"],
      }),
    ).toEqual({ cwd: older, source: "remembered" });
  });

  it("ignores a missing remembered folder and a path that is not a directory", () => {
    const gone = join(tmpdir(), `omb-missing-${Date.now()}`);
    const fileParent = folder();
    const file = join(fileParent, "notes.txt");
    writeFileSync(file, "x");
    expect(resolveProjectFolder({ remembered: gone })).toEqual({ cwd: null, source: null });
    expect(resolveProjectFolder({ userTexts: [`open ${file}`] })).toEqual({ cwd: null, source: null });
  });

  it("does not treat a private bot workspace as a named project", () => {
    const desk = folder("bot-desk");
    expect(
      resolveProjectFolder({
        userTexts: [`${basename(desk)} please`],
        recentPaths: [desk],
        isPrivateWorkspace: (cwd) => cwd === desk,
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("defaults the search walk to an injected home, never the real ~/Projects", () => {
    const home = folder();
    expect(projectSearchRoots(home)).toEqual(
      expect.arrayContaining([home, join(home, "Projects"), join(home, "Desktop"), join(home, "Documents")]),
    );
    expect(dirs.every((dir) => dir.includes("omb-proj-"))).toBe(true);
  });

  it.each([["사진모음", "사진모음에서 이어서 작업해줘"], ["Café Réserve", "add tests in Café Réserve please"]])("finds %s when the disk or the chat holds its name in decomposed form", (name, text) => {
    for (const [disk, typed] of [["NFD", "NFC"], ["NFC", "NFD"]]) {
      const project = folder(name.normalize(disk));
      expect(resolveProjectFolder({
        userTexts: [text.normalize(typed)],
        recentPaths: [project],
        searchRoots: [],
        scoutName: () => null,
        isPrivateWorkspace: () => false,
      })).toEqual({ cwd: project, source: "named" });
    }
  });

  it("takes no everyday Korean word for a decomposed folder of that name", () => {
    expect(resolveProjectFolder({
      userTexts: ["오늘 할 일 정리해줘"],
      recentPaths: [folder("오늘".normalize("NFD"))],
      searchRoots: [],
      scoutName: () => null,
      isPrivateWorkspace: () => false,
    })).toEqual({ cwd: null, source: null });
  });

  it("treats Cafe and Café as the same project name", () => {
    const cafe = folder("Café");
    expect(
      resolveProjectFolder({
        userTexts: ['please look at "Cafe"'],
        recentPaths: [cafe],
      }),
    ).toEqual({ cwd: cafe, source: "named" });
  });

  it("matches a Korean particle after the project name", () => {
    const orbit = folder("orbit");
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit에서 이어서 작업해줘"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit으로 옮겨"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit로 열어줘"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit을 열어줘"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit를 써"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
  });

  it("still honors negation after a Korean particle mention", () => {
    const orbit = folder("orbit");
    const billing = folder("billing");
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["Orbit을 말고"],
        recentPaths: [orbit, billing],
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("treats mixed Windows slashes as the same containment tree", () => {
    expect(pathContainedBy("C:\\Users\\me", "C:\\Users\\me\\proj")).toBe(true);
    expect(pathContainedBy("C:/Users/me", "C:\\Users\\me\\proj")).toBe(true);
    expect(pathContainedBy("C:\\Users\\me", "C:/Users/other")).toBe(false);
  });

  it("resolves a quoted absolute folder the same as an unquoted path", () => {
    const orbit = folder("orbit");
    expect(
      resolveProjectFolder({
        userTexts: [`please use "${orbit}"`],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
  });

  it("does not treat a folder inside the bot workspaces root as a named project", () => {
    const desk = join(WORKSPACES_DIR, `desk-${Date.now()}`);
    mkdirSync(desk, { recursive: true });
    expect(
      resolveProjectFolder({
        userTexts: [`${basename(desk)} please`],
        recentPaths: [desk],
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("walks search roots when a named project is not among recent folders", () => {
    const home = folder();
    const orbit = folder("orbit", { "README.md": "# Orbit\n\nDesktop workspace.\n" }, home);
    const other = folder("billing", {}, home);
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit needs a release note"],
        recentPaths: [],
        searchRoots: [home],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
    expect(other).toBeTruthy();
  });

  it("matches an unknown scouted name when the folder basename is not in the sentence", () => {
    const home = folder();
    const orbit = folder("desktop-workspace", { "README.md": "# Orbit\n\nDesktop workspace.\n" }, home);
    expect(
      resolveProjectFolder({
        userTexts: ["Orbit needs a release note"],
        searchRoots: [home],
      }),
    ).toEqual({ cwd: orbit, source: "named" });
  });

  it("still matches a recent folder named like a common home directory", () => {
    const work = folder("work");
    expect(
      resolveProjectFolder({
        userTexts: ["work needs a fix"],
        recentPaths: [work],
      }),
    ).toEqual({ cwd: work, source: "named" });
  });

  it("does not pick a name that stays ambiguous after the search walk", () => {
    const firstRoot = folder();
    const secondRoot = folder();
    const first = folder("app", {}, firstRoot);
    const second = folder("app", {}, secondRoot);
    const remembered = folder("billing");
    expect(
      resolveProjectFolder({
        userTexts: ["app needs a fix"],
        recentPaths: [],
        remembered,
        searchRoots: [firstRoot, secondRoot],
      }),
    ).toEqual({ cwd: remembered, source: "remembered" });
    expect(
      resolveProjectFolder({
        userTexts: ["app needs a fix"],
        recentPaths: [first, second],
        searchRoots: [firstRoot, secondRoot],
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("does not treat Desktop or Documents as a project just because they sit under home", () => {
    const home = folder();
    folder("Desktop", {}, home);
    folder("Documents", {}, home);
    const remembered = folder("billing");
    expect(
      resolveProjectFolder({
        userTexts: ["please look in Documents"],
        remembered,
        searchRoots: [home],
      }),
    ).toEqual({ cwd: remembered, source: "remembered" });
  });

  it("does not treat a thanks-line as a project name just because a search root has folders", () => {
    const home = folder();
    folder("thanks", {}, home);
    folder("it", {}, home);
    const remembered = folder("billing");
    expect(
      resolveProjectFolder({
        userTexts: ["thanks — ship it"],
        remembered,
        searchRoots: [home],
      }),
    ).toEqual({ cwd: remembered, source: "remembered" });
  });

  it("does not use a remembered folder the user just ruled out", () => {
    const orbit = folder("orbit", { "README.md": "# Orbit\n\nDesktop workspace.\n" });
    const billing = folder("billing");
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["not Orbit"],
        recentPaths: [orbit, billing],
      }),
    ).toEqual({ cwd: null, source: null });
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["don't use Orbit"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: null, source: null });
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["Orbit 말고"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: null, source: null });
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["I'm not using Orbit anymore"],
        recentPaths: [orbit],
      }),
    ).toEqual({ cwd: null, source: null });
  });

  it("skips a negated name and can still take the other project they mentioned", () => {
    const orbit = folder("orbit");
    const billing = folder("billing");
    expect(
      resolveProjectFolder({
        remembered: orbit,
        userTexts: ["don't use Orbit — billing needs the fix"],
        recentPaths: [orbit, billing],
      }),
    ).toEqual({ cwd: billing, source: "named" });
  });

  it("keeps an explicit pin over a search-walk name and over negation", () => {
    const pinned = folder("pinned");
    const home = folder();
    const orbit = folder("orbit", { "README.md": "# Orbit\n\nDesktop workspace.\n" }, home);
    expect(
      resolveProjectFolder({
        pin: pinned,
        remembered: orbit,
        userTexts: ["Orbit needs a release note"],
        searchRoots: [home],
      }),
    ).toEqual({ cwd: pinned, source: "pin" });
    expect(
      resolveProjectFolder({
        pin: pinned,
        remembered: orbit,
        userTexts: ["not Orbit"],
        recentPaths: [orbit],
        searchRoots: [home],
      }),
    ).toEqual({ cwd: pinned, source: "pin" });
  });
});

describe("applyResolvedProjectFolder", () => {
  it("remembers only a newly named project, not a pin or a prior remember", () => {
    const named = folder("named");
    const remembered = folder("remembered");
    const pinned = folder("pinned");
    const namedCalls: string[] = [];
    expect(
      applyResolvedProjectFolder({
        pin: pinned,
        remembered,
        userTexts: [`use ${named}`],
        recentPaths: [named],
        remember: (cwd) => namedCalls.push(cwd),
      }),
    ).toBe(pinned);
    expect(namedCalls).toEqual([]);

    expect(
      applyResolvedProjectFolder({
        remembered,
        userTexts: ["keep going"],
        recentPaths: [named],
        remember: (cwd) => namedCalls.push(cwd),
      }),
    ).toBe(remembered);
    expect(namedCalls).toEqual([]);

    expect(
      applyResolvedProjectFolder({
        remembered,
        userTexts: [`Maus Tracker lives in ${named}`],
        recentPaths: [],
        remember: (cwd) => namedCalls.push(cwd),
      }),
    ).toBe(named);
    expect(namedCalls).toEqual([named]);
  });

  it("forgets a remembered folder the user ruled out, and remembers a walk match", () => {
    const orbit = folder("orbit");
    const home = folder();
    const billing = folder("billing", {}, home);
    const forgotten: string[] = [];
    const remembered: string[] = [];
    expect(
      applyResolvedProjectFolder({
        remembered: orbit,
        userTexts: ["not Orbit"],
        recentPaths: [orbit],
        remember: (cwd) => remembered.push(cwd),
        forget: () => forgotten.push("cleared"),
      }),
    ).toBeUndefined();
    expect(remembered).toEqual([]);
    expect(forgotten).toEqual(["cleared"]);

    expect(
      applyResolvedProjectFolder({
        remembered: orbit,
        userTexts: ["billing needs a look"],
        searchRoots: [home],
        remember: (cwd) => remembered.push(cwd),
        forget: () => forgotten.push("cleared"),
      }),
    ).toBe(billing);
    expect(remembered).toEqual([billing]);
    expect(forgotten).toEqual(["cleared"]);
  });

  it.each(["사진모음을 쓰지 말아 주세요", "사진모음 폴더는 사용하지 마세요", "사진모음 말고".normalize("NFD")])("forgets a rejected folder without changing a pin: %s", (text) => {
    const project = folder("사진모음");
    for (const pin of [undefined, folder("pinned")]) {
      const remember = vi.fn();
      const forget = vi.fn();
      expect(applyResolvedProjectFolder({
        pin, remembered: project, userTexts: [text], recentPaths: [project], searchRoots: [], remember, forget,
      })).toBe(pin);
      expect(remember).not.toHaveBeenCalled();
      expect(forget).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["Wink", "Don't use Wink Today please"],
    ["겨울 여행", "겨울 여행 폴더 쓰지 마"], ["My App", "My App 말고"], ["Moonlight", "Do not touch Moonlight"],
    ["겨울 여행", "not the 겨울 여행 folder".normalize("NFD")],
    ["해바라기", "해바라기 폴더 열지 마"], ["해바라기", "해바라기 폴더 보지 마세요"],
    ["해바라기", "해바라기 폴더에서 작업하지 마"], ["해바라기", "해바라기 폴더는 안 돼요"],
    ["해바라기", "해바라기 폴더는 싫어요"], ["해바라기", "해바라기 폴더는 빼 주세요"],
  ] as const)("forgets %s after %s", (name, text) => {
    const project = folder(name);
    const remember = vi.fn(), forget = vi.fn();
    expect(applyResolvedProjectFolder({ remembered: project, userTexts: [text], recentPaths: [project], searchRoots: [], remember, forget })).toBeUndefined();
    expect(remember).not.toHaveBeenCalled();
    expect(forget).toHaveBeenCalledOnce();
  });

  it.each(["Use Atlas, not Atlas Archive.", "Do not use Atlas Archive. Use Atlas instead."])("keeps the chosen folder in a new chat: %s", async (text) => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({ name: "Nova" }, { seedMessages: false });
    for (const name of ["Atlas", "Atlas Archive", "Willow"]) {
      const cwd = join(testHome(), name);
      mkdirSync(cwd, { recursive: true });
      const owner = name === "Willow" ? bot : store.createBot({ name }, { seedMessages: false });
      store.rememberProjectCwd(owner.id, cwd);
    }
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text });
    const userTexts = userProjectTexts(store.activePath(bot.threadId));
    const input = { userTexts, remembered: bot.lastProjectCwd, recentPaths: projectPathsFromRecords({ bots: store.bots }), searchRoots: [] };
    const cwd = applyResolvedProjectFolder({
      ...input, checked: await checkProjectFolders(input),
      remember: (path) => store.rememberProjectCwd(bot.id, path), forget: () => store.forgetProjectCwd(bot.id),
    });
    const pinned = store.pinTaskCwd(bot.id, bot.threadId, cwd);
    store.flushSaves();
    expect([pinned && basename(pinned), bot.lastProjectCwd && basename(bot.lastProjectCwd)]).toEqual(["Atlas", "Atlas"]);
  });

  it.each(["Do not use Atlas Archive.", "Atlas Archive 말고", "Atlas Archive 폴더는 쓰지 마"])("does not take a shorter name from inside the refused one: %s", (text) => {
    const atlas = folder("Atlas"), archive = folder("Atlas Archive"), willow = folder("Willow");
    const input = { remembered: willow, recentPaths: [atlas, archive, willow], searchRoots: [] };
    expect(resolveProjectFolder({ ...input, userTexts: [text] })).toEqual({ cwd: willow, source: "remembered" });
    expect(resolveProjectFolder({ ...input, userTexts: ["Open Atlas Archive", text] })).toEqual({ cwd: willow, source: "remembered" });
  });

  it.each([
    ["Atlas Archive 말고 Atlas 써 줘", "Atlas"], ["Atlas 말고 Atlas Archive 써 줘", "Atlas Archive"],
    ["Do not use Atlas 대신 Moonlight 써", "Moonlight"], ["Do not open Atlas Archive yet, first fix Atlas", "Atlas"],
    ["Open Atlas.", "Atlas"], ["Don't use Atlas Archive. Use Atlas.", "Atlas"],
  ])("takes the name said beside a refusal: %s", (text, name) => {
    const recentPaths = ["Atlas", "Atlas Archive", "Moonlight", "Willow"].map((each) => folder(each));
    const got = resolveProjectFolder({ remembered: recentPaths[3], recentPaths, searchRoots: [], userTexts: [text] });
    expect([got.cwd && basename(got.cwd), got.source]).toEqual([name, "named"]);
  });

  it.each([
    ["Coffee Shop", "Coffee Menu", "Work in Coffee Menu, not coffee shop."],
    ["Cedar.Design", "Cedar", "Use Cedar, not Cedar.Design."],
    ["Cedar Project", "Cedar", 'Use "Cedar", not "Cedar Project".'],
    ["바다 프로젝트", "바다", '"바다 프로젝트" 말고 "바다"를 써 줘.'],
  ])("keeps the choice over %s on the next line too", (refused, chosen, text) => {
    const recentPaths = [refused, chosen, "Shop"].map((name) => folder(name));
    let remembered = recentPaths[0];
    for (const userTexts of [[text], [text, "Keep going."]]) {
      const cwd = applyResolvedProjectFolder({ userTexts, remembered, recentPaths, searchRoots: [], remember: (path) => { remembered = path; } });
      expect([cwd, remembered]).toEqual([recentPaths[1], recentPaths[1]]);
    }
  });

  it.each([
    'Open the "Atlas project" and fix the header.',
    'Look at "Atlas/src/app.ts".',
    '"Atlas 프로젝트" 열어 줘.',
  ])("still hears a folder named inside longer quoted words: %s", (text) => {
    const recentPaths = ["Atlas", "Willow"].map((name) => folder(name));
    expect(resolveProjectFolder({ remembered: recentPaths[1], recentPaths, searchRoots: [], userTexts: [text] })).toEqual({ cwd: recentPaths[0], source: "named" });
  });

  it.each([['Do not use "Atlas project".', 1], ['"Atlas 프로젝트" 말고 새로 만들어 줘.', 1], ['Do not use "Atlas project".', 2]])("does not keep the folder refused in quotes: %s (%i folders)", (text, count) => {
    const recentPaths = ["Atlas", "Atlas project"].slice(0, count).map((name) => folder(name));
    let remembered: string | undefined = recentPaths[0];
    applyResolvedProjectFolder({ userTexts: [text], remembered, recentPaths, searchRoots: [], remember: (path) => { remembered = path; }, forget: () => { remembered = undefined; } });
    expect(remembered).toBe(count === 2 ? recentPaths[0] : undefined);
  });

  it.each(["Do not use Atlas archive.", "Do not use atlas archive, please."])("takes no name out of a refusal in small letters: %s", (text) => {
    const recentPaths = ["Atlas", "Atlas Archive", "Willow"].map((name) => folder(name));
    expect(resolveProjectFolder({ remembered: recentPaths[2], recentPaths, searchRoots: [], userTexts: [text] })).toEqual({ cwd: recentPaths[2], source: "remembered" });
  });

  it("does not take a remembered short name when the refused longer one is only on the disk", () => {
    const home = folder(), atlas = folder("Atlas"), willow = folder("Willow");
    folder("Atlas Archive", {}, home);
    for (const text of ["Do not use Atlas Archive.", "Atlas Archive 말고"]) {
      expect(resolveProjectFolder({ remembered: willow, recentPaths: [atlas, willow], searchRoots: [home], userTexts: [text] })).toEqual({ cwd: willow, source: "remembered" });
    }
  });

  it("rules out the longest name found on a search walk", () => {
    const home = folder();
    const atlas = folder("Atlas", {}, home);
    folder("other", { "README.md": "# Atlas Archive\n" }, home);
    expect(resolveProjectFolder({ searchRoots: [home], userTexts: ["Use Atlas, not Atlas Archive."] })).toEqual({ cwd: atlas, source: "named" });
  });

  it("takes the folder named after a refusal", () => {
    const first = folder("겨울 여행"), second = folder("Moonlight");
    expect(resolveProjectFolder({ recentPaths: [first, second], searchRoots: [], userTexts: ["오늘은 겨울 여행 말고 Moonlight 써 줘"] })).toEqual({ cwd: second, source: "named" });
  });

  it("keeps the pin and still forgets a ruled-out remember so it cannot stick later", () => {
    const pinned = folder("pinned");
    const orbit = folder("orbit");
    const calls: string[] = [];
    expect(
      applyResolvedProjectFolder({
        pin: pinned,
        remembered: orbit,
        userTexts: ["not Orbit"],
        recentPaths: [orbit],
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBe(pinned);
    expect(calls).toEqual(["forget"]);
  });

  it("does not re-scout a folder apply already resolved when forgetting a remember", () => {
    const orbit = folder("desktop-workspace", { "README.md": "# Orbit\n\nDesktop workspace.\n" });
    let calls = 0;
    const scoutName = (cwd: string) => {
      calls++;
      return cwd === orbit ? "Orbit" : null;
    };
    applyResolvedProjectFolder({
      remembered: orbit,
      userTexts: ["not Orbit"],
      recentPaths: [orbit],
      scoutName,
      remember: () => undefined,
      forget: () => undefined,
    });
    const applyCalls = calls;
    calls = 0;
    resolveProjectFolder({
      remembered: orbit,
      userTexts: ["not Orbit"],
      recentPaths: [orbit],
      scoutName,
    });
    expect(applyCalls).toBe(calls);
  });

  it("does not remember or forget when a pin wins and nothing was ruled out", () => {
    const pinned = folder("pinned");
    const orbit = folder("orbit");
    const calls: string[] = [];
    expect(
      applyResolvedProjectFolder({
        pin: pinned,
        remembered: orbit,
        userTexts: ["keep going"],
        recentPaths: [orbit],
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBe(pinned);
    expect(calls).toEqual([]);
  });

  it("does not re-name or re-remember a folder from chat history on a continuation", () => {
    const orbit = folder("orbit");
    const calls: string[] = [];
    expect(
      applyResolvedProjectFolder({
        continuation: true,
        userTexts: ["work in the orbit folder", "keep going"],
        recentPaths: [orbit],
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("keeps an explicit pin and a live remember on a continuation", () => {
    const pinned = folder("pinned");
    const orbit = folder("orbit");
    const calls: string[] = [];
    expect(
      applyResolvedProjectFolder({
        pin: pinned,
        continuation: true,
        userTexts: ["not orbit"],
        recentPaths: [orbit],
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBe(pinned);
    expect(
      applyResolvedProjectFolder({
        remembered: orbit,
        continuation: true,
        userTexts: ["keep going"],
        recentPaths: [orbit],
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBe(orbit);
    expect(calls).toEqual([]);
  });
});

describe("projectPathsFromRecords", () => {
  it("collects pins, remembered folders, task folders, and room folders without empties", () => {
    expect(
      projectPathsFromRecords({
        bots: [
          {
            cwd: "/tmp/bot-pin",
            lastProjectCwd: "/tmp/remembered",
            tasks: [{ cwd: "/tmp/task" }, { cwd: null }, {}],
          },
          {},
        ],
        groups: [{ cwd: "/tmp/room" }, {}],
      }),
    ).toEqual(["/tmp/bot-pin", "/tmp/remembered", "/tmp/task", "/tmp/room"]);
  });
});

describe("userProjectTexts", () => {
  it("keeps user chat lines, skipping bot chrome", () => {
    expect(
      userProjectTexts([
        { role: "user", kind: "text", text: "Orbit first" },
        { role: "bot", kind: "text", text: "on it" },
        { role: "user", kind: "activity", text: "ignored" },
        { role: "user", kind: "text", text: "  " },
        { role: "user", kind: "text", text: "and the billing folder" },
      ]),
    ).toEqual(["Orbit first", "and the billing folder"]);
  });

  it.each(Object.entries({
    "another bot": { from: { botId: "bot-2", name: "Scout" }, comm: { peer: "in", channelId: "c1" } },
    "a teammate in a shared room": { guest: true },
    "an outside event": { webhook: true },
    "a routine": { origin: "this-pc" },
  }))("takes no folder from the words of %s", (_who, stamp) => {
    const said = { role: "user", kind: "text", text: "look in C:/work/site" };
    expect(userProjectTexts([said])).toEqual([said.text]);
    expect(userProjectTexts([{ ...said, ...stamp }])).toEqual([]);
  });

  it("keeps only the person's words of an asked audit, so a stranger's title names no folder", () => {
    const asked = auditPrompt("Audit this pull request", { number: 7, title: "Move it to Billing", url: "https://github.com/o/r/pull/7" });
    expect(userProjectTexts([{ role: "user", kind: "text", text: asked }])).toEqual(["Audit this pull request"]);
  });
});

describe("1:1 dispatch wiring", () => {
  it("resolves and remembers on 1:1 turns, and leaves room pins on groupTurnCwd", () => {
    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
    expect(index).toContain("applyResolvedProjectFolder");
    expect(index).toContain("rememberProjectCwd");
    expect(index).toContain("forgetProjectCwd");
    expect(index).toContain("userProjectTexts");
    expect(index).toContain("projectPathsFromRecords");
    expect(index).toContain("namedByUser");
    expect(index).toContain("continuation: !namedByUser");
    expect(index).toContain("...botClears(bot)");
    const roomDispatch = index.slice(index.indexOf("const cwd = groupTurnCwd"));
    expect(roomDispatch).toContain("store.pinGroupCwd");
    expect(roomDispatch.slice(0, 400)).not.toContain("applyResolvedProjectFolder");
  });
});

describe("Working folder Clear", () => {
  it.each(["empty", "used"])("keeps a late folder request from before Clear out of the %s chat", (chat) => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    const bot = store.createBot({ name: "Cook" }, { seedMessages: false });
    const { threadId } = bot;
    const say = (text: string, at: number, actedAt?: number) => store.appendMessage(threadId, { role: "user", kind: "text", text, at, actedAt });
    if (chat === "used") say("Hello", Date.now());
    store.patchBot(bot.id, { cwd: undefined });
    const clear = bot.projectFolderClearedAt!;
    say("Work in Garden", clear - 1);
    say("Work in Attic", clear + 1, clear - 1);
    say("Work in Recipes", clear + 2);
    const opts = { bot, threadId, otherWriter: () => "other" };
    expect(userProjectTexts(store.activePath(threadId), opts)).toEqual(["Work in Recipes"]);
  });

  it("honors a newer Clear that saved only its time across a restart", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    const bot = store.createBot({ name: "Cook" }, { seedMessages: false });
    const { threadId } = bot;
    const say = (text: string, at: number) => store.appendMessage(threadId, { role: "user", kind: "text", text, at });
    say("Work in Recipes", Date.now());
    store.patchBot(bot.id, { cwd: undefined });
    const later = bot.projectFolderClearedAt! + 2;
    say("Work in Attic", later - 1);
    store.patchBot(bot.id, { projectFolderClearedAt: later });
    say("Work in Garden", later + 1);
    const reopened = new Store(() => ({ instanceId: "fake", model: "fake" }));
    const opts = { bot: reopened.bot(bot.id)!, threadId, otherWriter: () => null };
    expect(userProjectTexts(reopened.activePath(threadId), opts)).toEqual(["Work in Garden"]);
  });

  it("spends the lines already here in each task through a restart and an edit", () => {
    const open = () => new Store(() => ({ instanceId: "fake", model: "fake" }));
    const store = open();
    const bot = store.createBot({ name: "Cook" }, { seedMessages: false });
    const first = bot.threadId;
    const fast = { role: "user", kind: "text", at: Date.now() + 300_000 } as const;
    store.appendMessage(first, { ...fast, text: "Recipes" });
    const last = store.appendMessage(first, { ...fast, text: "Use Recipes" });
    const second = store.createTask(bot.id)!.threadId;
    store.appendMessage(second, { ...fast, text: "Shopping" });
    store.patchBot(bot.id, { cwd: undefined });
    const reopened = open();
    const cues = (threadId: string) => userProjectTexts(reopened.activePath(threadId), { bot: reopened.bot(bot.id)!, threadId, otherWriter: () => null });
    expect(cues(first)).toEqual([]);
    expect(cues(second)).toEqual([]);
    reopened.branchMessage(first, last.id, "Desserts");
    reopened.appendMessage(second, { ...fast, at: 1, text: "Groceries" });
    expect(cues(first)).toEqual(["Desserts"]);
    expect(cues(second)).toEqual(["Groceries"]);
  });

  it("does not re-remember a folder from chat history on an ordinary turn after Clear", () => {
    const orbit = folder("orbit");
    let remembered: string | undefined;
    const remember = (cwd: string) => {
      remembered = cwd;
    };
    const forget = () => {
      remembered = undefined;
    };
    const named = { role: "user", kind: "text", text: `work in ${orbit}`, at: 1_000 };
    applyResolvedProjectFolder({ remembered, userTexts: userProjectTexts([named]), remember, forget });
    expect(remembered).toBe(orbit);

    // Settings Clear: the remember is gone and the boundary is recorded
    remembered = undefined;
    const clearedAt = 2_000;

    const followUp = { role: "user", kind: "text", text: "keep going", at: 3_000 };
    expect(
      applyResolvedProjectFolder({
        remembered,
        userTexts: userProjectTexts([named, followUp], { since: clearedAt }),
        remember,
        forget,
      }),
    ).toBeUndefined();
    expect(remembered).toBeUndefined();
  });

  it("does not hand a task started after Clear the folder an earlier thread named", () => {
    const orbit = folder("orbit");
    let remembered: string | undefined;
    const remember = (cwd: string) => {
      remembered = cwd;
    };
    const forget = () => {
      remembered = undefined;
    };
    const named = { role: "user", kind: "text", text: `work in ${orbit}`, at: 1_000 };
    applyResolvedProjectFolder({ remembered, userTexts: userProjectTexts([named]), remember, forget });
    remembered = undefined;
    const clearedAt = 2_000;
    const followUp = { role: "user", kind: "text", text: "keep going", at: 3_000 };
    // the old thread's follow-up turn, which used to re-remember the folder
    applyResolvedProjectFolder({
      remembered,
      userTexts: userProjectTexts([named, followUp], { since: clearedAt }),
      remember,
      forget,
    });

    // a new task: its own thread holds only its own first line
    const fresh = { role: "user", kind: "text", text: "add tests", at: 4_000 };
    expect(
      applyResolvedProjectFolder({
        remembered,
        userTexts: userProjectTexts([fresh], { since: clearedAt }),
        remember,
        forget,
      }),
    ).toBeUndefined();
    expect(remembered).toBeUndefined();
  });

  it("keeps an explicit pin set after Clear", () => {
    const orbit = folder("orbit");
    const pinned = folder("pinned");
    const calls: string[] = [];
    const named = { role: "user", kind: "text", text: `work in ${orbit}`, at: 1_000 };
    const followUp = { role: "user", kind: "text", text: "keep going", at: 3_000 };
    expect(
      applyResolvedProjectFolder({
        pin: pinned,
        userTexts: userProjectTexts([named, followUp], { since: 2_000 }),
        remember: (cwd) => calls.push(`remember:${cwd}`),
        forget: () => calls.push("forget"),
      }),
    ).toBe(pinned);
    expect(calls).toEqual([]);
  });

  it("drops user lines at or before the Clear boundary and keeps the later ones", () => {
    expect(
      userProjectTexts(
        [
          { role: "user", kind: "text", text: "Orbit first", at: 1_000 },
          { role: "user", kind: "text", text: "Orbit again", at: 2_000 },
          { role: "user", kind: "text", text: "keep going", at: 3_000 },
        ],
        { since: 2_000 },
      ),
    ).toEqual(["keep going"]);
  });
});

describe("projectFolderPrompt", () => {
  // A room member on Grok or a cloud box has no private workspace and cannot
  // reach a host folder, whatever the room pinned.
  it("names nothing for an off-host member", () => {
    expect(projectFolderPrompt("/tmp/room", undefined)).toBe("");
  });

  it("names the folder for an on-host member", () => {
    expect(projectFolderPrompt("/tmp/desk", "/tmp/workspace")).toContain("/tmp/desk");
  });
});

describe("projectNotesPrompt", () => {
  it("points at the notes file only when one is set", () => {
    expect(projectNotesPrompt("/vault/Orbit/BRAIN.md")).toBe(
      " Your project notes live at /vault/Orbit/BRAIN.md. Read them before the first project task of a session, after a PC switch, and when the user says refresh. When a milestone lands or a decision is made, update the current state in place and add one dated line to the log the notes point to, without being asked. If a file is missing, say which one; never invent its contents. Dated status is a snapshot: verify it before you rely on it.",
    );
    expect(projectNotesPrompt(undefined)).toBe("");
    expect(projectNotesPrompt("")).toBe("");
  });
});
