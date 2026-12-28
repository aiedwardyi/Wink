// The app server uses camel case and the helper's session record uses snake case.
const policies = new Set(["cyberPolicy", "cyber_policy", "bioPolicy", "bio_policy", "misalignmentPolicyViolation", "misalignment_policy_violation"]);

export function codexPolicyRefusal(info) {
  return policies.has(info);
}
