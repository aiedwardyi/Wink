import { isTerminalSkin, type SkinId } from "./skins";
import cardUtilities from "../components/ChatFrameCards.css?inline";

let cardRules: string | undefined;

// Keep the scoped utilities only. Registering the generated global properties
// again makes the browser recalculate styles throughout the conversation.
export function cardStyles(doc: Document) {
  if (doc.head.querySelector("style[data-card-styles]")) return;
  if (cardRules === undefined) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cardUtilities);
    cardRules = Array.from(sheet.cssRules).find(rule => rule.cssText.startsWith("@scope"))?.cssText ?? "";
  }
  const style = doc.createElement("style");
  style.dataset.cardStyles = "";
  style.textContent = cardRules;
  doc.head.append(style);
}

// The timeline recycles rows. Translate selectors once per app sheet so a
// streamed word or a newly visible message needs no DOM work from Wink.
const hooks = {
  '[data-orbit-message="bot"]': '[data-message-role="assistant"]',
  '[data-orbit-message="user"]': '[data-message-role="user"]',
  "[data-orbit-message]": "[data-message-role]",
  "[data-orbit-message-body]": ":is([data-message-role] > div:is(:first-of-type:not(:has(> .h-px)), :has(> [data-user-message-bubble])))",
  "[data-orbit-message-content]": ":is([data-user-message-bubble], [data-assistant-citation-source])",
  ".orbit-message-speaker": ':is([data-message-role="assistant"] > div:first-of-type)::before',
  '.chat-md > div[class*="font-semibold"]': ".chat-markdown > :is(h1,h2,h3,h4,h5,h6)",
  ".chat-md": ".chat-markdown",
  "[data-orbit-composer-frame]": "[data-chat-composer-main-surface]",
  "[data-orbit-composer]": ":is([data-chat-composer-body] .grid, [data-chat-composer-transition-prompt])",
};

function translate(rules: CSSRuleList): string {
  let css = "";
  for (const rule of rules) {
    // A face used only in the frame may still be unloaded in the parent.
    if (rule instanceof CSSFontFaceRule) {
      css += rule.cssText;
    } else if (rule instanceof CSSStyleRule) {
      let selector = rule.selectorText;
      if (!/data-orbit-(message|composer)|data-rail-bar|orbit-message-speaker|\.chat-md/.test(selector)) continue;
      // The speaker itself is generated, so put its prefix in the same string.
      const prefix = selector.endsWith(".orbit-message-speaker::before");
      if (prefix) selector = selector.slice(0, -"::before".length);
      for (const [from, to] of Object.entries(hooks)) selector = selector.replaceAll(from, to);
      const body = prefix ? "content:" + rule.style.content + " var(--chat-speaker)" : rule.style.cssText;
      css += selector + "{" + body + "}";
    } else if ("cssRules" in rule) {
      // Shape and breakpoints can change without a skin change.
      if (typeof CSSScopeRule !== "undefined" && rule instanceof CSSScopeRule &&
          rule.start?.includes("[data-skin=") && !document.documentElement.matches(rule.start)) continue;
      const inside = translate((rule as CSSGroupingRule).cssRules);
      if (inside) css += rule.cssText.split("{", 1)[0] + "{" + inside + "}";
    }
  }
  return css;
}

const cache = new WeakMap<CSSStyleSheet, { skin?: string; css: string }>();
export function chatLook(doc: Document, source: CSSStyleDeclaration) {
  let sheet = doc.head.querySelector<HTMLStyleElement>("style[data-chat-look]");
  if (!sheet) {
    sheet = doc.createElement("style");
    sheet.dataset.chatLook = "";
    doc.head.append(sheet);
  }
  const skin = document.documentElement.dataset.skin;
  let css = "";
  for (const app of document.styleSheets) {
    if (app.href && new URL(app.href).origin !== location.origin) continue;
    let rules = cache.get(app);
    if (!rules || rules.skin !== skin) {
      rules = { skin, css: translate(app.cssRules) };
      cache.set(app, rules);
    }
    css += rules.css;
  }
  if (sheet.textContent !== css) sheet.textContent = css;
  doc.documentElement.toggleAttribute("data-terminal-chat", isTerminalSkin(skin as SkinId));
  const style = doc.documentElement.style;
  const tokens = new Set(["--color-ink", "--color-ink-secondary", "--color-bubble-user", "--color-card",
    "--color-raised", "--color-accent-text", "--color-hairline", "--color-inset",
    "--motion-moderate", "--motion-large", "--ease-standard", "--ease-exit"]);
  for (const [, name] of css.matchAll(/var\((--[\w-]+)/g)) tokens.add(name);
  for (const name of tokens) style.setProperty(name, source.getPropertyValue(name));
  for (const size of ["lg", "xl"]) style.setProperty("--wink-radius-" + size, source.getPropertyValue("--radius-" + size));
  const label = doc.defaultView?.frameElement?.getAttribute("aria-label") ?? "";
  style.setProperty("--chat-speaker", JSON.stringify(label));
}
