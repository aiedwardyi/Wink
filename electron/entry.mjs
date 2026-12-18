// package.json "main". Wink boots main.mjs; a verify child never loads it.
import { leavePane } from "./pane-reap.mjs";

// A Wink started from a pane would hand that pane's tag to everything it starts, and closing the pane stops whatever holds it.
leavePane();
const verifyChild = process.argv.includes("--orbit-verify-child") && /^[0-9a-f]{48}$/.test(process.env.ORBIT_VERIFY_CHILD ?? "");
if (verifyChild) await import("./verify-child.mjs").catch(() => process.exit(70));
else await import("./main.mjs");
