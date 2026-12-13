import "@/components/ProfileFields.test-dom.ts";
import { expect, it } from "vitest";

import { workerJobs, type GroupJobsInput } from "@/lib/group-jobs";
import { buildPeopleRoster } from "./WorkerRows";

const bot = { id: "b", name: "Nova" };
const person = { id: "p", name: "Mina" };
const lines = [
  { id: "a", at: 1, author: { kind: "person" as const, ...person } },
  { id: "b1", at: 2, author: { kind: "bot" as const, ...bot }, tie: "a" },
];

for (const role of ["host", "joined"]) {
  const base: GroupJobsInput = {
    bots: [bot], people: [person], lines: [], host: "Alex",
    me: role === "host" ? { id: "host", host: true } : person, working: [], live: true,
  };
  const needs = new Set([bot.id]);
  const working = [bot];
  const states: Record<string, Partial<GroupJobsInput>> = {
    idle: {}, working: { working }, "working with a question": { working, needs },
    "stopped for a question": { needs, lines }, finished: { lines },
    offline: { live: false, working, bots: [{ ...bot, owner: role === "host" ? person.id : undefined }], online: [] },
  };
  states["offline with a pending question"] = { ...states.offline, needs };
  states["offline with a pending reply"] = { ...states.offline, working: [], needs, lines };
  if (role === "host") states.queued = { queued: [bot.id] };
  for (const [kind, delta] of Object.entries(states)) {
    it(`keeps People and Workers consistent for a ${role} group when ${kind}`, () => {
      const room = { ...base, ...delta };
      const row = buildPeopleRoster({ name: "Launch", room, directory: [], instances: [], t: key => key }).bots[0]!;
      const label = row.unreachablePc !== undefined ? "unreachable" : row.status;
      expect(label).toEqual(workerJobs(room)[0]?.state ?? "idle");
      if (delta.live === false && delta.needs) {
        expect(label).toBe("unreachable");
        const reconnected = { ...room, live: true, online: [person.id] };
        expect(workerJobs(reconnected)[0]?.state).toBe("waiting");
      }
    });
  }
}
