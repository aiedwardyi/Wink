const signIn = "/api/instances/codex/sign-in";
const capture = "/api/accounts/codex/sign-in";
const install = "/api/instances/codex/install";
const deviceArgs = ["login", "--device-auth"];

const ok = (body = {}) => ({ status: 200, body });
const refuse = (status, code) => ({ status, body: { error: "Setup request refused", code } });

export function createSetup({ read, login, stage }) {
  const finished = Promise.withResolvers();
  const lifetime = new AbortController();
  let available;
  let verifiedBy;
  let loginState;
  let checking;
  let job;
  let done = false;

  function row() {
    return {
      instanceId: "codex", driverKind: "codex", displayName: "Codex", installHost: "win32",
      models: { default: "", options: [] }, loginState,
      snapshot: available ? { state: "available", authenticated: Boolean(verifiedBy), authChecked: true } : { state: "unavailable" },
      install: { login: { args: deviceArgs, deviceArgs } },
    };
  }

  async function status(signal) {
    const result = await read(signal);
    signal.throwIfAborted();
    if (result !== null && typeof result !== "boolean") throw new Error("Unknown account status");
    return result;
  }

  async function check(installing) {
    const { signal } = lifetime;
    try {
      if (installing) await stage(signal);
      signal.throwIfAborted();
      const result = await status(signal);
      // A fresh profile cannot acquire an account from a probe or a cancelled flow.
      if (result === true && !verifiedBy) throw new Error("Unexpected account");
      available = result !== null;
      if (result !== true) {
        if (verifiedBy) loginState = "failed";
        verifiedBy = undefined;
      }
      return true;
    } catch {
      if (verifiedBy) loginState = "failed";
      available = installing ? false : undefined;
      verifiedBy = undefined;
      return false;
    } finally {
      checking = undefined;
    }
  }

  async function run(current) {
    const { signal } = current.controller;
    try {
      const succeeded = await login(signal, ({ url, code }) => {
        if (!signal.aborted && job === current) current.capture = { url, code };
      });
      current.capture = {};
      signal.throwIfAborted();
      if (succeeded !== true) throw new Error("Sign-in refused");
      const confirmed = await status(signal);
      verifiedBy = confirmed === true ? current.owner : undefined;
      available = confirmed !== null;
      loginState = verifiedBy ? "complete" : "failed";
    } catch {
      if (!signal.aborted) loginState = "failed";
    } finally {
      current.capture = {};
      if (job === current) job = undefined;
    }
  }

  async function cancel() {
    if (!job) return;
    const current = job;
    loginState = "cancelled";
    current.capture = {};
    current.controller.abort();
    await current.closed;
  }

  async function request({ method, path, owner, body }) {
    if (lifetime.signal.aborted || done) return refuse(410);
    if (method === "GET" && (path === "/api/instances" || path === "/api/instances?refresh=1")) {
      if (!job && (checking || available === undefined || path.endsWith("?refresh=1"))) {
        checking ??= check(false);
        if (!await checking) return refuse(503);
      }
      return ok({ instances: [row()] });
    }
    if (typeof owner !== "string" || !/^[a-f0-9]{32}$/.test(owner)) return refuse(403);
    if (method === "GET" && path === capture) {
      return ok(job?.owner === owner ? { ...job.capture } : {});
    }
    if (method === "DELETE" && path === signIn) {
      if (job && job.owner !== owner) return refuse(403, "sign-in-elsewhere");
      await cancel();
      return ok();
    }
    if (method !== "POST" || ![signIn, install, "/api/setup/finish"].includes(path)) return refuse(404);
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400);
    if (path === signIn) {
      if (Object.keys(body).length !== 1 || typeof body.device !== "boolean") return refuse(400);
      if (job) return job.owner === owner && !job.controller.signal.aborted
        ? ok({ ...job.capture }) : refuse(409, "login-busy");
      if (!available || checking || verifiedBy) return refuse(409);
      loginState = "pending";
      job = { owner, controller: new AbortController(), capture: {} };
      job.closed = run(job);
      return ok();
    }
    if (Object.keys(body).length || job || checking) return refuse(409);
    if (path === install) {
      if (!stage || available !== false) return refuse(409);
      checking = check(true);
      return await checking && available ? ok() : refuse(503);
    }
    if (!verifiedBy) return refuse(409);
    if (owner !== verifiedBy) return refuse(403);
    checking = check(false);
    if (!await checking || !verifiedBy) return refuse(409);
    done = true;
    finished.resolve(true);
    return ok();
  }

  async function close() {
    lifetime.abort();
    await Promise.all([cancel(), checking]);
    finished.resolve(false);
  }
  return { request, finished: finished.promise, close };
}
