import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { screenRoute } from "./screen.mjs";

async function asset(t, file, source) {
  t.mock.method(globalThis, "fetch", async () => new Response(source, { headers: { "content-type": "text/javascript" } }));
  let body;
  const res = { writeHead(status) { assert.equal(status, 200); }, end(bytes) { body = bytes.toString(); } };
  const url = new URL("/api/t3/screen/assets/" + file, "http://localhost");
  await screenRoute({ method: "GET" }, res, url, "desktop", null, null, () => ({ origin: url.origin }));
  return body;
}

test("the pinned chat uses the waiting line for display and editing", async t => {
  const file = "diffRendering-C4CKImKg.js";
  const bundle = new URL("../../dist-native/chat/t3-0.1.16-win32-x64/client/assets/" + file, import.meta.url);
  if (!existsSync(bundle)) return t.skip("Chat bundle not installed");
  const body = await asset(t, file, readFileSync(bundle));
  assert.ok(body.includes("document.winkWaiting(_f(a(t(e)).data),a)"));
  assert.ok(body.includes("canSendNow:!e.winkWaiting&&n===null"));
});

test("the Korean chat uses conversation and message labels and keeps the bot name slot", async t => {
  const source = 'var words={"4764ea56fa675e1b":"스레드에서 찾기",e192542627d83ad6:"메시지 제출",untouched:"스레드"};export{words as default};';
  const body = await asset(t, "ko-abc.js", source);
  const { default: words } = await import("data:text/javascript," + encodeURIComponent(body));
  assert.equal(words["4764ea56fa675e1b"], "이 대화에서 찾기");
  assert.equal(words.e192542627d83ad6, "메시지 보내기");
  assert.deepEqual(words.e5dfaa50846e9451, [["title"], "에게 메시지 보내기"]);
  assert.equal(words.untouched, "스레드");
});

test("English Find uses the conversation label only for its own translation key", async t => {
  const source = 'const label={$_hash:`4764ea56fa675e1b`,$_tree:`Find in thread`},other=`Find in thread`;';
  const body = await asset(t, "ReadOnlyThreadTimeline-abc.js", source);
  assert.match(body, /Find in this conversation/);
  assert.ok(body.endsWith('other=`Find in thread`;'));
});

test("the fresh start notice keeps its translation key and the text outside it unchanged", async t => {
  const message = "The agent won't see earlier messages in this thread.";
  const source = "const notice=t(x(`" + message + "`)),quote=`" + message + "`;";
  const body = await asset(t, "ChatView-abc.js", source);
  const notice = JSON.parse(body.slice(body.indexOf("t(") + 2, body.indexOf("),quote")));
  assert.deepEqual(notice, { $_hash: "e037b5138d879a2a", tree: "The bot won't see earlier messages in this conversation.", values: {}, formats: {} });
  assert.match(body, /The bot won't see earlier messages in this conversation\./);
  assert.ok(body.endsWith("quote=`" + message + "`;"));
});
