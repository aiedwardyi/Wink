// Keep the setup UI and its development build tools out of the server bundle.
const sessions = new WeakMap();

export function registerSetup(provider, session) {
  sessions.set(provider, session);
}

// Only the exact object returned to the parent can reopen the prepared home.
export function takeSetup(root, provider) {
  const session = sessions.get(provider);
  if (!session) return;
  if (root !== session.root || !session.ready) throw new Error("Unverified Codex setup");
  session.ready = false;
  return session.profile;
}
