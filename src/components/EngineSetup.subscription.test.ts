import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { useChatNotice } from "./ChatNotice";
import { EngineSetup, engineReady } from "./EngineSetup";
import { needsChatSignIn } from "@/lib/accounts";
import { I18nProvider } from "@/lib/i18n";
import * as ui from "@/state/store";
import { claudeAccountAdmission } from "../../server/account-policy.ts";
import { accountLabel } from "../../server/drivers/auth-status.ts";

it.each(["free", "pro"])("shows account requirements before sending with a %s subscription", async subscriptionType => {
  vi.stubGlobal("window", { ogb: { platform: "win32" } });
  vi.spyOn(ui, "useStoreDispatch").mockReturnValue(vi.fn());
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const source = readFileSync(new URL("../../server/drivers/claude.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const schema = source.match(/const claudeAuthSchema = .*?;/)![0];
  const answer = source.match(/function claudeAuthAnswer\([\s\S]+?\n}/)![0];
  const signIn = source.match(/const signInAnswer = .*/)![0];
  const snapshot = source.match(/const snapshot = async \(opts\?: \{ rescan\?: boolean; refresh\?: boolean \}\): Promise<ProviderSnapshot> => \{[\s\S]+?\n    };/)![0];
  const stdout = JSON.stringify({ loggedIn: true, email: "account@example.test", authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType });
  const data = await runInNewContext(stripTypeScriptTypes(schema + answer +
    "\nlet cliVersion; const authStatus = () => claudeAuthAnswer({stdout, stable: () => true});\n" + signIn + "\n" + snapshot + "\nsnapshot()"),
    { z, stdout, claudeAccountAdmission, accountLabel, input: {}, probeVersion: async () => ({ version: "fixture" }) });
  const engine = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "sample", options: [] }, snapshot: data };
  const modelSelection = { instanceId: engine.instanceId, model: "sample" };
  const bot = { id: "bot", threadId: "new", modelSelection };
  const state = { hydrated: true, connected: true, instances: [engine], selectedId: bot.id, pendingQueued: {}, acceptedSends: {} };
  function Notice() {
    return useChatNotice({ bot, state, engine, showSignIn: needsChatSignIn(engine, modelSelection), keyMode: false, paused: false } as any).bar ?? null;
  }
  const render = (component: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(I18nProvider, null, component)).replace(/<[^>]+>/g, "");
  const setup = render(createElement(EngineSetup, { instance: engine }));
  const chat = render(createElement(Notice));
  if (subscriptionType === "free") {
    expect.soft(engineReady(engine)).toBe(false);
    expect.soft(setup).toMatch(/paid|upgrade/i);
    expect(chat).toMatch(/paid|upgrade/i);
  } else {
    expect(engineReady(engine)).toBe(true);
    expect(setup + chat).not.toMatch(/paid|upgrade/i);
  }
});
