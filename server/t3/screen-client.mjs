// Runs before the web bundle, inside the chat document only.
export function connectScreen(route, chatId, assets = "/api/t3/screen") {
  const base = location.pathname.slice(0, -1);
  // The router needs the thread path, but a request for it serves the outer app.
  const screen = location.pathname;
  document.documentElement.dataset.winkScreen = screen;
  history.replaceState(null, "", route);
  window.navigation?.addEventListener("navigate", event => {
    if (event.navigationType !== "reload" || !event.cancelable) return;
    event.preventDefault();
    location.replace(screen);
  });
  let waiting = [];
  document.winkWaiting = (thread, read) => {
    const refresh = () => read.refreshSelf();
    document.addEventListener("wink:waiting", refresh);
    read.addFinalizer(() => document.removeEventListener("wink:waiting", refresh));
    if (!thread || !waiting.length) return thread;
    const rows = waiting.filter(row => row.threadId === thread.thread.id && !thread.messages.some(message => message.id === row.messageId));
    if (!rows.length) return thread;
    const { id: threadId } = thread.thread;
    const runs = rows.map(({ runId, messageId, modelSelection, createdAt }, index) => ({
      id: runId, threadId, userMessageId: messageId, modelSelection, status: "queued",
      ordinal: (thread.runs.at(-1)?.ordinal ?? 0) + index + 1, requestedAt: createdAt,
    }));
    const messages = rows.map(({ messageId, ...row }) => ({
      ...row, id: messageId, threadId, role: "user", createdBy: "user", creationSource: "web",
    }));
    return { ...thread, winkWaiting: true, runs: thread.runs.concat(runs), messages: thread.messages.concat(messages) };
  };
  const request = window.fetch.bind(window);
  // Another window can choose a different version while this page is offline.
  // Ask the host for the current thread without replaying a command.
  function checkVersion(response) {
    if (response.status === 403 || response.status === 409) document.dispatchEvent(new Event("wink:rewind"));
    return response;
  }
  const path = input => {
    const url = new URL(input, location.href);
    if (url.origin !== location.origin) throw new TypeError("Outside chat");
    return url.pathname + url.search;
  };
  window.fetch = async (input, init) => {
    const target = path(input instanceof Request ? input.url : input);
    let url = target.startsWith(base + "/") || target.startsWith("/api/t3/screen/assets/") ? target : base + target;
    if (target.includes("/history?") && document.winkHistoryAfter) {
      const query = new URL(target, location.href).searchParams;
      if (!query.has("throughEntryId") && !query.has("view")) {
        const after = document.winkHistoryAfter(query.get("cursor"));
        if (after === null) url += "&stay=1";
        else if (after) url += "&after=" + encodeURIComponent(after);
      }
    }
    // After a lost link the page asks about its PC here, before it opens its connection.
    return checkVersion(await request(input instanceof Request ? new Request(url, input) : url, init));
  };
  const link = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "href");
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    return open.call(this, method, base + path(url), ...args);
  };
  function asset(value) {
    if (!String(value).includes("/api/assets/")) return value;
    const url = URL.parse(value, location.href);
    return url?.origin === location.origin && url.pathname.startsWith("/api/assets/")
      ? base + url.pathname + url.search + url.hash : value;
  }
  const attribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (key, value) {
    return attribute.call(this, key, key === "src" || key === "href" ? asset(value) : value);
  };
  for (const [element, key] of [[HTMLImageElement, "src"], [HTMLMediaElement, "src"], [HTMLAnchorElement, "href"]]) {
    const descriptor = Object.getOwnPropertyDescriptor(element.prototype, key);
    Object.defineProperty(element.prototype, key, { ...descriptor, set(value) { descriptor.set.call(this, asset(value)); } });
  }
  Object.defineProperty(HTMLLinkElement.prototype, "href", {
    ...link,
    set(value) {
      const target = path(value);
      link.set.call(this, target.startsWith("/assets/") ? assets + target : value);
    },
  });

  // The composer releases its draft when it dispatches, before the PC has
  // accepted the command. Keep the original identities across a closed window.
  const prefix = "wink.unanswered:" + base + ":";
  // The page owns the editor snapshot, including the original files. Keep
  // that one send open until the matching receipt, across socket changes.
  const turns = new Map();
  const locks = window.navigator?.locks;
  // A dropped socket still has a live editor. Hold the command until its
  // receipt or the loss of that document, whichever comes first.
  if (!locks) window.addEventListener?.("pagehide", () => {
    for (const { sent } of turns.values()) if (sent) {
      const key = prefix + sent.payload.commandId;
      const row = JSON.parse(localStorage.getItem(key));
      if (!row?.live) continue;
      delete row.live;
      localStorage.setItem(key, JSON.stringify(row));
    }
  });
  function takeSendModel() {
    const model = document.winkSendModel;
    delete document.winkSendModel;
    return model;
  }
  document.winkDelivery = (command, { gen, exit, promise, fail, MessageId }) => {
    if (command.label !== "environment-data:commands:thread:start-turn") throw new Error("Unexpected chat client");
    // The composer allocates the message ID before it waits for attachments.
    // It prepares one send at a time. Failed uploads never reach startTurn.
    let preparing;
    // Read make on a fresh schema because its first access locks the property.
    const makeId = MessageId.rebuild(MessageId.ast).make;
    Object.defineProperty(MessageId, "make", { value(...args) {
      const id = makeId(...args);
      if (document.winkSendModel) {
        document.winkMessageId = id;
        preparing = { id, headerSelection: takeSendModel(), after: document.winkSendAfter };
        delete document.winkSendAfter;
      }
      return id;
    } });
    // The receipt can arrive while the editor is still completing startTurn.
    document.winkSubmitting = () => turns.size > 0;
    const start = command.run;
    command.run = (registry, options) => {
      const { input } = options;
      const id = input.message?.messageId;
      if (!id) return start(registry, options);
      return gen(function* () {
        const turn = Promise.withResolvers();
        if (preparing?.id === id) {
          turn.headerSelection = preparing.headerSelection;
          turn.after = preparing.after;
          preparing = undefined;
        }
        turns.set(id, turn);
        try {
          const result = yield* exit(start(registry, { ...options, input: { ...input, resendAfterSocketLoss: false } }));
          // Preparation (including file upload) can fail before dispatch.
          if (!turn.sent) return yield* result;
          const receipt = yield* promise(() => turn.promise);
          if (receipt._tag === "Success") return receipt.value;
          const reason = receipt.cause?.[0];
          if (reason?._tag === "Interrupt") return yield* fail(new Error(""));
          return yield* fail(new Error(reason?.error?.message ?? reason?.defect ?? document.documentElement.dataset.winkRequestError));
        } finally {
          turns.delete(id);
          document.dispatchEvent(new Event("wink:submitted"));
        }
      });
    };
  };
  function unanswered() {
    // Another window may have collected the receipt and removed the saved
    // copy. The original editor still needs to see that row in the chat.
    const rows = new Map();
    for (const { sent } of turns.values()) if (sent) rows.set(sent.payload.commandId, sent);
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const row = JSON.parse(localStorage.getItem(key));
        if (row?.payload?.type === "message.dispatch" && key === prefix + row.payload.commandId) rows.set(row.payload.commandId, row);
      }
    } catch { /* Storage may be unavailable in this profile. */ }
    return [...rows.values()].sort((a, b) => a.at - b.at);
  }

  // The phone and device transports carry streaming HTTP. Keep T3's WebSocket on the host.
  let active;
  function connected(value) {
    if (value) delete document.documentElement.dataset.winkDisconnected;
    else document.documentElement.dataset.winkDisconnected = "true";
    document.dispatchEvent(new Event("wink:connection"));
  }
  class ChatSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = "blob";
    controller = new AbortController();
    id = crypto.randomUUID();
    queue = [];
    pending = new Map();
    recover = [];
    // A window question opens a connection of its own and reports its own result.
    // Only the page's connection speaks for the link and the unsent lines.
    page = true;
    constructor(input) {
      super();
      const url = new URL(input);
      if (url.host !== location.host || url.pathname !== "/ws") throw new TypeError("Outside chat");
      this.url = url.href;
      const signal = this.controller.signal;
      window.addEventListener("offline", () => this.close(), { signal });
      window.addEventListener("pagehide", () => this.close(), { signal });
      document.addEventListener("freeze", () => this.close(), { signal });
      this.listen(url.search).catch(() => this.close());
    }
    fire(event) {
      this.dispatchEvent(event);
      this["on" + event.type]?.(event);
    }
    takeOver({ key, newValue }) {
      if (!key?.startsWith(prefix) || !newValue || this !== active ||
          this.recover.some(row => prefix + row.payload.commandId === key)) return;
      const signal = this.controller.signal;
      const claim = () => {
        if (signal.aborted || this !== active || [...this.pending.values()].some(sent => sent.key === key)) return;
        const row = JSON.parse(localStorage.getItem(key));
        if (!row || row.live || row.chatId !== chatId || row.payload?.type !== "message.dispatch" ||
            key !== prefix + row.payload.commandId) return;
        return this.replay(key, row.payload);
      };
      if (!locks) return claim();
      void locks.request(key, { signal }, claim).catch(() => { /* This connection closed. */ });
    }
    replay(key, payload) {
      const id = crypto.randomUUID();
      const done = Promise.withResolvers();
      document.winkSending = key;
      this.pending.set(id, { key, messageId: payload.messageId, replay: true, done });
      this.enqueue(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", headers: [], payload }));
      return done.promise;
    }
    async post(action, data) {
      const response = await request(base + "/" + action, {
        method: "POST", headers: { "content-type": "application/json", accept: action === "ws" ? "text/event-stream" : "application/json" },
        signal: this.controller.signal, body: JSON.stringify({ id: this.id, data }),
      });
      if (action === "ws") checkVersion(response);
      // A vanished channel (404) needs a new stream. A permanent refusal
      // of this request goes back to the editor before we reconnect.
      if (action === "send" && response.status >= 400 && response.status < 500 &&
          ![404, 408, 425, 429].includes(response.status)) {
        const defect = document.documentElement.dataset.winkRequestError;
        for (const raw of data) {
          const { id } = JSON.parse(raw);
          if (!this.pending.has(id)) continue;
          const packet = { _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect }] } };
          if (!this.receipt(packet)) this.fire(new MessageEvent("message", { data: JSON.stringify(packet) }));
        }
      }
      if (!response.ok) throw new Error("Chat disconnected");
      return response;
    }
    async listen(query) {
      const response = await this.post("ws", query);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      while (!this.controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) return this.close();
        buffer += value;
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (line === ":open") {
            if (this.page) {
              window.addEventListener("storage", event => this.takeOver(event), { signal: this.controller.signal });
              this.recover = unanswered();
              active = this;
              // The saved composer may already have the next line. Keep it
              // waiting until earlier page commands have a receipt.
              connected(!this.recover.length);
            }
            this.readyState = 1;
            this.fire(new Event("open"));
          } else if (line === ":rewind") {
            document.dispatchEvent(new Event("wink:rewind"));
          } else if (line === ":renew") {
            // What the page does when it comes back into view: it asks for the thread again on this connection.
            document.dispatchEvent(new Event("visibilitychange"));
          } else if (line.startsWith(":waiting ") && this.page) {
            waiting = JSON.parse(line.slice(9));
            document.dispatchEvent(new Event("wink:waiting"));
          } else if (line.startsWith(":rows ")) {
            const rows = document.winkRows ??= new Map();
            for (const [key, value] of JSON.parse(line.slice(6))) rows.set(key, value);
            document.dispatchEvent(new Event("wink:rows"));
          } else if (line.startsWith("data:")) {
            if ((this.pending.size || this.recover.length) && this.receipt(JSON.parse(line.slice(5)))) continue;
            this.fire(new MessageEvent("message", { data: line.slice(5) }));
          }
        }
      }
    }
    receipt(packet) {
      if (packet._tag === "Exit") {
        const sent = this.pending.get(packet.requestId);
        if (!sent) return false;
        this.pending.delete(packet.requestId);
        sent.done?.resolve();
        if (document.winkSending === sent.key) delete document.winkSending;
        const turn = turns.get(sent.messageId);
        if (turn || !sent.replay || packet.exit._tag === "Success") localStorage.removeItem(sent.key);
        else {
          // The original editor closed. Replace the command in place with
          // a smaller draft before another window can send it again.
          const row = JSON.parse(localStorage.getItem(sent.key));
          if (row?.payload?.type === "message.dispatch") {
            const { threadId, messageId, text, attachments } = row.payload;
            const payload = { type: "draft", threadId, messageId, text, attachments };
            localStorage.setItem(sent.key, JSON.stringify({ at: row.at, chatId, payload }));
            document.dispatchEvent(new Event("wink:draft"));
          }
        }
        if (packet.exit._tag === "Failure") this.enqueue(JSON.stringify({ _tag: "Received", requestId: packet.requestId }));
        turn?.resolve(packet.exit);
        if (sent.replay) this.recovered();
        return !!turn || sent.replay;
      }
      if (!this.recover.length || packet._tag !== "Chunk") return false;
      const row = packet.values.find(row => row?.kind === "snapshot" && row.projection);
      if (!row) return false;
      const snapshot = row.projection;
      for (const { payload } of this.recover.splice(0)) {
        const key = prefix + payload.commandId;
        if (snapshot.thread.id !== payload.threadId) continue;
        if (snapshot.messages?.some(row => row.id === payload.messageId) ||
            snapshot.runs?.some(run => run.userMessageId === payload.messageId)) {
          localStorage.removeItem(key);
          if (document.winkSending === key) delete document.winkSending;
          turns.get(payload.messageId)?.resolve({ _tag: "Success", value: { sequence: row.snapshotSequence } });
          continue;
        }
        if (JSON.parse(localStorage.getItem(key))?.payload?.type !== "message.dispatch") continue;
        this.replay(key, payload);
      }
      this.recovered();
      return false;
    }
    recovered() {
      if (this === active && this.readyState === 1 && !this.pending.size && !this.recover.length) connected(true);
    }
    send(frame) {
      if (this.readyState !== 1) throw new Error("Chat disconnected");
      let text = frame instanceof ArrayBuffer || ArrayBuffer.isView(frame) ? new TextDecoder().decode(frame) : String(frame);
      // Check the actual connection even while an earlier message waits
      // for its engine. Sends and edits still share the ordered queue.
      if (text === '{"_tag":"Ping"}' || (text.includes('"server.probe"') && JSON.parse(text).tag === "server.probe")) {
        void this.post("send", [text]).catch(() => this.close());
        return;
      }
      // An incremental subscription may contain no messages at all. Ask for
      // the actual thread before deciding whether the PC missed this send.
      if (this.recover.length && text.includes('"orchestration.subscribeThread"')) {
        const packet = JSON.parse(text);
        if (packet.tag === "orchestration.subscribeThread") {
          delete packet.payload.afterSequence;
          return this.enqueue(JSON.stringify(packet));
        }
      }
      if (this.page && text.includes('"message.dispatch"')) {
        const command = JSON.parse(text);
        const { tag, id, payload } = command;
        if (tag === "orchestration.dispatchCommand" && payload?.type === "message.dispatch") {
          const key = prefix + payload.commandId;
          const turn = turns.get(payload.messageId);
          const row = { at: performance.timeOrigin + performance.now(), chatId, payload };
          try {
            // The editor can repeat the original command before the page reconciles
            // it. Keep its first position and pick, even in a newly opened window.
            const previous = JSON.parse(localStorage.getItem(key) ?? "null");
            if (previous?.payload?.messageId === payload.messageId && previous?.payload?.headerSelection) {
              payload.headerSelection = previous.payload.headerSelection;
            } else {
              const selection = turn ? turn.headerSelection : takeSendModel();
              if (selection) payload.headerSelection = selection;
            }
            if (turn?.after && (payload.deliveryIntent === "steer" || payload.dispatchMode?.type === "steer_active")) {
              delete payload.deliveryIntent;
              payload.dispatchMode = { type: "queue_after_active" };
            }
            if (payload.headerSelection) text = JSON.stringify(command);
            row.at = previous?.at ?? row.at;
            if (turn && !locks) row.live = true;
            if (turn && locks) void locks.request(key, () => turn.sent && turn.promise);
            localStorage.setItem(key, JSON.stringify(row));
          } catch {
            // A thrown storage error leaves the editor empty. A refused
            // request gives the editor its entire draft back.
            const defect = document.documentElement.dataset.winkRequestError ?? "Chat disconnected";
            const exit = { _tag: "Failure", cause: [{ _tag: "Die", defect }] };
            const data = JSON.stringify({ _tag: "Exit", requestId: id, exit });
            queueMicrotask(() => this.fire(new MessageEvent("message", { data })));
            return;
          }
          document.winkSending = key;
          if (turn) {
            // Acknowledge only the durable handoff. No engine sequence has
            // advanced. The editor still awaits the actual receipt above.
            turn.sent = row;
            const exit = { _tag: "Success", value: { sequence: 0 } };
            const data = JSON.stringify({ _tag: "Exit", requestId: id, exit });
            queueMicrotask(() => this.fire(new MessageEvent("message", { data })));
          }
          this.pending.set(id, { key, messageId: payload.messageId, replay: false });
          // Only a send from this page should take the reader to the live end.
          if (document.winkLatest) {
            document.dispatchEvent(new Event("wink:jump"));
            document.winkLatest();
          }
          this.recover = this.recover.filter(row => row.payload.commandId !== payload.commandId);
        }
      }
      this.enqueue(text);
    }
    enqueue(text) {
      this.queue.push(text);
      this.bufferedAmount += text.length;
      if (!this.sending) this.flush().catch(() => this.close());
    }
    async flush() {
      this.sending = true;
      while (this.queue.length) {
        const frames = this.queue.splice(0);
        await this.post("send", frames);
        for (const frame of frames) this.bufferedAmount -= frame.length;
      }
      this.sending = false;
    }
    close(code = 1006, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (active === this) connected(false);
      this.controller.abort();
      for (const sent of this.pending.values()) sent.done?.resolve();
      this.fire(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
    }
  }
  window.WebSocket = ChatSocket;
}
