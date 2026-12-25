// Reads an answer's links and copies its files here: a long table or a 30 MB page would stop the server for everyone.
import { parentPort } from "node:worker_threads";

import { markdownPictureTargets } from "../shared/markdown-pictures.ts";
import { copyLinks, type LinkJob, type LinkJobDone } from "./shared-files.ts";

parentPort!.on("message", async ({ id, text, copy }: LinkJob) => {
  let done: LinkJobDone;
  try {
    done = { id, value: copy ? await copyLinks(text, copy.source, copy.dir) : markdownPictureTargets(text).map((target) => target.href) };
  } catch (error) {
    done = { id, error: String(error) };
  }
  parentPort!.postMessage(done);
});
