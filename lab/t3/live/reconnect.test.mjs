import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { openFixture } from "./app-fixture.mjs";

const limits = { timeout: 120000 };
const texts = bot => bot.messages.filter(row => row.kind === "text").map(row => [row.role, row.text]);
const ok = result => { assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };

test("a message reaching the PC after its Stop never starts", limits, async t => {
  const chat = await openFixture(t);
  await chat.follow("one");
  const sendId = "waiting-chat-line-1";
  ok(await chat.request("DELETE", "bots/one/queue/" + sendId, {}));
  assert.equal(ok(await chat.send("one", "late", { sendId })).cancelled, true);
  assert.deepEqual(await chat.starts(), []);
});

test("an idle chat whose connection dropped answers the next send on either model", limits, async t => {
  const chat = await openFixture(t);
  for (const id of ["one", "two"]) {
    await chat.follow(id);
    ok(await chat.send(id, "before " + id));
    await chat.idle(id);
  }
  await chat.drop();
  for (const id of ["one", "two"]) {
    ok(await chat.send(id, "after " + id));
    await chat.idle(id);
    ok(await chat.pick(id, "gpt-5.5"));
    ok(await chat.send(id, "other " + id));
    await chat.idle(id);
    ok(await chat.pick(id, "gpt-5.4"));
    ok(await chat.send(id, "back " + id));
    assert.deepEqual(texts(await chat.idle(id)), ["before ", "after ", "other ", "back "]
      .flatMap(text => [["user", text + id], ["bot", "reply " + text + id]]));
  }
  const starts = await chat.starts();
  for (const id of ["one", "two"]) {
    assert.deepEqual(starts.filter(row => row.text.endsWith(id)), [
      { text: "before " + id, model: "gpt-5.4" }, { text: "after " + id, model: "gpt-5.4" },
      { text: "other " + id, model: "gpt-5.5" }, { text: "back " + id, model: "gpt-5.4" }]);
  }
  assert.equal(chat.engines.length, 1);
});

test("every open chat recovers when the engine ends its login", limits, async t => {
  const chat = await openFixture(t, { ttl: "20s" });
  for (const id of ["one", "two"]) {
    await chat.follow(id);
    ok(await chat.send(id, "before"));
    await chat.idle(id);
  }
  const [first, second] = chat.sockets;
  await Promise.all([first, second].map(socket => socket.readyState === WebSocket.CLOSED || once(socket, "close")));
  for (const id of ["one", "two"]) {
    ok(await chat.send(id, "after"));
    assert.deepEqual(texts(await chat.idle(id)).at(-1), ["bot", "reply after"]);
  }
  assert.equal(chat.engines.length, 1);
});

test("every open chat recovers when its engine login is revoked", limits, async t => {
  const chat = await openFixture(t);
  for (const id of ["one", "two"]) {
    await chat.follow(id);
    ok(await chat.send(id, "before"));
    await chat.idle(id);
  }
  await chat.revoke();
  for (const id of ["one", "two"]) {
    ok(await chat.send(id, "after"));
    assert.deepEqual(texts(await chat.idle(id)).at(-1), ["bot", "reply after"]);
  }
  assert.equal(chat.engines.length, 1);
});

const streamed = frames => frames().filter(row => row.event?.type === "content.delta").map(row => row.event.delta).join("");

test("a reply continues across a dropped connection", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  ok(await chat.send("one", "wait finish"));
  await chat.until(() => streamed(frames).includes("first half"), "first half");
  await chat.drop();
  await chat.release("finish");
  assert.deepEqual(texts(await chat.idle("one")), [["user", "wait finish"], ["bot", "reply first half, second half"]]);
  assert.equal(streamed(frames), "reply first half, second half");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["wait finish"]);
});

test("Stop ends a reply whose connection dropped", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  ok(await chat.send("one", "hold"));
  await chat.until(() => streamed(frames) === "reply ", "held reply");
  await chat.drop();
  assert.equal(ok(await chat.stop("one")).stopped, true);
  assert.equal((await chat.idle("one")).messages.at(-1).stopped, true);
  ok(await chat.send("one", "again"));
  assert.deepEqual(texts(await chat.idle("one")).at(-1), ["bot", "reply again"]);
  assert.deepEqual((await chat.starts()).map(row => row.text), ["hold", "again"]);
});

test("a connection that drops again at once ends the reply, and the next send opens it", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  ok(await chat.send("one", "hold"));
  await chat.until(() => streamed(frames) === "reply ", "held reply");
  await chat.drop();
  await chat.reopened();
  await chat.drop();
  const ended = await chat.idle("one");
  assert.deepEqual(texts(ended), [["user", "hold"], ["bot", "reply "]]);
  assert.equal(ended.messages.at(-1).tool.ok, false);
  const opened = chat.sockets.length;
  // The engine still runs the ended reply. It must not make this one wait.
  ok(await chat.send("one", "again"));
  assert.deepEqual(texts(await chat.idle("one")).at(-1), ["bot", "reply again"]);
  assert.equal(chat.sockets.length, opened + 1);
  assert.equal(chat.engines.length, 1);
});

test("an engine that exits ends its replies, and the next send starts it on the saved thread", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  await chat.follow("two");
  ok(await chat.send("two", "saved"));
  await chat.idle("two");
  ok(await chat.send("one", "hold"));
  await chat.until(() => streamed(frames) === "reply ", "held reply");
  ok(await chat.send("one", "waiting", { deliver: "after" }));
  const [engine] = chat.engines;
  engine.kill();
  await once(engine, "close");
  const ended = await chat.until(async () => {
    const row = await chat.bot("one");
    return row.messages.at(-1).tool && row;
  }, "ended reply");
  assert.deepEqual(texts(ended), [["user", "hold"], ["bot", "reply "]]);
  assert.equal(ended.messages.at(-1).tool.ok, false);
  assert.deepEqual(ended.queued.map(row => row.text), ["waiting"]);
  assert.equal(chat.engines.length, 1, "only a request starts the engine again");
  ok(await chat.send("two", "after"));
  assert.deepEqual(texts(await chat.idle("two")), [["user", "saved"], ["bot", "reply saved"], ["user", "after"], ["bot", "reply after"]]);
  ok(await chat.send("one", "after", { deliver: "after" }));
  // After a restart the engine holds back what was waiting until a new message has run.
  assert.deepEqual(texts(await chat.idle("one")).slice(2), [["user", "after"], ["bot", "reply after"],
    ["user", "waiting"], ["bot", "reply waiting"]]);
  assert.equal(chat.engines.length, 2);
  assert.deepEqual((await chat.starts()).map(row => row.text).sort(), ["after", "after", "hold", "saved", "waiting"]);
});

test("a model picked during a reply answers next without an error", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  ok(await chat.send("one", "wait finish"));
  await chat.until(() => frames().some(row => row.event?.type === "content.delta"), "first half");
  ok(await chat.pick("one", "gpt-5.5"));
  const sent = ok(await chat.send("one", "second", { deliver: "after" }));
  assert.equal(sent.queued, true);
  ok(await chat.pick("one", "gpt-5.4"));
  ok(await chat.send("one", "third", { deliver: "after" }));
  assert.deepEqual((await chat.bot("one")).queued.map(row => row.text), ["second", "third"]);
  await chat.release("finish");
  assert.deepEqual(texts(await chat.idle("one")), [["user", "wait finish"], ["bot", "reply first half, second half"],
    ["user", "second"], ["bot", "reply second"], ["user", "third"], ["bot", "reply third"]]);
  assert.deepEqual(await chat.starts(), [{ text: "wait finish", model: "gpt-5.4" },
    { text: "second", model: "gpt-5.5" }, { text: "third", model: "gpt-5.4" }]);
});

test("a switch the engine refuses can be sent again, and is answered once", limits, async t => {
  const chat = await openFixture(t);
  const frames = await chat.follow("one");
  ok(await chat.send("one", "wait finish"));
  await chat.until(() => frames().some(row => row.event?.type === "content.delta"), "first half");
  ok(await chat.pick("one", "gpt-5.5"));
  // The engine itself refuses the switch: no such provider exists.
  chat.wire.mode = "refuse";
  const secret = "private text";
  const line = { sendId: "refused", deliver: "after" };
  assert.equal((await chat.send("one", secret, line)).status, 502);
  chat.wire.mode = undefined;
  const warning = chat.warnings.at(-1);
  await chat.release("finish");
  await chat.idle("one");
  ok(await chat.send("one", secret, line));
  assert.deepEqual(texts(await chat.idle("one")).slice(-2), [["user", secret], ["bot", "reply " + secret]]);
  ok(await chat.send("one", secret, line));
  assert.deepEqual((await chat.starts()).slice(1), [{ text: secret, model: "gpt-5.5" }]);
  assert.equal(chat.wire.changed, 1);
  // The log names what went wrong, without the message.
  assert.match(warning, /Wink chat failed Error: .{10,}/);
  assert.ok(!chat.warnings.join("\n").includes(secret));
});

for (const mode of ["cut", "lose"]) {
  const when = mode === "cut" ? "before" : "after";
  test(`a steer survives a cut ${when} intake`, limits, async t => {
    const chat = await openFixture(t);
    const frames = await chat.follow("one");
    ok(await chat.send("one", "hold"));
    await chat.until(() => streamed(frames) === "reply ", "held reply");
    const line = { sendId: "lost" };
    chat.wire.mode = mode;
    const first = await chat.send("one", "change", line);
    assert.equal(chat.wire.changed, 1);
    chat.wire.mode = undefined;
    if (first.status === 200) {
      assert.equal(mode, "lose");
      await chat.idle("one");
    } else assert.equal(first.status, 502);
    ok(await chat.send("one", "change", line));
    const bot = await chat.idle("one");
    assert.deepEqual(texts(bot).filter(([role]) => role === "user"), [["user", "hold"], ["user", "change"]]);
    assert.deepEqual((await chat.trace()).filter(row => row.method === "turn/steer").map(row => row.text), ["change"]);
    assert.deepEqual((await chat.starts()).map(row => row.text), ["hold"]);
  });

  test(`a waiting send cut ${when} intake can retry after the reply finishes`, limits, async t => {
    const chat = await openFixture(t);
    const frames = await chat.follow("one");
    ok(await chat.send("one", "wait finish"));
    await chat.until(() => streamed(frames).includes("first half"), "held reply");
    const line = { sendId: "lost", deliver: "after" };
    chat.wire.mode = mode;
    assert.equal((await chat.send("one", "second", line)).status, 502);
    chat.wire.mode = undefined;
    await chat.release("finish");
    await chat.idle("one");
    ok(await chat.send("one", "second", line));
    assert.deepEqual(texts(await chat.idle("one")).slice(2), [["user", "second"], ["bot", "reply second"]]);
    assert.deepEqual((await chat.starts()).map(row => row.text), ["wait finish", "second"]);
  });

  test(`a model change during a reply survives a cut ${when} intake`, limits, async t => {
    const chat = await openFixture(t);
    const frames = await chat.follow("one");
    ok(await chat.send("one", "wait finish"));
    await chat.until(() => streamed(frames).includes("first half"), "held reply");
    ok(await chat.pick("one", "gpt-5.5"));
    const line = { sendId: "lost", deliver: "after" };
    chat.wire.mode = mode;
    assert.equal((await chat.send("one", "second", line)).status, 502);
    assert.equal(chat.wire.changed, 1);
    chat.wire.mode = undefined;
    assert.equal(ok(await chat.send("one", "second", line)).queued, true);
    ok(await chat.send("one", "third", { deliver: "after" }));
    await chat.release("finish");
    assert.deepEqual(texts(await chat.idle("one")).slice(2), [["user", "second"], ["bot", "reply second"],
      ["user", "third"], ["bot", "reply third"]]);
    assert.deepEqual(await chat.starts(), [{ text: "wait finish", model: "gpt-5.4" },
      { text: "second", model: "gpt-5.5" }, { text: "third", model: "gpt-5.5" }]);
  });

  for (const restart of [false, true]) {
    test(`first send interrupted ${when} intake${restart ? " across restart" : ""}`, limits, async t => {
      const chat = await openFixture(t);
      await chat.follow("one");
      const line = { sendId: "lost" };
      chat.wire.mode = mode;
      assert.equal((await chat.send("one", "first", line)).status, 502);
      assert.equal(chat.wire.changed, 1);
      chat.wire.mode = undefined;
      if (restart && mode === "lose") await chat.until(() => chat.wire.completed, "first reply finished");
      if (restart) {
        await chat.restart();
        await chat.follow("one");
      }
      ok(await chat.send("one", "first", line));
      ok(await chat.send("one", "second", { deliver: "after" }));
      assert.deepEqual(texts(await chat.idle("one")), [["user", "first"], ["bot", "reply first"],
        ["user", "second"], ["bot", "reply second"]]);
      assert.deepEqual((await chat.starts()).map(row => row.text), ["first", "second"]);
    });
  }
}
