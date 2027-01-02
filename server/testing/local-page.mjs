// A page as a bot runs one: a root asset, a socket, an upload, a stream, a redirect, and a record of every header that reached it.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const [, , name = "Harbor board", port = "0"] = process.argv;
const seen = [];
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title><link rel="stylesheet" href="/assets/style.css"><h1>${name}</h1><p id="socket">no socket</p><p id="upload">no upload</p><p id="stream">no stream</p><p><a href="/moved">Next page</a></p><script src="/assets/x.js"></script>`;
const SCRIPT = `const put=(id,text)=>document.getElementById(id).textContent=text;
const ws=new WebSocket(location.origin.replace("http","ws")+"/live");ws.onopen=()=>ws.send("ping");ws.onmessage=e=>put("socket","socket: "+e.data);
fetch("/upload",{method:"POST",body:new Uint8Array(3000000)}).then(r=>r.text()).then(t=>put("upload","upload: "+t));
new EventSource("/stream").onmessage=e=>put("stream","stream: "+e.data);`;
const server = createServer((req, res) => {
  seen.push([req.method, req.url, req.rawHeaders]);
  const send = (type, body, head = {}) => res.writeHead(200, { "content-type": type, ...head }).end(body);
  if (name === "No page") return send("application/json", "{}");
  if (req.url === "/seen") return send("application/json", JSON.stringify(seen));
  if (req.url === "/assets/style.css") return send("text/css", "body{font:18px system-ui;margin:10vh auto;max-width:24em;padding:0 24px;background:#10131a;color:#e8ecf4}h1{color:#7cc4ff}a{color:#7cc4ff}");
  if (req.url === "/assets/x.js") return send("text/javascript", SCRIPT);
  if (req.url === "/moved") return res.writeHead(302, { location: "/second?from=moved" }).end();
  if (req.url.startsWith("/second")) return send("text/html", `<!doctype html><title>Second</title><link rel="stylesheet" href="/assets/style.css"><h1>Second page</h1>`);
  if (req.url === "/stream") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    return void res.write("data: one\n\n");
  }
  if (req.url === "/upload") {
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; });
    return void req.on("end", () => send("text/plain", `${size} bytes`));
  }
  if (req.url === "/data.json") return send("application/json", "{}");
  if (req.url.split("?")[0] === "/") return send("text/html", PAGE, { "set-cookie": "page=1; Path=/" });
  res.writeHead(404, { "content-type": "text/plain" }).end("no such page");
});
const frame = (text) => Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]);
server.on("upgrade", (req, socket) => {
  seen.push(["UPGRADE", req.url, req.rawHeaders]);
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.on("error", () => {});
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on("data", (data) => {
    if ((data[0] & 15) !== 1) return void socket.end();
    const mask = data.subarray(2, 6);
    socket.write(frame(`echo ${Buffer.from(data.subarray(6, 6 + (data[1] & 127)).map((byte, at) => byte ^ mask[at % 4]))}`));
  });
});
server.listen(Number(port), "127.0.0.1", () => console.log(server.address().port));
