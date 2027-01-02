import { usageIdentity, usageLogin, usageLoginChanged } from "../../shared/usage-identity";
import { heldRows } from "./store-transforms";
import type { Action, InstanceInfo, RateLimitReport } from "./store-types";

const logins = new WeakMap<InstanceInfo, string>();
const observations = new WeakMap<RateLimitReport, number>();
const aged = new Set<() => void>();

/** A held report turned out older than this page's clock had counted. */
export function onUsageAged(listener: () => void): () => void {
  aged.add(listener);
  return () => void aged.delete(listener);
}

export function localUsageObservation(report: RateLimitReport, fallbackAge = Infinity): number {
  const known = observations.get(report);
  if (known !== undefined) return known;
  const observed = performance.now() - (report.ageMs ?? fallbackAge);
  observations.set(report, observed);
  return observed;
}

export function usageInstances(before: InstanceInfo[], after: InstanceInfo[], preserve = false): InstanceInfo[] {
  // the window reads a new list as the first answer, and a PC without engines answers with an empty one
  if (!after.length) return after;
  return heldRows(before, after.map((instance) => {
    const previous = before.find((candidate) => candidate.instanceId === instance.instanceId);
    const owner = previous && (logins.get(previous) ?? usageLogin(previous.snapshot));
    const login = previous && usageLogin(instance.snapshot, owner);
    if (usageLoginChanged(owner, login)) return { ...instance, rateLimits: undefined };
    if (instance.rateLimits) localUsageObservation(instance.rateLimits);
    const current = previous?.rateLimits;
    const next = !preserve || !current || (instance.rateLimits && Date.parse(instance.rateLimits.observedAt) >= Date.parse(current.observedAt))
      ? instance : { ...instance, rateLimits: current };
    if (login && usageIdentity(instance.snapshot) === undefined) logins.set(next, login);
    if (!previous || facts(previous) !== facts(next)) return next;
    // this page's clock stands still while the PC sleeps, so the age in the new answer counts too
    if (current && instance === next && instance.rateLimits) {
      const observed = localUsageObservation(instance.rateLimits);
      if (observed < localUsageObservation(current)) {
        observations.set(current, observed);
        for (const listener of aged) listener();
      }
    }
    return previous;
  }));
}

/** A row without the age of its report, which grows with every answer; the held report already counts it. */
const facts = (instance: InstanceInfo) => JSON.stringify(instance, (key, value: unknown) => key === "ageMs" ? undefined : value);

export function usageReport(instance: InstanceInfo, action: Extract<Action, { type: "rateLimits" }>): InstanceInfo {
  if (instance.instanceId !== action.instanceId) return instance;
  if ("identity" in action && action.identity !== usageIdentity(instance.snapshot)) return instance;
  if (instance.rateLimits && Date.parse(action.report.observedAt) < Date.parse(instance.rateLimits.observedAt)) return instance;
  localUsageObservation(action.report, 0);
  const next = { ...instance, rateLimits: action.report };
  const owner = logins.get(instance);
  if (owner) logins.set(next, owner);
  return next;
}
