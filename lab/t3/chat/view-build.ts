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
      return 'import { useModelDividers } from "/lab/t3/chat/view.tsx";\n' + source;
    }
    if (id.endsWith("/src/state/store.tsx")) {
      // Retain the stream while the provider decides whether it can take the correction.
      const marker = "message.steered || message.quick?.state";
      return replaceOnce(source, marker, "message.trialContinuesStream || " + marker);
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
      const chrome = "const busyChrome =";
      source = replaceOnce(source, chrome, "const steer = canSteer && showSteer(bot);\n" + chrome);
      source = replaceOnce(source, "t(busyChrome.sendAriaKey)", '$& + (steer ? " · Steer" : "")');
      source = replaceOnce(source, "t(busyChrome.sendTitleKey)", '(steer ? "Steer · " : "") + $&');
      source = replaceOnce(source, "<ArrowUp size={17} />", "{steer ? <CornerUpRight size={17} /> : $&}");
      return 'import { showSteer } from "/lab/t3/chat/view.tsx";\nimport { CornerUpRight } from "lucide-react";\n' + source;
    }
  },
};
