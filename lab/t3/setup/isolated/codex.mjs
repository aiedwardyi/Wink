export const deviceUrl = "https://auth.openai.com/codex/device";
const deviceCode = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/;
const failure = () => new Error("Codex did not confirm setup");

export function createCodex({ launch, homePath, stage }) {
  async function run(signal, show) {
    const child = await launch(signal, Boolean(show));
    if (!child) {
      if (show) throw failure();
      return null;
    }
    return new Promise((resolve, reject) => {
      let buffer = "";
      let expected = 1;
      let loginId;
      let early;
      let stopped = false;
      let outcome;
      function stop(result) {
        if (stopped) return;
        stopped = true;
        outcome = result;
        buffer = "";
        early = undefined;
        child.stdin.end();
        child.kill();
      }
      function fail() { stop(undefined); }
      function send(method, id, params = {}) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
      }
      function cancel() {
        if (stopped) return;
        try {
          if (loginId) send("account/login/cancel", 4, { loginId });
        } catch { /* A closed pipe still needs child cleanup. */ }
        fail();
      }
      function completed(params) {
        if (params?.loginId !== loginId) return;
        if (params.success === true && params.error == null) stop(true);
        else fail();
      }
      function receive(message) {
        if (message.method !== undefined) {
          if (message.id !== undefined) return fail();
          if (message.method !== "account/login/completed" || expected !== 3) return;
          const params = message.params;
          if (loginId) completed(params);
          // Completion can precede the reply to account/login/start.
          else early = { loginId: params.loginId, success: params.success === true && params.error == null };
          return;
        }
        if (message.error || message.id !== expected || !message.result) return fail();
        const result = message.result;
        if (expected === 1) {
          if (result.codexHome !== homePath) return fail();
          expected = 2;
          send("initialized");
          send("account/read", 2, { refreshToken: false });
        } else if (expected === 2) {
          if (result.account !== null && result.account?.type !== "chatgpt") return fail();
          if (!show) return stop(result.account !== null);
          if (result.account !== null) return fail();
          expected = 3;
          send("account/login/start", 3, { type: "chatgptDeviceCode" });
        } else {
          if (loginId || result.type !== "chatgptDeviceCode" || result.verificationUrl !== deviceUrl ||
              typeof result.loginId !== "string" || !/^[\w-]{1,128}$/.test(result.loginId) ||
              typeof result.userCode !== "string" || !deviceCode.test(result.userCode)) return fail();
          loginId = result.loginId;
          if (early) completed(early);
          if (!stopped) show({ url: deviceUrl, code: result.userCode });
        }
      }
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      child.once("close", () => {
        signal.removeEventListener("abort", cancel);
        if (outcome === undefined || signal.aborted) reject(failure());
        else resolve(outcome);
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        if (stopped) return;
        buffer += chunk;
        if (buffer.length > 65536) return fail();
        try {
          let newline;
          while (!stopped && (newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            receive(JSON.parse(line));
          }
        } catch { fail(); }
      });
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) return fail();
      try { send("initialize", 1, { clientInfo: { name: "wink_setup", version: "1" } }); }
      catch { fail(); }
    });
  }

  return { read: signal => run(signal), login: run, stage };
}
