import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deliverMailboxOutbox } from "./mailbox-outbox.mjs";

test("keeps one queued report on each of 200 days through clock corrections", async t => {
  const root = mkdtempSync(join(tmpdir(), "outbox-"));
  const dir = join(root, "mailbox-outbox");
  mkdirSync(dir);
  const heard = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    heard.push(JSON.parse(body).messageId);
    res.end('{"ok":true}');
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: "fixture", "x-orbit-pane": "p", "x-orbit-bot": "b", "x-orbit-teacher": "b" };
  const jumps = [5, -5, 3600, -3600, 8 * 86400, -8 * 86400];
  for (let day = 0; day < 200; day++) {
    const messageId = randomUUID();
    const sentAt = Date.now() - jumps[day % jumps.length] * 1000;
    const payload = { messageId, text: `DONE day ${day}`, kind: "report", queued: true, sentAt };
    writeFileSync(join(dir, `${sentAt}-${messageId}.json`), JSON.stringify({ headers, payload }));
  }
  await deliverMailboxOutbox(root, url);
  await deliverMailboxOutbox(root, url);
  assert.equal(200 - new Set(heard).size, 0);
  assert.equal(heard.length, 200);
  assert.deepEqual(readdirSync(dir), []);
});
