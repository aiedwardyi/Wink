import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { registerHooks } from "node:module";
import { join } from "node:path";

import { PhoneAccess } from "../phone-access.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { handleRoomDoor } from "../rooms/door.ts";
import { GuestClient as Client, type GuestClientDeps } from "../rooms/guest-client.ts";
import { testHome } from "./test-home.ts";

export { movedHosts, roomCodeHost, uploadDeadline } from "../rooms/guest-client.ts";

const { host, key, cert, ca, port, peer } = JSON.parse(readFileSync(join(testHome(), "relay.json"), "utf8"));
PhoneAccess.prototype.presenceHost = () => host;
const door = createServer({ key, cert }, (req, res) => void handleRoomDoor(req, res, { host, peer: "127.0.0.1" }));
door.listen(port, "127.0.0.1").unref();

export class GuestClient extends Client {
  constructor(deps: GuestClientDeps) {
    super({ ...deps, bases: () => ["wink.test"], https: { ca, lookup: loopbackLookup, port: peer } });
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.endsWith("/server/rooms/guest-client.ts") && context.parentURL !== import.meta.url ? { ...resolved, url: import.meta.url } : resolved;
  },
});
