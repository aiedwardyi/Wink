// The picked picture or clip behind each tray chip, by chip id, so the tray previews it from memory on every device; a reload forgets them.
const kept = new Map<string, Blob>();

export function keepTrayMedia(id: string, file: Blob): void {
  if (/^(image|video)\//.test(file.type)) kept.set(id, file);
}

// A picture in a message that waits for the link draws from memory until the PC has it.
const waiting = new Map<string, string>();

export function keepWaitingPicture(id: string, file: Blob): void {
  if (!waiting.has(id)) waiting.set(id, URL.createObjectURL(file));
}

export const waitingPicture = (id: string): string | undefined => waiting.get(id);

export function dropWaitingPicture(id: string): void {
  const url = waiting.get(id);
  if (url) URL.revokeObjectURL(url);
  waiting.delete(id);
}

export const trayMedia = (id: string): Blob | undefined => kept.get(id);

/** Lets go of a chip's file once it is removed or sent. */
export function forgetTrayMedia(id: string): void {
  kept.delete(id);
}
