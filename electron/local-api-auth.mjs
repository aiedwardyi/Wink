export function readAppToken(message) {
  return message?.type === "orbit:api-token" && /^[a-f0-9]{48}$/.test(message.token)
    ? message.token
    : null;
}

// Matches DECISION_ROUTE and DECISION_HEADER in server/computer-apps.ts.
const DECISION_ROUTE = "/api/computer-apps/answer";
const DECISION_HEADER = "x-wink-decision";

export function readDecisionProof(message) {
  return message?.type === "wink:decision-proof" && /^[a-f0-9]{48}$/.test(message.secret)
    ? message.secret
    : null;
}

export function createAppAuthorization() {
  let binding = null;
  let decision = null;
  const issued = new Set();
  return {
    bind(origin, token) {
      binding = token ? { origin: new URL(origin).origin, token } : null;
      if (token) issued.add(`Bearer ${token}`);
    },
    /** The server's per-boot proof that a computer-app answer came from this window; null when the server is gone. */
    decide(secret) {
      decision = secret;
    },
    headers(details, webContents) {
      const headers = { ...details.requestHeaders };
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "authorization" && issued.has(headers[name])) delete headers[name];
        if (name.toLowerCase() === DECISION_HEADER) delete headers[name];
      }
      if (!binding || !webContents || webContents.isDestroyed() || details.webContentsId !== webContents.id) return headers;
      const url = new URL(details.url);
      if (url.origin !== binding.origin || !url.pathname.startsWith("/api/")) return headers;
      if (originOf(webContents.getURL()) !== binding.origin) return headers;
      if (!details.frame || originOf(details.frame.url) !== binding.origin) return headers;
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "authorization") delete headers[name];
      }
      headers.Authorization = `Bearer ${binding.token}`;
      // the top frame's own POST to the answer route only: an embedded page or another path never carries it
      if (decision && !details.frame.parent && details.method === "POST" && url.pathname === DECISION_ROUTE) headers[DECISION_HEADER] = decision;
      return headers;
    },
  };
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function waitForAppToken(child, timeoutMs) {
  return new Promise((resolve) => {
    const finish = (token) => {
      clearTimeout(timer);
      child.removeListener("message", onMessage);
      child.removeListener("exit", onExit);
      resolve(token);
    };
    const onMessage = (message) => {
      const token = readAppToken(message);
      if (token) finish(token);
    };
    const onExit = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}
