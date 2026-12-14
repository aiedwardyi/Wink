import type { Plugin } from "vite";

// Fail the trial build if Wink moves a slot or adds a second one.
function replaceOnce(source: string, slot: string, value: string) {
  if (!slot || source.indexOf(slot) < 0 || source.indexOf(slot) !== source.lastIndexOf(slot)) {
    throw new Error("Unexpected Wink chat markup: " + slot);
  }
  return source.replace(slot, value);
}

export const trialView: Plugin = {
  name: "wink-t3-view",
  enforce: "pre",
  transform(source, id) {
    if (id.endsWith("/src/components/ChatView.tsx")) {
      const list = "const shownRows = useChatPeekRows();";
      const day = "{newDay && <DaySeparator at={m.at} />}";
      source = replaceOnce(source, list, list + "\nconst modelDivider = useModelDividers(transcript, engine);");
      source = replaceOnce(source, day, day + "{modelDivider(m.id)}");
      // Keep the history button under the finger until Chromium delivers the click.
      source = replaceOnce(source, "onClick={showEarlier}", "data-trial-earlier onClick={showEarlier}");
      source = replaceOnce(source, "holdFollowForTouch(e.currentTarget, e.nativeEvent, pinBottom);",
        "const readingEarlier = e.target instanceof Element && e.target.closest('[data-trial-earlier]');" +
        "holdFollowForTouch(e.currentTarget, e.nativeEvent, () => { if (!readingEarlier) pinBottom(); });");
      source = replaceOnce(source, "(waiting || turn.ended) && turn.replying",
        '(waiting || bot.activity === "waiting-on-you" || turn.ended) && turn.replying');
      source = replaceOnce(source, "[waiting, turn.ended, turn.replying,", "[bot.activity, waiting, turn.ended, turn.replying,");
      source = replaceOnce(source, "const liveTail =", "const { tools } = useActivity(bot.threadId);\n$&");
      source = replaceOnce(source, "<TurnPresence", `{liveTail && tools.length === 1 && <ActivityChip message={tools[0]} />}
          {liveTail && tools.length > 1 && <ChatRun key={tools[0].id}
            run={{ kind: "run", id: tools[0].id, messages: tools }} terminal={terminal}
            showActivities forceOpen={false} findCurrent={null} />}
          $&`);
      return 'import { useActivity } from "/lab/t3/chat/activity.ts";\n' +
        'import { useModelDividers } from "/lab/t3/chat/view.tsx";\n' + source;
    }
    if (id.endsWith("/src/state/store.tsx")) {
      // Retain the stream while the provider decides whether it can take the correction.
      const marker = "message.steered || message.quick?.state";
      source = replaceOnce(source, marker, "message.trialContinuesStream || " + marker);
      source = replaceOnce(source, "const rawDispatch = useCallback", "const { view, feed } = useActivityFeed();\n$&");
      source = replaceOnce(source, "noteDispatch(action);", 'if (action.type === "connected" && !action.value) feed.reset();\n$&');
      source = replaceOnce(source, "pendingFrames.splice(0);", "$&\nfeed.reset();");
      source = replaceOnce(source, 'case "turn.dispatch":', "$&\nfeed.reset();");
      source = replaceOnce(source, "const owner = stateRef.current.bots.find((bot) => bot.threadId === event.threadId);",
        "feed.start(event);\n$&");
      source = replaceOnce(source, "setStream((prev) => heardEngine(prev, event.threadId));", "$&\nfeed.observe(event);");
      source = replaceOnce(source, 'case "decideRequest": {', "$&\nif (!feed.claim(action)) break;");
      source = replaceOnce(source, "{children}</StreamContext.Provider>",
        "<ActivityContext.Provider value={view}>{children}</ActivityContext.Provider></StreamContext.Provider>");
      return 'import { ActivityContext, useActivityFeed } from "/lab/t3/chat/activity.ts";\n' + source;
    }
    if (id.endsWith("/src/components/ChatBubble.tsx")) {
      // Keep delivery metadata out of the message text.
      const marker = source.match(/\{message\.steered && \(\s*<div [^>]+>\s*\{t\("chat\.sentMidTurn"\)\}\s*<\/div>\s*\)\}/);
      const body = /<div\s+data-orbit-message-body/.exec(source);
      source = replaceOnce(source, marker?.[0] ?? "", "");
      source = replaceOnce(source, body?.[0] ?? "", "{message.steered && <SteerMarker />}\n$&");
      return 'import { SteerMarker } from "/lab/t3/chat/view.tsx";\n' + source;
    }
    if (id.endsWith("/src/components/Composer.tsx")) {
      source = replaceOnce(source, "const approvals = useMemo(() => pendingApprovals(threadMessages), [threadMessages]);",
        "const { requests } = useActivity(bot?.threadId);\nconst approvals = useMemo(() => pendingApprovals(requests), [requests]);");
      source = replaceOnce(source, "<PendingApprovalActions", "$& key={approval.requestId}");
      const chrome = "const busyChrome =";
      source = replaceOnce(source, chrome, "const steer = canSteer && showSteer(bot);\n" + chrome);
      source = replaceOnce(source, "t(busyChrome.sendAriaKey)", '$& + (steer ? " · Steer" : "")');
      source = replaceOnce(source, "t(busyChrome.sendTitleKey)", '(steer ? "Steer · " : "") + $&');
      source = replaceOnce(source, "<ArrowUp size={17} />", "{steer ? <CornerUpRight size={17} /> : $&}");
      return 'import { useActivity } from "/lab/t3/chat/activity.ts";\n' +
        'import { showSteer } from "/lab/t3/chat/view.tsx";\nimport { CornerUpRight } from "lucide-react";\n' + source;
    }
    if (id.endsWith("/src/components/PendingApproval.tsx")) {
      source = replaceOnce(source, "const dispatch = useStoreDispatch();", "$&\nconst { sending } = useActivity(threadId);");
      source = replaceOnce(source, 'message: behavior === "deny" ? "Denied by the user." : undefined,', "");
      for (const key of ["allow", "deny"]) {
        source = replaceOnce(source, 'key="' + key + '"', "$& disabled={sending === pending.requestId}");
      }
      return 'import { useActivity } from "/lab/t3/chat/activity.ts";\n' + source;
    }
  },
};
