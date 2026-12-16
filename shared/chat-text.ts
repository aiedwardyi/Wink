// A turn reference belongs to the engine. It can arrive alone, before the
// person's words, or echoed in a reply, with or without its line break.
export const visibleText = (text: string) => text.replace(/\[wink:[a-f0-9-]{36}\]\r?\n?/g, "");
