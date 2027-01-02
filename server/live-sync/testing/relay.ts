import { request, type IncomingMessage, type ServerResponse } from "node:http";

import { PhoneAccess, type PhoneAccessOptions } from "../../phone-access.ts";
import { enrollWith } from "../../phone-relay/enroll.ts";
import { enrollWithGoogle } from "../../phone-relay/google-enroll.ts";
import { createPhoneRelay } from "../../phone-relay/runtime.ts";
import { FakeClock } from "../../phone-relay/testing/fake-clock.ts";
import { loopbackLookup } from "../../phone-relay/testing/fake-relay.ts";
import { FakeGoogle } from "../../phone-relay/testing/google-issuer.ts";
import { BASE, rig } from "../../phone-relay/testing/harness.ts";

export async function relayPc(options: Pick<PhoneAccessOptions, "liveSync" | "onSyncHost">, sub = "owner-1") {
  const r = await rig({ enroll: false });
  const token = new FakeGoogle().token({ sub });
  const https = { ca: r.ca.certPem, port: r.relay.port, lookup: loopbackLookup };
  const access = new PhoneAccess({
    ...options,
    dataDir: r.dataDir,
    staticDir: null,
    env: {},
    config: () => ({ acmeDirectories: r.config.acmeDirectories }),
    saveEnabled: () => { throw new Error("changed phone access"); },
    teamBase: BASE,
    google: { sub: () => sub, webClientId: null, idToken: () => token, freshIdToken: async () => null, name: () => "PC" },
    googleEnroll: (join) => enrollWithGoogle(join, { https }),
    enroll: (join) => enrollWith(join, { https, env: {} }),
    start: (start) => createPhoneRelay(start, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
  });
  await access.start(() => { throw new Error("reached the app"); });
  return {
    access,
    relay: r.relay,
    forward(req: IncomingMessage, res: ServerResponse) {
      const host = access.syncRelay.host();
      if (!host) return res.writeHead(503).end();
      const upstream = request({
        method: req.method, path: req.url, headers: { ...req.headers, host },
        createConnection: () => r.relay.phone(host),
      }, (response) => {
        res.writeHead(response.statusCode!, response.headers);
        response.on("aborted", () => res.destroy());
        response.pipe(res);
      });
      upstream.on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    },
    async close() {
      await access.stop();
      await r.close();
    },
  };
}
