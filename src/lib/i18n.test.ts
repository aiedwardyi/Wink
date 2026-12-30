import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogs, en, ko, type MessageKey } from "./i18n-catalog";
import {
  activeLocale,
  applyLocale,
  detectLocale,
  localeTag,
  persistPreference,
  readPreference,
  resolveLocale,
  translate,
} from "./i18n";
import { teamImportPreview } from "./team-import";

const here = dirname(fileURLToPath(import.meta.url));

it.each([["en", en], ["ko", ko]] as const)("names a page in the Settings menu in every path (%s)", (_locale, words) => {
  const settings = readFileSync(join(here, "../components/SettingsModal.tsx"), "utf8");
  const sections = settings.slice(settings.indexOf("const SECTIONS:"), settings.indexOf("const SECTION_KEY"));
  const labels = new Map([...settings.matchAll(/^  "?([\w-]+)"?: "(settings\.section\.\w+)",/gm)].map(([, id, key]) => [id, words[key as MessageKey]]));
  const pages = [...sections.matchAll(/\{ id: "([^"]+)"/g)].map(([, id]) => labels.get(id));
  expect(pages).toContain(words["settings.section.connections"]);
  const drivers = join(here, "../../server/drivers");
  const engines = readdirSync(drivers).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .flatMap((file) => [...readFileSync(join(drivers, file), "utf8").matchAll(/metadata: \{ displayName: "([^"]+)"/g)].map(([, name]) => name));
  expect(engines).toContain("Gemini (Antigravity)");
  const inside = new Map<string, string[]>([
    [words["settings.section.connections"], engines],
    [words["settings.section.general"], [words["settings.storage.title"], words["settings.updates.title"]]],
    [words["settings.section.devices"], [words["settings.devices.otherWays"]]],
  ]);
  const missing: string[] = [];
  const name = (part: string) => part.trim().split(/ and |(?:에서|으로|로|에|을|를)(?: |$)/)[0]!;
  const native = readFileSync(join(here, "../../electron/i18n.mjs"), "utf8").split("\nconst ko = {")[_locale === "en" ? 0 : 1]!;
  const components = join(here, "../components");
  const drawn = readdirSync(components).filter((file) => file.endsWith(".tsx")).flatMap((file) =>
    [...readFileSync(join(components, file), "utf8").matchAll(/\{t\("settings\.title"\)\}(?: &gt; \{t\("[\w.]+"\)\})+/g)]
      .map(([path]) => [file, path.replaceAll("&gt;", ">").replace(/\{t\("([\w.]+)"\)\}/g, (_, key: MessageKey) => words[key])]));
  expect(drawn.map(([file]) => file)).toContain("DriveFull.tsx");
  for (const [key, text] of [...Object.entries(words), ...[...native.matchAll(/^  "([\w.]+)": "(.*)",$/gm)].map(([, key, text]) => [key, text]), ...drawn] as [string, string][]) {
    const path = /(?:(?<!System )\bSettings|(?<!시스템 )설정)\s*[>→›]\s*([^>→›.,!?\n]+)(?:[>→›]\s*([^>→›.,!?\n]+))?/g;
    for (const [, target, row] of text.matchAll(path)) {
      const page = name(target);
      if (!pages.includes(page)) missing.push(key + " > " + page);
      else if (row && !inside.get(page)?.includes(name(row))) missing.push(key + " > " + page + " > " + name(row));
    }
  }
  expect(missing, "Use the page name shown in Settings").toEqual([]);
});

it("sends nobody to Settings without the page, but for the lines that open it or name its switch", () => {
  const bare = Object.entries(en).filter(([, text]) => /\bin Settings\b(?! *[>→])/.test(text)).map(([key]) => key);
  expect(bare, "Name the page: Settings > Connections").toEqual(["importCard.viewSettings", "onboarding.moreInSettings", "usage.wait.allUsage", "teamRoom.phoneOff"]);
});

it("writes product names in English in Korean copy", () => {
  const hangul = Object.entries(ko).filter(([, text]) => /클로드|코덱스|제미나이|그록|윙크|쿼럼/.test(text)).map(([key, text]) => `${key}: ${text}`);
  expect(hangul, "write product names in English (Claude, Codex, Gemini, Grok, Wink, Quorum), not in Hangul").toEqual([]);
});

it("keeps paired particles out of Korean lines", () => {
  const paired = (["approval.spoken", "approval.spokenRoutine"] as const).filter((key) => ko[key].includes("("));
  const anyLine = Object.entries(ko).filter(([, text]) => /\((?:이|가|을|를|은|는|와|과|으)\)/.test(text)).map(([key, text]) => `${key}: ${text}`);
  expect(anyLine, "write Korean without paired particles like 이(가), 을(를) or (으)로: name the thing ({name} 파일을) or use {name}의").toEqual([]);
  expect(paired, "spoken lines are read aloud: write them without paired particles like 이(가) or 을(를)").toEqual([]);
});

it("keeps paired particles out of first-run Korean lines", () => {
  const paired = Object.entries(ko).filter(([key, text]) => /^(?:onboarding|engineConnect)\.|^chat\.signIn/.test(key) && /\([가-힣]{1,2}\)/.test(text)).map(([key]) => key);
  expect(paired, "first-run lines: write them without paired particles like 이(가) or 을(를), as in {name}의 답변").toEqual([]);
});

it("keeps paired particles out of the chat error and activity lines", () => {
  const paired = (["errors.unfinished", "errors.cliMissing"] as const).filter((key) => /\([가-힣]{1,2}\)/.test(ko[key]));
  expect(paired, "write them without paired particles like 이(가), as in {bot}의 작업").toEqual([]);
});

it.each([["en", en], ["ko", ko]] as const)("names the Devices switch the way Settings does in groups (%s)", (_locale, words) => {
  for (const key of ["teamRoom.phoneOff", "teamRoom.turnOnTitle"] as const) {
    expect(words[key], `${key}: quote the switch by its label, settings.devices.reach`).toContain(`"${words["settings.devices.reach"]}"`);
  }
});

it("speaks 해요 in the empty sidebar and the Devices tab", () => {
  const formal = (["chrome.noBots", "settings.devices.reachUnavailable", "settings.devices.reachUnavailableMac"] as const).filter((key) => /니다/.test(ko[key]));
  expect(formal, "write these in 해요 like the rest of the app, not 합니다").toEqual([]);
});

it("keeps English effort chips short and Korean effort explicit", () => {
  expect(translate("en", "model.effortChip", { level: "Medium" })).toBe("Medium");
  expect(translate("ko", "model.effortChip", { level: "중간" })).toBe("추론 중간");
});

it("speaks 해요 in the model tooltip and ends signed-out like 연결됨", () => {
  expect(ko["model.automaticTitle"]).not.toMatch(/니다/);
  expect(ko["accounts.signedOut"].endsWith(".")).toBe(ko["connections.connected"].endsWith("."));
});

it.each(["signIn", "finishInBrowser", "openAgain", "openLink", "enterCode", "notSignedIn", "cancel", "signInFromComputer", "didntFinish", "moreEngines", "fewerEngines", "signOut", "notInstalled", "install"])("translates engine login %s", (name) => {
  const key = `engines.${name}` as MessageKey;
  expect(en[key]).toBeTruthy();
  expect(ko[key]).toMatch(/[가-힣]/);
});

const css = readFileSync(join(here, "../styles.css"), "utf8");
const updateBanner = readFileSync(join(here, "../components/UpdateBanner.tsx"), "utf8");
const chatView = ["ChatView.tsx", "ChatBubble.tsx"]
  .map((file) => readFileSync(join(here, "../components", file), "utf8"))
  .join("\n");
const sidebar = ["Sidebar.tsx", "SidebarConversations.tsx"]
  .map((file) => readFileSync(join(here, "../components", file), "utf8"))
  .join("\n");
const groupWizard = readFileSync(join(here, "../components/GroupWizard.tsx"), "utf8");
const settingsPanel = readFileSync(join(here, "../components/SettingsPanel.tsx"), "utf8");
const createBotSheet = readFileSync(join(here, "../components/CreateBotSheet.tsx"), "utf8");
const engineSetup = readFileSync(join(here, "../components/EngineSetup.tsx"), "utf8");
const approvalCard = readFileSync(join(here, "../components/ApprovalCard.tsx"), "utf8");
const pendingApproval = readFileSync(join(here, "../components/PendingApproval.tsx"), "utf8");
const secretRequestCard = readFileSync(join(here, "../components/SecretRequestCard.tsx"), "utf8");
const modelPicker = readFileSync(join(here, "../components/ModelPicker.tsx"), "utf8");
const renameTitle = readFileSync(join(here, "../components/RenameTitle.tsx"), "utf8");
const enginesSettings = readFileSync(join(here, "../components/EnginesSettings.tsx"), "utf8");
const searchResults = readFileSync(join(here, "../components/SearchResults.tsx"), "utf8");
const roomDetails = readFileSync(join(here, "../components/RoomDetailsPanel.tsx"), "utf8");
const pluginsPanel = readFileSync(join(here, "../components/PluginsPanel.tsx"), "utf8");
const usageSection = readFileSync(join(here, "../components/UsageSection.tsx"), "utf8");
const usageDesk = readFileSync(join(here, "../components/UsageDesk.tsx"), "utf8");
const usageLib = readFileSync(join(here, "usage.ts"), "utf8");
const chatPlanMeters = readFileSync(join(here, "../components/ChatPlanMeters.tsx"), "utf8");
const composer = readFileSync(join(here, "../components/Composer.tsx"), "utf8");
const noEngines = readFileSync(join(here, "../components/NoEngines.tsx"), "utf8");
const onboarding = readFileSync(join(here, "../components/Onboarding.tsx"), "utf8");

function hardcodedKoreanParticles(text: string): string[] {
  return [...text.matchAll(/\{\w+\}["'”’»」』)\]〉》]*([가-힣]+(?:\([가-힣]+\))?)(?=$|\s|\p{P})/gu)]
    .filter((match) => /^(?:은|는|이|가|을|를|와|과|으로|로|이랑|랑|이나|나|이라도|라도|이든|든|아|야|와의|과의|이라는|라는|이라고|라고|이라|라|이란|란|이며|며|으로서|로서|으로써|로써|으로만|로만|으로는|로는|으로도|로도|으로부터|로부터|으로까지|로까지|과는|와는|과도|와도|이랑은|랑은|이랑도|랑도|이나마|나마|이든지|든지|이에요|예요|이었어요|였어요)$/.test(match[1]))
    .map((match) => match[0]);
}

afterEach(() => {
  applyLocale("en");
});

describe("locale detection", () => {
  it("treats Korean OS tags as Korean and everything else as English", () => {
    expect(detectLocale("ko")).toBe("ko");
    expect(detectLocale("ko-KR")).toBe("ko");
    expect(detectLocale("ko_kr")).toBe("ko");
    expect(detectLocale("kor")).toBe("ko");
    expect(detectLocale("en")).toBe("en");
    expect(detectLocale("en-US")).toBe("en");
    expect(detectLocale("ja")).toBe("en");
    expect(detectLocale("zh-CN")).toBe("en");
    expect(detectLocale("")).toBe("en");
    expect(detectLocale(undefined)).toBe("en");
  });

  it("follows the OS until an explicit choice is stored", () => {
    expect(resolveLocale("system", "ko-KR")).toBe("ko");
    expect(resolveLocale("system", "en-GB")).toBe("en");
    expect(resolveLocale("en", "ko-KR")).toBe("en");
    expect(resolveLocale("ko", "en-US")).toBe("ko");
  });
});

describe("catalogs", () => {
  it("names Agentic Mode in both locales and title cases settings labels", () => {
    expect.soft(en["bot.keepGoing"]).toBe("Agentic Mode");
    expect.soft(ko["bot.keepGoing"]).toBe("에이전트 모드");
    expect.soft(en["bot.keepGoingHelp"]).toBe("On: keeps working 24/7.\nOff: answers, then waits for you.");
    expect.soft(ko["bot.keepGoingHelp"]).toBe("켜면 24시간 계속 일해요.\n끄면 답하고 기다려요.");
    expect.soft(en["chat.keepGoingPaused"]).toBe("Agentic Mode is paused because the last two tries didn't get anywhere. You can give the bot a nudge, or turn Agentic Mode back on.");
    expect.soft(en["bot.keepGoingOnMark"]).toBe("Agentic Mode on");
    expect.soft(en["bot.keepGoingPausedMark"]).toBe("Agentic Mode paused");
    expect.soft(ko["bot.keepGoingOnMark"]).toBe("에이전트 모드 켜짐");
    expect.soft(ko["bot.keepGoingPausedMark"]).toBe("에이전트 모드 일시 중지됨");
    expect.soft(en["bot.keepGoingOnMarkHint"]).toBe("Agentic Mode on. Turn it off in Bot Details.");
    expect.soft(en["bot.keepGoingPausedMarkHint"]).toBe("Agentic Mode paused. Turn it off in Bot Details.");
    expect.soft(ko["bot.keepGoingOnMarkHint"]).toBe("에이전트 모드 켜짐. 봇 세부 정보에서 끌 수 있어요.");
    expect.soft(ko["bot.keepGoingPausedMarkHint"]).toBe("에이전트 모드 일시 중지됨. 봇 세부 정보에서 끌 수 있어요.");
    expect.soft(en["bot.leanStartup"]).toBe("Load Skills & Plugins");
    expect.soft(en["settings.replyStyle.title"]).toBe("Reply Style");
  });

  it("explains blocked notification recovery in both languages", () => {
    expect(en["settings.phoneNotifications.state.blocked"]).toMatch(/notifications are off.*browser's settings/i);
    expect(ko["settings.phoneNotifications.state.blocked"]).toMatch(/알림이 꺼져.*브라우저 설정.*켤 수/);
  });

  it("says Switch on the account button in both languages", () => {
    expect([en["usage.desk.use"], en["usage.desk.useAria"]]).toEqual(["Switch", "Switch to {name}"]);
    expect([ko["usage.desk.use"], ko["usage.desk.useAria"]]).toEqual(["전환", "{name} 전환"]);
  });

  it("says Main as 기본 in Korean, as the account rows do", () => {
    expect(ko["accounts.main"]).toBe("기본");
    expect(Object.entries(ko).filter(([, phrase]) => phrase.includes("메인")).map(([key]) => key)).toEqual([]);
    for (const key of ["usage.desk.mainFailed", "usage.desk.mainModel", "usage.desk.mainEffort", "usage.desk.mainUnavailable", "usage.desk.eventMain", "usage.desk.eventMainStays"] as const) {
      expect(en[key], key).toMatch(/\bMain\b/);
      expect(ko[key], key).toContain("기본");
    }
  });

  it("names the Alt+R refresh in the shortcuts help in both languages", () => {
    expect(en["shortcuts.help"]).toContain("Alt+R refreshes Usage while it is open");
    expect(ko["shortcuts.help"]).toContain("Alt+R로 새로고침");
    expect(en["shortcuts.help"]).toMatch(/shell/);
  });

  it("rejects fixed Korean particles after every catalog interpolation", () => {
    const violations = Object.entries(ko).flatMap(([key, phrase]) =>
      hardcodedKoreanParticles(phrase).map((match) => ({ key, match })),
    );
    expect(violations).toEqual([]);
  });

  it("detects particle suffixes through closing punctuation without flagging counters or invariant particles", () => {
    for (const particle of ["은", "는", "이", "가", "을", "를", "와", "과", "으로", "로", "와의", "과의", "이라는", "라는", "이라고", "라고", "이라", "라", "이란", "란", "이며", "며", "이랑", "랑", "이나", "나", "이라도", "라도", "이든", "든", "아", "야"]) {
      for (const closing of ["", "”", "’", '"', "'", ")", "]", "」", "』", "》", "〉", "»", "”)"]) {
        for (const boundary of ["", " 설명", ".", ",", "!", "?", "\n"]) {
          const phrase = `{value}${closing}${particle}${boundary}`;
          expect.soft(hardcodedKoreanParticles(phrase), phrase).toHaveLength(1);
        }
      }
    }
    for (const phrase of [
      "{name}이름", "{count}나열", "{name}로봇", "{name}라이브", "{name}며칠",
      "{name}에게", "{name}에", "{name}에서", "{name}의", "{count}개", "{days}일",
      "{hours}시간", "{minutes}분", "{name} 이름", "{name} 작업 중", "“{query}” 검색 결과",
      "{name}은(는)", "{name}이(가)", "{name}을(를)", "{name}와(과)", "{name}으로(로)",
    ]) {
      expect.soft(hardcodedKoreanParticles(phrase), phrase).toEqual([]);
    }
    for (const particle of ["라고", "라", "란", "며"]) {
      const phrase = `{name}${particle} 합니다`;
      expect.soft(hardcodedKoreanParticles(phrase), phrase).toEqual([`{name}${particle}`]);
    }
    expect(hardcodedKoreanParticles("{name}이 {tool}을 실행합니다")).toEqual(["{name}이", "{tool}을"]);
  });

  it("detects compound and copular particles on both sides of each pair", () => {
    for (const particle of [
      "으로서", "로서", "으로써", "로써", "으로만", "로만", "으로는", "로는",
      "으로도", "로도", "으로부터", "로부터", "으로까지", "로까지",
      "과는", "와는", "과도", "와도", "이랑은", "랑은", "이랑도", "랑도",
      "이나마", "나마", "이든지", "든지", "이에요", "예요", "이었어요", "였어요",
    ]) {
      for (const closing of ["", "”)"]) {
        for (const boundary of ["", " 설명", "."]) {
          const phrase = `{name}${closing}${particle}${boundary}`;
          expect.soft(hardcodedKoreanParticles(phrase), phrase).toEqual([`{name}${closing}${particle}`]);
        }
      }
    }
    for (const phrase of [
      "{name}으로서의미", "{name}로만든", "{name}이랑이름", "{name}나머지",
      "{name}으로서(로서)", "{name}이에요(예요)", "{name}예요(이에요)",
    ]) {
      expect.soft(hardcodedKoreanParticles(phrase), phrase).toEqual([]);
    }
  });

  it("substitutes template values across different runtime values", () => {
    const phrases = [
      ["composer.roomLead", "{name}에게 메시지 보내기"],
      ["room.hint.lead", "답변할 봇을 고르려면 @로 언급하세요."],
      ["chat.conversationAria", "대화 상대: {name}"],
      ["palette.noMatch", "“{query}” 검색 결과가 없습니다"],
      ["search.noMatch", "“{query}” 검색 결과에 메시지가 없습니다"],
      ["bot.rememberedFolderNextTask", "다음 작업 폴더: {folder}"],
      ["bot.rememberedFolderNextTaskHome", "다음 작업 폴더: {folder}"],
      ["approval.spoken", "{name}의 도구 실행 요청이에요. 도구: {tool}. {detail}. 허용할까요?"],
      ["update.available", "사용 가능한 Wink 버전: {version}"],
      ["update.ready", "업데이트 준비 완료: {version}"],
    ] as const;
    for (const value of ["팀장", "도우미", "Read", "1.2.4"]) {
      for (const [key, expected] of phrases) {
        const vars = Object.fromEntries([...expected.matchAll(/\{(\w+)\}/g)].map((match) => [match[1], value]));
        expect(translate("ko", key, vars), key).toBe(expected.replace(/\{\w+\}/g, () => value));
      }
    }
  });

  it("has the same complete-phrase keys in English and Korean", () => {
    expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort());
    // SAFETY: catalog keys are MessageKey; Object.keys widens to string[].
    for (const key of Object.keys(en) as MessageKey[]) {
      expect(en[key].length).toBeGreaterThan(0);
      expect(ko[key].length).toBeGreaterThan(0);
    }
  });

  it("keeps placeholders inside complete phrases, never as glue", () => {
    // SAFETY: catalog keys are MessageKey; Object.keys widens to string[].
    const keys = Object.keys(en) as MessageKey[];
    for (const key of keys) {
      const names = [...en[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      const koNames = [...ko[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(koNames).toEqual(names);
    }
  });

  it("uses Korean word order instead of English fragments", () => {
    expect(ko["composer.placeholder"].startsWith("{name}")).toBe(true);
    expect(ko["composer.placeholder"]).not.toContain("Message {name}");
    expect(ko["room.setupTitle"].startsWith("{name}")).toBe(true);
    expect(ko["chat.conversationAria"].includes("{name}")).toBe(true);
    expect(ko["chrome.botWorking"].startsWith("{name}")).toBe(true);
  });
});

describe("translate", () => {
  it("fills named placeholders without rearranging caller-supplied content", () => {
    const userName = "hello-bot";
    expect(translate("ko", "composer.placeholder", { name: userName })).toContain(userName);
    expect(translate("en", "composer.placeholder", { name: userName })).toBe("Message hello-bot");
    expect(translate("ko", "chrome.youPrefix", { text: "keep this transcript" })).toContain("keep this transcript");
  });

  it("does not treat user or bot text as a message key", () => {
    expect(Object.hasOwn(catalogs.en, "keep this transcript")).toBe(false);
    expect(Object.hasOwn(catalogs.ko, "keep this transcript")).toBe(false);
  });
});

describe("preference persistence", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, val: string) => store.set(key, val),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  };

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["ko-KR", "ko"],
    ["en-US", "en"],
    ["ja-JP", "en"],
  ])("uses %s on first launch to select %s", (osTag, locale) => {
    vi.stubGlobal("navigator", { language: osTag });
    expect(resolveLocale(readPreference())).toBe(locale);
  });

  it("remembers an explicit English or Korean choice", () => {
    persistPreference("ko");
    expect(readPreference()).toBe("ko");
    expect(resolveLocale(readPreference(), "en-US")).toBe("ko");
    expect(activeLocale()).toBe("ko");
    persistPreference("en");
    expect(readPreference()).toBe("en");
    expect(resolveLocale(readPreference(), "ko-KR")).toBe("en");
    expect(activeLocale()).toBe("en");
  });

  it.each([
    ["ko-KR", "ko"],
    ["en-US", "en"],
  ])("remembers Auto on %s and selects %s", (osTag, locale) => {
    vi.stubGlobal("navigator", { language: osTag });
    persistPreference("en");
    persistPreference("system");
    expect(readPreference()).toBe("system");
    expect(resolveLocale(readPreference())).toBe(locale);
    expect(activeLocale()).toBe(locale);
  });
});

describe("fonts", () => {
  it("puts Malgun Gothic in the UI sans fallback stack without a remote font URL", () => {
    expect(css).toMatch(/--font-sans:[\s\S]*"Malgun Gothic"/);
    expect(css).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
  });

  it("leads with Geist only through a token the Korean UI empties", () => {
    expect(css).not.toMatch(/--font-sans:\s*"Geist"/);
    expect(css).toMatch(/--font-sans: var\(--font-geist\) "Inter"/);
    expect(css).toMatch(/html\[lang="ko"\] \{\s*--font-geist: ;\s*\}/);
  });
});

describe("html locale", () => {
  it("stamps a BCP-47 lang tag for the active locale", () => {
    expect(localeTag("ko")).toBe("ko");
    expect(localeTag("en")).toBe("en");
  });
});

describe("complete phrases", () => {
  it("keeps Korean room composer placeholders as complete phrases, not English fragments", () => {
    expect(ko["composer.roomEveryone"]).not.toMatch(/everyone responds|Message \{name\}/i);
    expect(ko["composer.roomMentions"]).not.toMatch(/bring a bot in|Message \{name\}/i);
    expect(ko["composer.roomLead"]).not.toMatch(/responds$|Message \{name\}/i);
    expect(ko["composer.roomDm"]).not.toMatch(/continue the conversation|Message \{name\}/i);
    expect(ko["composer.roomEveryone"]).toContain("{name}");
    expect(ko["composer.roomLead"]).toContain("{name}");
  });

  it("does not append an English bot-maintained fragment", () => {
    expect(en["chat.savedJustNowBot"]).toContain("bot-maintained");
    expect(ko["chat.savedJustNowBot"]).not.toMatch(/bot-maintained/i);
    expect(ko["chat.savedJustNowBot"]).toContain("봇이 관리 중");
  });

  it("does not glue an ellipsis onto room.choose", () => {
    expect(en["room.chooseEllipsis"]).toBe("Choose…");
    expect(ko["room.chooseEllipsis"]).toBe("선택…");
    expect(ko["room.choose"]).not.toContain("…");
  });

  it("frames the group folder as a choice, not required homework", () => {
    expect(en["room.workingFolder"]).toBe("Shared folder (optional)");
    expect(ko["room.workingFolder"]).toBe("공유 폴더 (선택)");
    expect(en["room.workingFolderHelp"]).toMatch(/Choose a shared folder/i);
    expect(en["room.workingFolderHelp"]).toMatch(/each bot use its own/i);
    expect(en["room.workingFolderHelp"]).not.toMatch(/pin this channel/i);
    expect(ko["room.workingFolderHelp"]).toMatch(/공유 폴더/);
    expect(ko["room.workingFolderHelp"]).toMatch(/자신의 폴더/);
    expect(ko["room.workingFolderHelp"]).not.toMatch(/Where room members/i);
    expect(en["room.setupBody"]).toMatch(/who replies/i);
    expect(en["room.setupBody"]).toMatch(/shared folder/i);
    expect(en["room.setupBody"]).not.toMatch(/response style/i);
    expect(ko["room.setupBody"]).toMatch(/누가 답할지/);
    expect(ko["room.setupBody"]).toMatch(/공유 폴더/);
    expect(ko["room.setupBody"]).not.toMatch(/공유 작업 공간, 응답 방식/);
    expect(en["room.fixedFolder"]).not.toMatch(/task/i);
    expect(ko["room.fixedFolder"]).not.toMatch(/새 작업/);
    expect(en["room.chooseSharedFolder"]).toBe("Skip — each bot's own folder");
    expect(ko["room.chooseSharedFolder"]).toBe("건너뛰기 — 봇마다 자신의 폴더");
    expect(en["room.eachBotFolder"]).toBe("Each bot's own folder");
    expect(ko["room.eachBotFolder"]).toBe("봇마다 자신의 폴더");
    expect(en["chrome.resizeSidebar"]).toBe("Resize sidebar");
    expect(ko["chrome.resizeSidebar"]).toBe("사이드바 너비 조절");
    expect(en["chrome.sidebarWidthPixels"]).toBe("{width} pixels");
    expect(ko["chrome.sidebarWidthPixels"]).toBe("{width}픽셀");
    expect(translate("en", "chrome.sidebarWidthPixels", { width: 320 })).toBe("320 pixels");
    expect(translate("ko", "chrome.sidebarWidthPixels", { width: 320 })).toBe("320픽셀");
  });

  it("frames a bot project folder as a short private-workspace title", () => {
    expect(en["bot.workingFolder"]).toBe("Project Folder");
    expect(ko["bot.workingFolder"]).toBe("프로젝트 폴더");
    expect(Object.hasOwn(en, "bot.workingFolderHelp")).toBe(false);
    expect(Object.hasOwn(ko, "bot.workingFolderHelp")).toBe(false);
    expect(en["bot.workingFolderEmpty"]).toBe("Private bot workspace");
    expect(ko["bot.workingFolderEmpty"]).toBe("비공개 봇 작업 공간");
    expect(en["bot.rememberedFolderNextTask"]).toMatch(/next task/i);
    expect(en["bot.rememberedFolderNextTask"]).toMatch(/\{folder\}/);
    expect(en["bot.rememberedFolderNextTask"]).not.toMatch(/\{current\}/);
    expect(ko["bot.rememberedFolderNextTask"]).toMatch(/다음 작업/);
    expect(ko["bot.rememberedFolderNextTask"]).not.toMatch(/next task/i);
    expect(en["packaged.chooseFolder"]).toBe("Choose a folder");
    expect(ko["packaged.chooseFolder"]).toBe("폴더 선택");
  });

  it("wires Bot details folder copy through i18n instead of hardcoded English", () => {
    expect(settingsPanel).toContain('t("bot.workingFolder")');
    expect(settingsPanel).not.toContain('t("bot.workingFolderHelp")');
    expect(settingsPanel).toContain('t("bot.workingFolderEmpty")');
    expect(settingsPanel).toContain('type: "botPatched"');
    expect(settingsPanel).toContain('t("bot.rememberedFolderNextTask"');
    expect(settingsPanel).not.toMatch(/>Working folder</);
    expect(settingsPanel).not.toMatch(/Where this bot runs its shell and file tools/);
  });
});

describe("connected apps and bot details Korean coverage", () => {
  it("keeps the shared surface name and new phrases as complete EN+KO phrases", () => {
    expect(en["chrome.connectedApps"]).toBe("Connected apps");
    expect(ko["chrome.connectedApps"]).toBe("연결 앱");
    expect(en["connectedApps.view"]).toBe("Connected apps view");
    expect(ko["connectedApps.view"]).toBe("연결 앱 보기");
    expect(ko["connectedApps.view"]).not.toMatch(/Connected apps view/);
    expect(en["connectedApps.unavailable"]).toMatch(/aren't available right now/);
    expect(ko["connectedApps.unavailable"]).toMatch(/연결 앱을 쓸 수 없어요/);
    expect(ko["connectedApps.unavailable"]).not.toMatch(/aren't available right now/);
    expect("room.manageMembersTitle" in en).toBe(false);
    expect("room.manageMembersTitle" in ko).toBe(false);
    expect(en["room.details"]).toBe("Group details");
    expect(ko["room.details"]).toBe("그룹 세부 정보");
    expect(en["bot.details"]).toBe("Bot Details");
    expect(ko["bot.details"]).toBe("봇 세부 정보");
    for (const key of ["show.collapse", "bot.collapseDetails", "room.collapseDetails"]) {
      expect(key in en).toBe(false);
      expect(key in ko).toBe(false);
    }
    expect(en["bot.closeDetails"]).toBe("Close Bot Details");
    expect(ko["bot.closeDetails"]).toBe("봇 세부 정보 닫기");
  });

  it("wires those phrases instead of hardcoded English", () => {
    expect(pluginsPanel).toContain('t("chrome.connectedApps")');
    expect(pluginsPanel).toContain('t("connectedApps.view")');
    expect(pluginsPanel).toContain('t("connectedApps.unavailable")');
    expect(pluginsPanel).not.toMatch(/>Connected apps</);
    expect(pluginsPanel).not.toMatch(/aria-label="Connected apps view"/);
    expect(pluginsPanel).not.toMatch(/temporarily unavailable\. You can retry/);
    expect(roomDetails).toContain('t("room.details")');
    expect(roomDetails).not.toMatch(/>Room details</);
    expect(settingsPanel).not.toContain('t("chrome.connectedApps")');
    expect(settingsPanel).not.toContain("connectedAppsEnabled");
    expect(settingsPanel).toContain('t("bot.details")');
    expect(settingsPanel).toContain('t("bot.closeDetails")');
    expect(settingsPanel).not.toMatch(/>Bot details</);
    expect(settingsPanel).not.toMatch(/Collapse bot details/);
    expect(settingsPanel).not.toMatch(/Close bot details/);
  });
});

describe("Friends Alarm naming and one Stop", () => {
  it("says alarm in every sentence, never routine", () => {
    expect(Object.values(en).filter((text) => /routine/i.test(text))).toEqual([]);
    expect(Object.values(ko).filter((text) => text.includes("루틴"))).toEqual([]);
    expect(en["chat.routineRunThread"]).toBe("You're viewing a run of {name}.");
    expect(ko["chat.routineRunThread"]).toBe("{name} 알람 실행을 보고 있습니다.");
    expect(en["chat.backToChat"]).toBe("Back to chat");
    expect(ko["chat.backToChat"]).toBe("대화로 돌아가기");
    expect(en["task.running"]).toBe("Running");
    expect(ko["task.running"]).toBe("실행 중");
    expect(Object.hasOwn(catalogs.en, "keep this name")).toBe(false);
  });

  it("keeps a single Stop in the composer", () => {
    expect(composer).toContain('t("composer.stop")');
    expect(chatView).not.toContain('t("composer.stop")');
  });

  it("omits the routine banner for work in another thread", () => {
    for (const key of ["chat.routineQueuedElsewhere", "chat.routineRunningElsewhere", "chat.routineWaitingElsewhere", "chat.openRoutineThread"]) {
      expect(Object.hasOwn(en, key)).toBe(false);
      expect(Object.hasOwn(ko, key)).toBe(false);
      expect(chatView).not.toContain(key);
    }
  });
});

describe("remaining P1 surfaces", () => {
  it("keeps Stop, update banner, and sidebar menu copy as complete EN+KO phrases", () => {
    expect(en["composer.stop"]).toBe("Stop");
    expect(ko["composer.stop"]).toBe("중지");
    expect(en["update.available"]).toContain("{version}");
    expect(ko["update.available"]).toContain("{version}");
    expect(ko["update.available"]).not.toMatch(/is available/i);
    expect(en["update.later"]).toBe("Later");
    expect(ko["update.later"]).toBe("나중에");
    expect(en["chrome.newChannel"]).toBe("New group");
    expect(ko["chrome.newChannel"]).toBe("새 그룹");
    expect(ko["chrome.newChannel"]).not.toMatch(/New Channel/i);
    expect(ko["chrome.createBotFirst"]).not.toMatch(/Create a bot first/i);
  });

  it("wires those phrases into UpdateBanner, the Stop chip, and the sidebar", () => {
    expect(updateBanner).toContain('t("update.available"');
    expect(updateBanner).toContain('t("update.downloadingGeneric")');
    expect(updateBanner).toContain('t("update.ready"');
    expect(updateBanner).toContain('t("update.checkFailed")');
    expect(updateBanner).toContain('t("update.newerReady")');
    expect(updateBanner).toContain('t("update.restartToFinish")');
    expect(updateBanner).toContain('t("update.willReopen")');
    expect(updateBanner).toContain('t("update.genericError")');
    expect(updateBanner).toContain('t("update.nonePublished")');
    expect(updateBanner).toContain('t("update.unreachable")');
    expect(updateBanner).toContain('t("update.dismiss")');
    expect(updateBanner).toContain('t("update.later")');
    expect(updateBanner).toContain('t("update.download")');
    expect(updateBanner).not.toMatch(/>Later</);
    expect(composer).toContain('t("composer.stop")');
    expect(chatView).not.toContain('t("composer.stop")');
    expect(chatView).not.toMatch(/type: "interrupt"/);
    expect(sidebar).toContain('t("chrome.newChannel")');
    expect(sidebar).toContain("GroupWizard");
    expect(sidebar).not.toContain("NewRoomPanel");
    expect(sidebar).toContain('t("chrome.resizeSidebar")');
    expect(sidebar).toContain('t("chrome.sidebarWidthPixels", { width: sidebarDisplayWidth })');
    expect(sidebar).not.toMatch(/aria-label=\{density === "icons" \? "Team map"/);
  });
});

describe("sidebar create group and bot/room chrome", () => {
  it("keeps Make a copy, Delete, and Move to context as complete EN+KO phrases", () => {
    expect(en["chrome.duplicate"]).toBe("Make a copy");
    expect(ko["chrome.duplicate"]).toBe("사본 만들기");
    expect(ko["chrome.duplicate"]).not.toMatch(/Duplicate/i);
    expect(en["chrome.delete"]).toBe("Delete");
    expect(ko["chrome.delete"]).toBe("삭제");
    expect(en["chrome.cannotContactTeammates"]).toBe("This AI can't message teammates yet");
    expect(ko["chrome.cannotContactTeammates"]).toBe("이 AI는 아직 팀원에게 연락할 수 없어요");
    expect(ko["chrome.cannotContactTeammates"]).not.toMatch(/can't message/i);
    expect(en["chrome.moveToContext"]).toBe("Move to section");
    expect(ko["chrome.moveToContext"]).toBe("분류로 이동");
    expect(ko["chrome.moveToContext"]).not.toMatch(/Move to context/i);
    expect(en["chrome.deleteChannel"]).toBe("Delete group");
    expect(ko["chrome.deleteChannel"]).toBe("그룹 삭제");
    expect(ko["chrome.deleteChannel"]).not.toMatch(/Delete Channel/i);
  });

  it("wires those phrases into Sidebar instead of hardcoded English", () => {
    expect(sidebar).not.toContain("NewRoomPanel");
    expect(groupWizard).toContain('t("groupWizard.create")');
    expect(groupWizard).toContain('t("groupWizard.addBot")');
    expect(groupWizard).toContain('t("groupWizard.addAnother")');
    expect(groupWizard).toContain('t("groupWizard.connectAi")');
    expect(groupWizard).not.toMatch(/>Create group ·/);
    expect(groupWizard).not.toMatch(/>Add bot</);
    expect(sidebar).toContain('t("chrome.duplicate")');
    expect(sidebar).toContain('t("chrome.archive")');
    expect(sidebar).toContain('t("chrome.delete")');
    expect(sidebar).toContain('t("chrome.cannotContactTeammates")');
    expect(sidebar).toContain('t("chrome.moveToContext")');
    expect(sidebar).toContain('t("chrome.deleteChannel")');
    expect(sidebar).not.toMatch(/Create Channel\{picked\.size/);
    expect(sidebar).not.toMatch(/picked\.size === 1 \? "bot" : "bots"/);
    expect(sidebar).not.toMatch(/,\s*"Duplicate",/);
    expect(sidebar).not.toMatch(/,\s*"Archive",/);
    expect(sidebar).not.toMatch(/,\s*"Delete",/);
    expect(sidebar).not.toMatch(/This engine cannot contact teammates yet/);
    expect(sidebar).not.toMatch(/Move to context/);
    expect(sidebar).not.toMatch(/Delete Channel/);
    expect(sidebar).toContain('t("chrome.you")');
    expect(sidebar).not.toMatch(/\|\| "You"}/);
  });

});

describe("export feedback", () => {
  it("keeps the export toast as complete EN+KO phrases", () => {
    expect(en["chrome.botsExported"]).toBe("{count} bots exported");
    expect(ko["chrome.botsExported"]).toBe("봇 {count}개 내보냄");
  });

  it("wires those phrases instead of hardcoded English", () => {
    expect(sidebar).toContain('t(exported.members === 1 ? "chrome.botsExportedOne" : "chrome.botsExported", {');
    expect(sidebar).not.toMatch(/bots exported`/);
  });

  it("says 1 bot exported, not 1 bots exported", () => {
    expect(translate("en", "chrome.botsExportedOne", { count: 1 })).toBe("1 bot exported");
    expect(translate("ko", "chrome.botsExportedOne", { count: 1 })).toBe("봇 1개 내보냄");
    expect(translate("en", "chrome.botsExported", { count: 3 })).toBe("3 bots exported");
  });
});

describe("team library and team toasts", () => {
  const teamLibrary = readFileSync(join(here, "../components/TeamLibraryPanel.tsx"), "utf8");
  const teamImport = readFileSync(join(here, "team-import.ts"), "utf8");
  // JSX text, prose attributes, and prose string branches that bypass t().
  const hardcoded = (source: string) => [
    ...source.matchAll(/(?<!=)>\s*[^<>{}();=]*[A-Za-z]{2,}[^<>{}();=]*[<{]/g),
    ...source.matchAll(/\}(?!\s*(?:else|finally|catch)\b)[^<>{}();=]*[A-Za-z]{2,}[^<>{}();=]*</g),
    ...source.matchAll(/\b(?:aria-label|title|placeholder)=(?:"[^"]*[A-Za-z]|\{["`][^"`]*[A-Za-z])/g),
    ...source.matchAll(/(?:[?:(,[]|\|\||&&|return)\s*["`][A-Z][a-z][^"`]*["`]/g),
  ].map((match) => match[0].trim());

  it("translates the team and bot toasts in Sidebar", () => {
    expect(sidebar).toContain('t("chrome.teamRestored")');
    expect(sidebar).not.toContain('t("chrome.botArchived"');
    expect(sidebar).toContain('t("chrome.botRestored", { name: bot.name })');
    expect(sidebar).toContain('result.members === 1 ? "chrome.teamLoadedOne" : "chrome.teamLoadedMany"');
    expect(sidebar).toContain('t("chrome.undo")');
    expect(sidebar).toContain('bots.length === 1 ? "chrome.botsRestoredOne" : "chrome.botsRestoredMany"');
    expect(sidebar).not.toMatch(/"Previous team restored"|\} archived`|\} restored`|\} loaded ·|>\s*Undo\s*</);
    expect(ko["chrome.teamRestored"]).toBe("이전 팀 복원됨");
    expect(translate("en", "chrome.teamLoadedOne", { name: "Studio", count: 1 })).toBe("Studio loaded · 1 bot");
    expect(translate("ko", "chrome.teamLoadedMany", { name: "Studio", count: 3 })).toBe("Studio 불러옴 · 봇 3개");
    expect(ko["chrome.undo"]).toBe("실행 취소");
  });

  it("keeps every team library string in the catalog", () => {
    expect(hardcoded(teamLibrary).filter((hit) => !/github\.com\/owner\/repo|"Community bot"/.test(hit))).toEqual([]);
    expect(teamLibrary).not.toMatch(/"room" : "rooms"|"bot" : "bots"| min`|bots · |ready-to-load|That team file is too large/);
    expect(translate("en", "teamLibrary.replacesOne", { count: 1 })).toBe(
      "Replace team moves your 1 current bot to Archived bots. Its chat is kept.",
    );
    expect(ko["teamLibrary.loadTeam"]).toBe("팀 불러오기");
    expect(ko["teamLibrary.searchTeams"]).toBe("팀 검색");
    expect(translate("en", "teamLibrary.readyBotsOne", { count: 1 })).toBe("1 ready-to-load bot");
    expect(translate("en", "teamLibrary.readyBots", { count: 2 })).toBe("2 ready-to-load bots");
    expect(ko["teamLibrary.readyBotsOne"]).toBe("바로 불러올 수 있는 봇 {count}개");
    expect(teamLibrary).toContain('pending.members.length === 1 ? "teamLibrary.readyBotsOne" : "teamLibrary.readyBots"');
  });

  it("translates team import errors at throw time", () => {
    expect(teamImport).not.toMatch(/new Error\(["`]/);
    applyLocale("ko");
    expect(() => teamImportPreview({ format: "nope" })).toThrow(ko["teamImport.notTeamFile"]);
    expect(() => teamImportPreview({ format: "openmaus.team", version: 1, team: { name: "x", members: [null] } })).toThrow(
      "이 파일의 1번째 팀원 정보를 읽을 수 없어요.",
    );
    applyLocale("en");
    expect(() => teamImportPreview({ format: "nope" })).toThrow("This is not a Wink playbook or a team file.");
  });
});

describe("empty-engine first launch copy", () => {
  it("keeps the engine connect path as complete EN+KO phrases", () => {
    expect(en["noEngines.title"]).toBe("Connect an AI");
    expect(ko["noEngines.title"]).toBe("AI를 연결하세요");
    expect(ko["noEngines.title"]).not.toMatch(/Connect an AI/i);
    expect(en["noEngines.body"]).toBe("Your bots need an AI account. Most people start with Claude.");
    expect(ko["noEngines.body"]).toBe("봇에는 AI 계정이 필요해요. 대부분 Claude로 시작해요.");
    expect(ko["noEngines.body"]).not.toMatch(/Your bots need one of these/i);
  });

  it("wires that path into NoEngines and first-run onboarding", () => {
    expect(noEngines).toContain('t("noEngines.title")');
    expect(noEngines).toContain('t("noEngines.body")');
    expect(noEngines).toContain("<EngineConnect");
    expect(noEngines).not.toMatch(/Install an AI engine to get started/);
    expect(onboarding).toContain('t("noEngines.title")');
    expect(onboarding).toContain('t("noEngines.body")');
    expect(onboarding).toContain("<EngineConnect");
  });
});

describe("create-bot sheet", () => {
  it("keeps the name-first sheet as complete EN+KO phrases", () => {
    expect(en["createBot.title"]).toBe("Name your bot");
    expect(ko["createBot.title"]).toBe("봇 이름 짓기");
    expect(en["createBot.nameLabel"]).toBe("Name");
    expect(ko["createBot.nameLabel"]).toBe("이름");
    expect(en["createBot.namePlaceholder"]).toBe("Mira");
    expect(ko["createBot.namePlaceholder"]).toBe("미라");
    expect(en["createBot.cancel"]).toBe("Cancel");
    expect(ko["createBot.cancel"]).toBe("취소");
    expect(en["createBot.start"]).toBe("Start chatting");
    expect(ko["createBot.start"]).toBe("대화 시작");
    expect(ko["createBot.start"]).not.toMatch(/Start chatting/i);
    expect(en["createBot.adding"]).toBe("Adding bot…");
    expect(ko["createBot.adding"]).toBe("봇 추가 중…");
    expect(ko["createBot.adding"]).not.toMatch(/Adding bot/i);
    expect(en["chrome.you"]).toBe("You");
    expect(ko["chrome.you"]).toBe("나");
  });

  it("wires those phrases and never sends the user's name through t()", () => {
    expect(createBotSheet).toContain('t("createBot.title")');
    expect(createBotSheet).toContain('t("createBot.nameLabel")');
    expect(createBotSheet).toContain('t("createBot.namePlaceholder")');
    expect(createBotSheet).toContain('t("createBot.cancel")');
    expect(createBotSheet).toContain('t("createBot.start")');
    expect(createBotSheet).toContain('t("createBot.adding")');
    expect(createBotSheet).not.toMatch(/What should your bot do/);
    expect(createBotSheet).not.toMatch(/Add a job description/);
    expect(createBotSheet).not.toMatch(/createBot\.(jobLabel|placeholder|addFolder)/);
    expect(createBotSheet).not.toMatch(/You are my chief of staff for development/);
    expect(createBotSheet).not.toMatch(/Start chatting/);
    expect(createBotSheet).not.toMatch(/>Bot job</);
    expect(createBotSheet).not.toMatch(/t\(name/);
    expect(createBotSheet).not.toMatch(/t\(normalized/);
  });
});

describe("first-run core path leftovers", () => {
  it("keeps engine setup, approvals, pickers, and rename chrome as complete EN+KO phrases", () => {
    expect(en["engine.signInTo"]).toContain("{name}");
    expect(ko["engine.signInTo"]).toContain("{name}");
    expect(ko["engine.signInTo"]).not.toMatch(/Sign in to/i);
    expect(en["engine.copyCommand"]).toBe("Copy Command");
    expect(ko["engine.copyCommand"]).toBe("명령 복사");
    expect(en["approval.wantsNamed"]).toContain("{action}");
    expect(ko["approval.wantsNamed"]).toContain("{action}");
    expect(ko["approval.action.runCommand"]).not.toMatch(/run a command/i);
    expect(en["approval.alwaysAllow"]).toBe("Always allow");
    expect(ko["approval.alwaysAllow"]).toBe("항상 허용");
    expect(en["secret.saveSecurely"]).toBe("Save securely");
    expect(ko["secret.saveSecurely"]).not.toMatch(/Save securely/i);
    expect(en["chrome.add"]).toBe("Add");
    expect(ko["chrome.add"]).toBe("추가");
    expect(en["chrome.removeFromContext"]).toBe("Remove from section");
    expect(ko["chrome.removeFromContext"]).not.toMatch(/Remove from context/i);
    expect(en["chrome.newContextName"]).toBe("Section name");
    expect(en["chat.startConversation"]).toContain("Send a message");
    expect(ko["chat.startConversation"]).not.toMatch(/Send a message/i);
    expect(en["model.automatic"]).toBe("Current model");
    expect(ko["model.automatic"]).toBe("현재 모델");
    expect(en["model.effortMinimal"]).toBe("minimal");
    expect(ko["model.effortMinimal"]).toBe("최소");
    expect(ko["model.effortMinimal"]).not.toMatch(/minimal/i);
    expect(en["model.effortUltra"]).toBe("ultra");
    expect(ko["model.effortUltra"]).toBe("울트라");
    expect(en["model.switchEngine"]).toBe("Switch engine");
    expect(ko["model.switchEngine"]).toBe("엔진 바꾸기");
    expect(ko["model.switchEngine"]).not.toMatch(/Switch engine/i);
    expect(en["model.pinnedTitle"]).toBe("{engine} · {model}");
    expect(ko["model.pinnedTitle"]).toBe("{engine} · {model}");
    expect(en["model.automaticTitle"]).toBe("Stay on this engine while it works. Currently {name}.");
    expect(ko["model.automaticTitle"]).toBe("작업하는 동안 이 엔진을 계속 써요. 현재 {name}.");
    expect(en["model.automaticTitle"]).not.toMatch(/choosing|Automatic/i);
    expect(ko["model.automaticTitle"]).not.toMatch(/고르고|Automatic/i);
    expect(en["model.automaticHelp"]).toBe("{name}");
    expect(en["model.automaticHelp"]).toContain("{name}");
    expect(ko["model.automaticHelp"]).toBe("{name}");
    expect(ko["model.automaticHelp"]).toContain("{name}");
    expect(ko["model.automaticHelp"]).not.toMatch(/stay on this|when it works/i);
    expect(translate("en", "model.automaticHelp", { name: "Grok 4.6" })).toBe("Grok 4.6");
    expect(translate("ko", "model.automaticHelp", { name: "Grok 4.6" })).toBe("Grok 4.6");
    expect(en["engines.models"]).toBe("Models");
    expect(ko["engines.models"]).toBe("모델");
    expect(en["usage.limits.notReported"]).toBe("{name} does not report a usage limit.");
    expect(Object.hasOwn(en, "usage.limits.unavailable")).toBe(false);
    expect(en["connections.connected"]).toBe("Connected");
    expect(ko["connections.connected"]).toBe("연결됨");
    expect(en["engines.unavailable"]).toBe("Unavailable");
    expect(ko["engines.unavailable"]).toBe("사용 불가");
  });

  it("wires those phrases instead of hardcoded English", () => {
    expect(engineSetup).toContain('t("engine.signInTo"');
    expect(engineSetup).toContain('t("engine.installName"');
    expect(engineSetup).toContain('t("engine.copyCommand")');
    expect(engineSetup).not.toMatch(/Open install in Terminal/);
    expect(approvalCard).toContain('t("approval.wantsNamed"');
    expect(approvalCard).toContain("t(outcome.said)");
    expect(pendingApproval).toContain('t("approval.alwaysAllow")');
    expect(pendingApproval).toContain('t("approval.cancelTurn")');
    expect(pendingApproval).not.toMatch(/>Always allow</);
    expect(secretRequestCard).toContain('t("secret.saveSecurely")');
    expect(secretRequestCard).not.toMatch(/Where to get this key/);
    expect(sidebar).toContain('t("chrome.add")');
    expect(sidebar).toContain('t("chrome.removeFromContext")');
    expect(sidebar).toContain('t("palette.noMatch"');
    expect(sidebar).not.toMatch(/Remove from context/);
    expect(renameTitle).toContain('t("rename.named"');
    expect(renameTitle).toContain('t("chat.openProfile"');
    expect(chatView).toContain('t("createBot.cancel")');
    expect(chatView).toContain('t("composer.send")');
    expect(chatView).toContain('t("chat.startConversation")');
    expect(chatView).toContain('t("chrome.chiefOfStaff")');
    expect(chatView).not.toMatch(/Send a message to start the conversation/);
    expect(modelPicker).toContain('t("palette.noMatch"');
    expect(modelPicker).toContain('t("model.automatic")');
    expect(modelPicker).toContain('t("model.engineAxis")');
    expect(modelPicker).toContain('t("model.modelAxis")');
    expect(modelPicker).toContain('t("model.automaticHelp"');
    expect(modelPicker).toContain('t("engines.models")');
    expect(modelPicker).not.toMatch(/Nothing matches/);
    expect(modelPicker).not.toMatch(/>Switch engine</);
    expect(modelPicker).not.toMatch(/>Cloud</);
    expect(enginesSettings).toContain('t(showAll ? "engines.fewerEngines" : "engines.moreEngines")');
    expect(enginesSettings).toContain('t("engines.notInstalled")');
    expect(enginesSettings).toContain('t("engines.install")');
    expect(enginesSettings).not.toMatch(/>Set engine path…</);
    expect(enginesSettings).not.toMatch(/· in use/);
    expect(enginesSettings).not.toMatch(/>Cloud</);
  });
});

describe("sidebar empty message search", () => {
  it("keeps sidebar message-search empty copy as complete EN+KO phrases", () => {
    expect(en["palette.messages"]).toBe("Messages");
    expect(ko["palette.messages"]).toBe("메시지");
    expect(en["search.messagesCount"]).toBe("Messages · {count}");
    expect(ko["search.messagesCount"]).toBe("메시지 · {count}");
    expect(en["search.noMatch"]).toBe("No messages match “{query}”");
    expect(ko["search.noMatch"]).toBe("“{query}” 검색 결과에 메시지가 없습니다");
    expect(ko["search.noMatch"]).not.toMatch(/No messages match/i);
    expect(ko["search.messagesCount"]).not.toMatch(/Messages/i);
    expect(translate("en", "search.noMatch", { query: "keep this query" })).toBe("No messages match “keep this query”");
    expect(translate("ko", "search.noMatch", { query: "keep this query" })).toContain("keep this query");
    expect(Object.hasOwn(catalogs.en, "keep this query")).toBe(false);
  });

  it("wires those phrases into SearchResults without t(query)", () => {
    expect(searchResults).toContain('t("palette.messages")');
    expect(searchResults).toContain('t("search.messagesCount"');
    expect(searchResults).toContain('t("search.noMatch"');
    expect(searchResults).toContain("{ query: q }");
    expect(searchResults).not.toMatch(/No messages match/);
    expect(searchResults).not.toMatch(/Messages\{hits/);
    expect(searchResults).toContain('t("search.noMatch", { query: q })');
    expect(searchResults).not.toMatch(/\bt\(\s*(q|query)\s*\)/);
  });
});

describe("plan usage", () => {
  it("renders Korean compact reset durations with Korean units", () => {
    expect(translate("ko", "usage.limits.compactDh", { days: 5, hours: 14 })).toBe("5일 14시간");
    expect(translate("ko", "usage.limits.compactD", { days: 5 })).toBe("5일");
    expect(translate("ko", "usage.limits.compactHm", { hours: 4, minutes: 46 })).toBe("4시간 46분");
    expect(translate("ko", "usage.limits.compactH", { hours: 4 })).toBe("4시간");
    expect(translate("ko", "usage.limits.compactM", { minutes: 46 })).toBe("46분");
  });

  it("keeps the usage window phrases complete in English and Korean", () => {
    expect(en["usage.limits.title"]).toBe("Plan Usage");
    expect(ko["usage.limits.title"]).toBe("요금제 사용량");
    // Same glyphs on purpose: the Grok row is a bare figure. Korean “used”
    // stays on the window labels below, not as a suffix on the percent.
    expect(en["usage.limits.percentUsed"]).toBe("{percent}%");
    expect(ko["usage.limits.percentUsed"]).toBe("{percent}%");
    expect(ko["usage.limits.weekly"]).toBe("주간 한도");
    expect(en["usage.limits.sessionShort"]).toBe("5h");
    expect(ko["usage.limits.sessionShort"]).toBe("5시간");
    expect(en["usage.limits.weeklyShort"]).toBe("7d");
    expect(ko["usage.limits.weeklyShort"]).toBe("7일");
    expect(en["usage.limits.compactHm"]).toBe("{hours}h{minutes}m");
    expect(ko["usage.limits.compactHm"]).toBe("{hours}시간 {minutes}분");
    expect(en["usage.limits.compactDh"]).toBe("{days}d{hours}h");
    expect(ko["usage.limits.compactDh"]).toBe("{days}일 {hours}시간");
    expect(en["usage.limits.resetsInDays"]).toBe("Resets in {days} days");
    expect(ko["usage.limits.resetsInDays"]).toBe("{days}일 후 초기화");
    expect(en["usage.limits.resetsInOneDay"]).toBe("Resets in 1 day");
    expect(ko["usage.limits.resetsInOneDay"]).toBe("1일 후 초기화");
    expect(en["usage.limits.resetsInHours"]).toBe("Resets in {hours} hours");
    expect(ko["usage.limits.resetsInHours"]).toBe("{hours}시간 후 초기화");
    expect(en["usage.limits.resetsInMinutes"]).toBe("Resets in {minutes} minutes");
    expect(ko["usage.limits.resetsInMinutes"]).toBe("{minutes}분 후 초기화");
    for (const key of [
      "usage.limits.session",
      "usage.limits.weekly",
      "usage.limits.sessionShort",
      "usage.limits.weeklyShort",
      "usage.limits.resetsInHours",
      "usage.limits.resetsInOneHour",
      "usage.limits.resetsInMinutes",
      "usage.limits.resetsInOneMinute",
      "usage.limits.resetUnknown",
      "usage.limits.resetPassed",
      "usage.limits.notReported",
    ] as const) {
      expect(ko[key]).not.toMatch(/Resets|window|report|used|Weekly/i);
    }
    expect(ko["usage.limits.notReported"]).toContain("{name}");
    expect(ko["usage.limits.notReported"]).not.toMatch(/not available|at the moment/i);
    expect(translate("en", "usage.limits.notReported", { name: "Grok" })).toBe(
      "Grok does not report a usage limit.",
    );
    expect(translate("ko", "usage.limits.resetsInDays", { days: 2 })).toBe("2일 후 초기화");
    expect(translate("en", "usage.limits.resetsInDays", { days: 2 })).toBe("Resets in 2 days");
    expect(translate("en", "usage.limits.percentUsed", { percent: 76 })).toBe("76%");
    expect(translate("ko", "usage.limits.percentUsed", { percent: 76 })).toBe("76%");
    expect(translate("en", "usage.limits.compactHm", { hours: 1, minutes: 55 })).toBe("1h55m");
    expect(translate("ko", "usage.limits.compactHm", { hours: 1, minutes: 55 })).toBe("1시간 55분");
    expect(translate("en", "usage.limits.compactDh", { days: 2, hours: 5 })).toBe("2d5h");
    expect(translate("en", "usage.limits.compactD", { days: 2 })).toBe("2d");
    expect(translate("en", "usage.limits.compactH", { hours: 3 })).toBe("3h");
    expect(translate("en", "usage.limits.compactM", { minutes: 20 })).toBe("20m");
    expect(translate("ko", "usage.limits.notReported", { name: "Grok" })).toBe("Grok에서는 사용 한도를 알려 주지 않아요.");
    expect(translate("en", "usage.limits.refreshAgeMinutes", { minutes: 5 })).toBe("5m");
    expect(translate("ko", "usage.limits.refreshAgeMinutes", { minutes: 5 })).toBe("5분");
    expect(translate("en", "usage.limits.refreshAgeHours", { hours: 2 })).toBe("2h");
    expect(translate("ko", "usage.limits.refreshAgeHours", { hours: 2 })).toBe("2시간");
    expect(translate("en", "usage.limits.refreshAgeDays", { days: 2 })).toBe("2d");
    expect(translate("ko", "usage.limits.refreshAgeDays", { days: 2 })).toBe("2일");
  });

  it("wires those phrases into the Usage settings surface instead of hardcoded English", () => {
    expect(usageSection).not.toContain('t("usage.limits.title")');
    expect(usageDesk).toContain('t("usage.desk.noReport")');
    expect(usageDesk).toContain('t("usage.desk.left")');
    expect(usageDesk).toContain('"usage.desk.resetsIn"');
    expect(usageLib).toContain('"usage.limits.refreshAgeMinutes"');
    expect(usageLib).toContain('"usage.limits.refreshAgeHours"');
    expect(usageDesk).not.toContain('"usage.limits.unavailable"');
    for (const source of [usageSection, usageDesk, chatPlanMeters]) {
      expect(source).not.toMatch(/Resets in/);
      expect(source).not.toMatch(/% used/);
      expect(source).not.toMatch(/does not report/);
      expect(source).not.toMatch(/not available at the moment/);
    }
    expect(chatPlanMeters).toContain('t("usage.limits.openAria")');
    expect(chatPlanMeters).toContain('t("usage.chat.openAria", { name: engineName(target.engine.engine) })');
    expect(usageDesk).toContain('t("usage.limits.sessionShort")');
    expect(chatPlanMeters).not.toMatch(/Resets in/);
    expect(chatView).toContain("<ChatPlanMeters");
    expect(chatView).toContain("shownEngine?.rateLimits?.windows");
  });
});

describe("chat reactions", () => {
  const reactions = readFileSync(join(here, "../components/Reactions.tsx"), "utf8");

  it("keeps reaction chrome as complete EN+KO phrases", () => {
    expect(en["chat.reactEmoji"]).toBe("React {emoji}");
    expect(ko["chat.reactEmoji"]).toBe("{emoji} 반응 달기");
    expect(en["chat.removeReaction"]).toBe("Remove {emoji} reaction");
    expect(ko["chat.removeReaction"]).toBe("{emoji} 반응 취소");
    expect(en["chat.moreReactions"]).toBe("More reactions");
    expect(ko["chat.moreReactions"]).toBe("다른 반응");
    expect(en["chat.closeReactions"]).toBe("Close reactions");
    expect(ko["chat.closeReactions"]).toBe("반응 닫기");
    expect(ko["chat.moreReactions"]).not.toMatch(/More reactions/i);
  });

  it("wires those phrases into the reaction rail instead of hardcoded English", () => {
    expect(reactions).toContain('t("chat.reactEmoji"');
    expect(reactions).toContain('t("chat.removeReaction"');
    expect(reactions).toContain('t("chat.moreReactions")');
    expect(reactions).toContain('t("chat.closeReactions")');
    expect(reactions).not.toMatch(/aria-label="More reactions"/);
    expect(reactions).not.toMatch(/title="More reactions"/);
  });
});

describe("Continuity recovery and compaction chrome", () => {
  const recovery = readFileSync(join(here, "../components/TaskRecoveryCard.tsx"), "utf8");

  it("keeps Resume and compaction disclosure as complete EN+KO phrases", () => {
    expect(en["chat.conversationSaved"]).toBe("Conversation saved");
    expect(ko["chat.conversationSaved"]).toBe("대화가 저장됨");
    expect(ko["chat.conversationSaved"]).not.toMatch(/Conversation saved/i);
    expect(en["chat.resume"]).toBe("Resume");
    expect(ko["chat.resume"]).toBe("재개");
    expect(en["chat.resuming"]).toBe("Resuming…");
    expect(ko["chat.resuming"]).toBe("재개 중…");
    expect(en["chat.compactionUnsupported"]).toMatch(/newer Wink/);
    expect(ko["chat.compactionUnsupported"]).not.toMatch(/Context summary|Wink version/i);
    expect(ko["chat.resuming"]).not.toMatch(/Resuming/i);
    expect(Object.hasOwn(en, "chat.continue")).toBe(false);
    expect(Object.hasOwn(ko, "chat.continue")).toBe(false);
  });

  it("wires those phrases instead of hardcoded English", () => {
    expect(recovery).toContain('t("chat.conversationSaved")');
    expect(recovery).toContain('t("chat.resume")');
    expect(recovery).toContain('t("chat.resuming")');
    expect(recovery).toContain('t("chat.compactionUnsupported")');
    expect(recovery).not.toMatch(/Older context was summarized/);
    expect(recovery).not.toMatch(/Context summary requires a newer Wink version/);
  });
});

describe("archived bots panel chrome", () => {
  it("keeps Restore all, Restore, and the archived count as complete EN+KO phrases", () => {
    expect(en["chrome.restoreAll"]).toBe("Restore all");
    expect(ko["chrome.restoreAll"]).toBe("모두 복원");
    expect(ko["chrome.restoreAll"]).not.toMatch(/Restore/i);
    expect(en["chrome.restore"]).toBe("Restore");
    expect(ko["chrome.restore"]).toBe("복원");
    expect(en["chrome.archivedCount"]).toBe("{count} archived");
    expect(ko["chrome.archivedCount"]).toBe("보관한 봇 {count}개");
    expect(translate("en", "chrome.archivedCount", { count: 1 })).toBe("1 archived");
    expect(translate("en", "chrome.archivedCount", { count: 5 })).toBe("5 archived");
  });

  it("wires those phrases into the archived bots panel instead of hardcoded English", () => {
    expect(sidebar).toContain('t("chrome.restoreAll")');
    expect(sidebar).toContain('t("chrome.restore")');
    expect(sidebar).toContain('t("chrome.archivedCount", { count: bots.length })');
    expect(sidebar).not.toMatch(/>\s*Restore all\s*</);
    expect(sidebar).not.toMatch(/>\s*Restore\s*</);
    expect(sidebar).not.toMatch(/\{bots\.length\}\s*archived/);
  });

  it("localizes an empty archived title instead of the English fallback", () => {
    expect(en["chrome.botFallback"]).toBe("Bot");
    expect(ko["chrome.botFallback"]).toBe("봇");
    expect(sidebar).toContain('bot.title || t("chrome.botFallback")');
    expect(sidebar).not.toContain('bot.title || "Bot"');
  });
});

describe("composer attachment chips", () => {
  const attachments = readFileSync(join(here, "../components/ComposerAttachments.tsx"), "utf8");

  it("shows a localized chip label and keeps the kind values", () => {
    expect(en["composer.chipFile"]).toBe("FILE");
    expect(ko["composer.chipFile"]).toBe("파일");
    expect(en["composer.chipPasted"]).toBe("PASTED");
    expect(ko["composer.chipPasted"]).toBe("붙여넣음");
    expect(en["composer.chipImage"]).toBe("IMAGE");
    expect(ko["composer.chipImage"]).toBe("이미지");
    expect(ko["composer.removeImage"]).toBe("이미지 제거");
    expect(attachments).toContain('"composer.removeImage"');
    expect(attachments).toContain('kind="FILE"');
    expect(attachments).toContain('"composer.chipFile"');
    expect(attachments).not.toContain('label="FILE"');
  });
});

describe("execution timeline chrome", () => {
  it("keeps the timeline label and running suffix as complete EN+KO phrases", () => {
    expect(en["chat.executionTimeline"]).toBe("Execution timeline");
    expect(en["chat.executionTimelineRunning"]).toBe("Execution timeline · running");
    expect(ko["chat.executionTimeline"]).toBe("실행 타임라인");
    expect(ko["chat.executionTimelineRunning"]).toBe("실행 타임라인 · 실행 중");
    expect(ko["chat.executionTimeline"]).not.toMatch(/Execution timeline/i);
  });

  it("wires those phrases into ChatView instead of hardcoded English", () => {
    expect(chatView).toContain('t(busy ? "chat.executionTimelineRunning" : "chat.executionTimeline")');
    expect(chatView).not.toMatch(/Execution timeline\{busy/);
  });
});

describe("routine alarm copy", () => {
  it("words the routine card, ringing row and Open in chat in English and Korean", () => {
    const phrases = [
      ["routine.card.queued", "Starts when the current reply ends", "지금 답변이 끝나면 시작해요"],
      ["routine.card.rang", "Rang at 08:00", "08:00에 울렸어요"],
      ["routine.card.waiting", "Needs a reply below", "아래에서 답이 필요해요"],
      ["routine.card.failed", "This run didn't finish. No engine", "이번 실행은 끝나지 않았어요. No engine"],
      ["routine.card.missed", "Missed 08:00, this PC was off", "08:00 알람을 놓쳤어요. PC가 꺼져 있었어요"],
      ["routine.card.cloud", "Ran on Cloud VM", "클라우드 VM에서 실행했어요"],
      ["routine.card.cloudRunning", "Running on Cloud VM", "클라우드 VM에서 실행 중이에요"],
      ["routine.rowRang", "Career: alarm rang", "Career: 알람이 울렸어요"],
      ["routine.openBotList", "Open bot list, an alarm rang", "봇 목록 열기, 알람이 울렸어요"],
      ["routine.expandSidebar", "Expand sidebar, an alarm rang", "사이드바 펼치기, 알람이 울렸어요"],
    ] as const;
    const vars = { time: "08:00", error: "No engine", reason: "No engine", name: "Career" };
    const korean = resolveLocale("system", "ko-KR");
    expect(korean).toBe("ko");
    for (const [key, english, koreanText] of phrases) {
      expect(translate("en", key, vars), key).toBe(english);
      expect(translate(korean, key, vars), key).toBe(koreanText);
    }
  });
});
