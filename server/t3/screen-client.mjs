// Runs before the unmodified web bundle, inside the chat document only.
export function connectScreen(route) {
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
  const request = window.fetch.bind(window);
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
    return request(input instanceof Request ? new Request(url, input) : url, init);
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
      link.set.call(this, target.startsWith("/assets/") ? "/api/t3/screen" + target : value);
    },
  });

  // The composer releases its draft when it dispatches, before the PC has
  // accepted the command. Keep the original identities across a closed window.
  const prefix = "wink.unanswered:" + base + ":";
  function unanswered() {
    const rows = [];
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const row = JSON.parse(localStorage.getItem(key));
        if (row?.payload?.type === "message.dispatch" && key === prefix + row.payload.commandId) rows.push(row);
      }
    } catch { /* Storage may be unavailable in this profile. */ }
    return rows.sort((a, b) => a.at - b.at);
  }

  // The phone and device transports carry streaming HTTP. Keep T3's WebSocket on the host.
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
    async post(action, data) {
      const response = await request(base + "/" + action, {
        method: "POST", headers: { "content-type": "application/json", accept: action === "ws" ? "text/event-stream" : "application/json" },
        signal: this.controller.signal, body: JSON.stringify({ id: this.id, data }),
      });
      // Another window can choose a different version while this page is offline.
      // Ask the host for the current thread without replaying a command.
      if (action === "ws" && (response.status === 403 || response.status === 409)) {
        document.dispatchEvent(new Event("wink:rewind"));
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
            this.recover = unanswered();
            this.readyState = 1;
            this.fire(new Event("open"));
          } else if (line === ":rewind") {
            document.dispatchEvent(new Event("wink:rewind"));
          } else if (line === ":renew") {
            // What the page does when it comes back into view: it asks for the thread again on this connection.
            document.dispatchEvent(new Event("visibilitychange"));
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
        if (document.winkSending === sent.key) delete document.winkSending;
        // A live editor handles its own refusals. An interrupted replay has
        // no editor to return to, so keep it until its receipt arrives.
        if (!sent.replay || packet.exit._tag === "Success") localStorage.removeItem(sent.key);
        return sent.replay;
      }
      if (!this.recover.length || packet._tag !== "Chunk") return false;
      const snapshot = packet.values.find(row => row?.kind === "snapshot" && row.projection)?.projection;
      if (!snapshot) return false;
      for (const { payload } of this.recover.splice(0)) {
        const key = prefix + payload.commandId;
        if (snapshot.thread.id !== payload.threadId || !localStorage.getItem(key)) continue;
        if (snapshot.messages?.some(row => row.id === payload.messageId) ||
            snapshot.runs?.some(run => run.userMessageId === payload.messageId)) {
          localStorage.removeItem(key);
          if (document.winkSending === key) delete document.winkSending;
          continue;
        }
        const id = crypto.randomUUID();
        document.winkSending = key;
        this.pending.set(id, { key, replay: true });
        this.enqueue(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", headers: [], payload }));
      }
      return false;
    }
    send(frame) {
      if (this.readyState !== 1) throw new Error("Chat disconnected");
      let text = frame instanceof ArrayBuffer || ArrayBuffer.isView(frame) ? new TextDecoder().decode(frame) : String(frame);
      // An incremental subscription may contain no messages at all. Ask for
      // the actual thread before deciding whether the PC missed this send.
      if (this.recover.length && text.includes('"orchestration.subscribeThread"')) {
        const packet = JSON.parse(text);
        if (packet.tag === "orchestration.subscribeThread") {
          delete packet.payload.afterSequence;
          return this.enqueue(JSON.stringify(packet));
        }
      }
      if (text.includes('"message.dispatch"')) {
        const command = JSON.parse(text);
        const { tag, id, payload } = command;
        if (tag === "orchestration.dispatchCommand" && payload?.type === "message.dispatch") {
          const key = prefix + payload.commandId;
          try {
            // The editor can repeat the original command before the page reconciles
            // it. Keep its first position and pick, even in a newly opened window.
            const previous = JSON.parse(localStorage.getItem(key) ?? "null");
            if (previous?.payload?.messageId === payload.messageId && previous?.payload?.headerSelection) {
              payload.headerSelection = previous.payload.headerSelection;
            } else if (document.winkSendModel) {
              payload.headerSelection = document.winkSendModel;
              delete document.winkSendModel;
            }
            if (payload.headerSelection) text = JSON.stringify(command);
            const at = previous?.at ?? performance.timeOrigin + performance.now();
            localStorage.setItem(key, JSON.stringify({ at, payload }));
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
          this.pending.set(id, { key, replay: false });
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
      this.controller.abort();
      this.fire(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
    }
  }
  window.WebSocket = ChatSocket;
}
