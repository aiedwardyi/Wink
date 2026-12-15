import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { modelSelector } from "./models.mjs";
import { createReceipts } from "./receipts.mjs";
import { createResume, resumeThread } from "./resume.mjs";

// Keep bridge state separate from the host's fresh tools-only workspace.
export function bindLive({ root, instances, onResume, dataDir, currentInstances }) {
  const select = currentInstances ? value => modelSelector(currentInstances())(value) : modelSelector(instances);
  const registry = createResume({ root, dataDir });
  try {
    const folder = join(root, "receipts");
    mkdirSync(folder, { recursive: true });
    const receipts = createReceipts({ root: folder, select, dataDir });
    return {
      select, receipts, resume: { registry, resumeThread, onResume },
      close() {
        try { receipts.close(); } finally { registry.close(); }
      },
    };
  } catch (error) {
    registry.close();
    throw error;
  }
}
