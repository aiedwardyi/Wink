// The chat document fills its frame. Crossing a desktop breakpoint should
// update the controls that use it, without invalidating both entire sheets.
// Leave phone queries alone. They also set variables on the root itself.
export function chatPageCss(css: string) {
  // The page tests a preceding peer with ~ *. Make the target explicit
  // inside each test so removing the hidden sidebar cannot invalidate the
  // whole conversation. :where keeps the original specificity.
  css = css.replace(/(\.(?:md\\:)?peer-(?:\\.|[^\x00-\x7f]|[\w-])+)((?::is\(:where\(\.peer\)[^(){}]*~\*\))+)/g,
    (_, utility, tests: string) => utility + tests.replaceAll("~*", `~:where(${utility})`));
  return css.replace(/@media\s*(not all and )?\(width\s*(>=|<)\s*(48rem|64rem|80rem|96rem|760px|768px)\)(?=\s*\{)/g,
    (_, inverse, comparison, width) => `@container chat-page (width ${inverse ? "<" : comparison} ${width})`);
}
