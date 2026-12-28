let reported = false;

export async function announceGuestLinks(relay?: { announceLinks(): Promise<unknown> }): Promise<void> {
  try {
    await relay?.announceLinks();
  } catch (cause) {
    if (reported) return;
    reported = true;
    console.error("tell the relay which guest links are open failed:", cause);
  }
}
