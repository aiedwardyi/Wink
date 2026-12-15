import { join, resolve } from "node:path";

// The packaged desktop has already bound its port and selected its private profile.
if (process.env.WINK_T3 === "1" && process.env.OMB_PACKAGED !== "1") {
  const port = Number(process.env.WINK_T3_PORT || 18799);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8799) throw new Error("Invalid test port");
  const root = resolve(import.meta.dirname, "../../.omb-scratch", "wink-t3-" + port);
  process.env.OMB_PORT = String(port);
  process.env.OMB_DATA_DIR = root;
  process.env.OMB_USER_DATA = join(root, "desktop");
  process.env.OMB_UI_PORT ??= "15199";
}
