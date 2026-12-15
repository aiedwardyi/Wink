import { catalog } from "./models.mjs";

const invalid = () => new Error("Invalid T3 host catalog");
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value));

function readSnapshot({ providers, modelCapabilityProfiles }, expected) {
  if (!Array.isArray(providers) || (modelCapabilityProfiles !== undefined &&
      (!record(modelCapabilityProfiles) || !Object.values(modelCapabilityProfiles).every(Array.isArray)))) throw invalid();
  const ids = new Set();
  for (const provider of providers) {
    const { instanceId, driver, enabled } = provider;
    if (typeof instanceId !== "string" || !instanceId || ids.has(instanceId) ||
        typeof driver !== "string" || !driver || typeof enabled !== "boolean") throw invalid();
    ids.add(instanceId);
  }
  const enabled = providers.filter(row => row.driver === "codex" && row.enabled);
  const [codex] = enabled;
  if (enabled.length !== 1 || (expected && codex.instanceId !== expected) || !timestamp(codex.checkedAt) ||
      (codex.version !== null && (typeof codex.version !== "string" || !codex.version.trim())) ||
      !Array.isArray(codex.models) || codex.modelsIncomplete || codex.modelsRetained ||
      codex.models.some(model => model.isDefault !== undefined && typeof model.isDefault !== "boolean")) throw invalid();

  // Command readiness can precede the first Codex check.
  if (codex.status === "warning" && codex.installed === false && codex.version === null &&
      codex.auth?.status === "unknown" && !codex.models.length) return { instanceId: codex.instanceId };
  if (codex.status !== "ready") throw invalid();
  const instances = catalog({ providers: enabled, modelCapabilityProfiles });
  if (instances.length !== 1) throw invalid();
  return { instanceId: codex.instanceId, instances };
}

export async function hostCatalog(server, read = readSnapshot) {
  let socket;
  try {
    socket = server.access.rpc();
    if (typeof socket?.send !== "function" || typeof socket.close !== "function") throw invalid();
  } catch {
    throw new Error("T3 host unavailable");
  }
  const result = Promise.withResolvers();
  const timeout = setTimeout(() => result.reject(new Error("T3 host catalog timed out")), 60000);
  const fail = () => result.reject(invalid());
  let ready = false;
  let current, profiles;

  function request(id, tag, payload) {
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  }

  function lifecycle(event) {
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 0 || !record(event.payload)) throw invalid();
    if (event.type === "welcome" || event.type === "legacyThreadMigration") return;
    if (event.type !== "ready" || ready || !record(event.payload.environment) || !timestamp(event.payload.at)) {
      throw invalid();
    }
    ready = true;
    request("2", "subscribeServerConfig", { omitKeybindings: true, modelCapabilityProfiles: true });
  }

  function config(event) {
    if (event.type === "snapshot" || event.type === "compactSnapshot") {
      profiles = event.config.modelCapabilityProfiles;
      current = read(event.config, current?.instanceId);
    } else if (event.type === "providerStatuses" && current) {
      profiles = event.payload.modelCapabilityProfiles ?? profiles;
      current = read({ ...event.payload, modelCapabilityProfiles: profiles }, current.instanceId);
    } else if (read !== readSnapshot && current) {
      return;
    } else {
      throw invalid();
    }
  }

  try {
    socket.binaryType = "arraybuffer";
    socket.onerror = socket.onclose = fail;
    socket.onopen = () => {
      try {
        request("1", "subscribeServerLifecycle", {});
      } catch {
        fail();
      }
    };
    socket.onmessage = ({ data }) => {
      try {
        const { _tag, requestId, values } = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString());
        if (_tag !== "Chunk" || !Array.isArray(values) || !values.length) throw invalid();
        const receive = requestId === "1" ? lifecycle : ready && requestId === "2" ? config : undefined;
        if (!receive) throw invalid();
        for (const event of values) {
          if (event.version !== 1) throw invalid();
          receive(event);
        }
        socket.send(JSON.stringify({ _tag: "Ack", requestId }));
        if (current?.instances) result.resolve(current.instances);
      } catch {
        fail();
      }
    };
    return await result.promise;
  } finally {
    clearTimeout(timeout);
    socket.close();
  }
}
