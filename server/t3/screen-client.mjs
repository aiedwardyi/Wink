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
            this.fire(new MessageEvent("message", { data: line.slice(5) }));
          }
        }
      }
    }
    send(frame) {
      if (this.readyState !== 1) throw new Error("Chat disconnected");
      const text = frame instanceof ArrayBuffer || ArrayBuffer.isView(frame) ? new TextDecoder().decode(frame) : String(frame);
      // Only a send from this page should take the reader to the live end.
      if (text.includes('"message.dispatch"') && document.winkLatest) {
        const command = JSON.parse(text);
        if (command.tag === "orchestration.dispatchCommand" && command.payload?.type === "message.dispatch") {
          document.dispatchEvent(new Event("wink:jump"));
          document.winkLatest();
        }
      }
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
