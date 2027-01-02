import { randomUUID } from "node:crypto";

import { newEventId, type RuntimeEvent } from "../contracts.ts";
import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { makeFakeDriver } from "./fake-driver.ts";
import { testHome } from "./test-home.ts";

testHome();
const host = process.env.TEST_RELAY_HOST;
if (host) {
  const { PhoneAccess } = await import("../phone-access.ts");
  PhoneAccess.prototype.status = () => ({ state: "connected", host, enabled: true, configured: true, relayRttMs: null, poolIdle: 0, certNotAfter: null, lastError: null, nextRetryAt: null }) as ReturnType<typeof PhoneAccess.prototype.status>;
}
for (const driver of BUILT_IN_DRIVERS) {
  const provider = driver.driverKind;
  const fake = makeFakeDriver({ kind: provider });
  driver.create = async (input) => {
    const instance = await fake.driver.create(input);
    const { emit } = fake.created.get(input.instanceId)!;
    instance.snapshot = async () => ({ state: "available", authenticated: true });
    instance.adapter.capabilities.images = Boolean(process.env.TEST_READS_PICTURES);
    instance.adapter.sendTurn = async ({ threadId, cwd, text }) => {
      const turnId = randomUUID();
      const send = (event: RuntimeEvent) => emit({
        ...event, threadId, turnId, provider, providerInstanceId: input.instanceId,
        eventId: newEventId(), createdAt: new Date().toISOString(),
      });
      const receive = (step: { turnId: string; events: RuntimeEvent[]; receipt: string }) => {
        if (step.turnId !== turnId) return;
        for (const event of step.events) {
          send(event);
          if (event.type === "turn.completed") process.off("message", receive);
        }
        process.send!({ receipt: step.receipt });
      };
      process.on("message", receive);
      process.send!({ threadId, turnId, cwd, text, provider });
      return { turnId };
    };
    return instance;
  };
}
