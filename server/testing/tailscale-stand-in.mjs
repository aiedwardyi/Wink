// Stands in for the tailscale program: `serve --https=P` listens on 127.0.0.1:P, adds the caller's login as Serve does, and its route ends with it.
import fs from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import { join } from "node:path";

const dir = process.env.TAILSCALE_STAND_IN;
const args = process.argv.slice(2);
const read = (name) => JSON.parse(fs.readFileSync(join(dir, name), "utf8"));
fs.appendFileSync(join(dir, "calls"), `${args.join(" ")}\n`);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const routes = () => fs.readdirSync(dir).filter((name) => name.startsWith("route-"));
const portOf = (name) => Number(Object.keys(read(name).TCP)[0]);
// Its number alone says nothing: the system gives that to the next program.
const stands = (name) => alive(Number(name.slice(6))) && new Promise((resolve) => {
  const probe = connect(portOf(name), "127.0.0.1", () => { probe.destroy(); resolve(true); }).on("error", () => resolve(false));
});
const state = read("status.json");

if (args[0] === "status") process.stdout.write(JSON.stringify(state));
else if (args[0] === "serve" && args[1] === "status") {
  const up = [];
  for (const name of routes()) if (await stands(name)) up.push([name, read(name)]);
  process.stdout.write(JSON.stringify({ ...read("serve.json"), ...(up.length && { Foreground: Object.fromEntries(up) }) }));
} else if (args[0] === "serve" && /^--https=\d+$/.test(args[1]) && args.length === 3) {
  const port = Number(args[1].slice(8));
  const host = state.Self.DNSName.replace(/\.$/, "");
  const target = new URL(args[2]);
  const pass = (req) => {
    const headers = { ...req.headers, "x-forwarded-for": "100.64.0.9", "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host };
    for (const name of Object.keys(headers)) if (name.startsWith("tailscale-")) delete headers[name];
    const login = req.headers["x-stand-in-login"] ?? "owner@example.invalid";
    delete headers["x-stand-in-login"];
    if (login) headers["tailscale-user-login"] = login;
    if (req.headers["x-stand-in-funnel"]) headers["tailscale-funnel-request"] = "?1";
    return { host: target.hostname, port: target.port, method: req.method, path: req.url, headers, agent: false };
  };
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    const out = http.request(pass(req), (answer) => { res.writeHead(answer.statusCode, answer.headers); res.flushHeaders(); answer.pipe(res); answer.on("error", () => res.destroy()); });
    out.on("error", () => res.destroy());
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  server.on("upgrade", (req, socket, head) => {
    const { headers } = pass(req);
    const up = connect(Number(target.port), target.hostname, () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket).pipe(up);
    });
    for (const [one, other] of [[up, socket], [socket, up]]) one.on("error", () => {}).on("close", () => other.destroy());
  });
  server.listen(port, "127.0.0.1", () => {
    for (const name of routes()) if (portOf(name) === port) fs.rmSync(join(dir, name));
    fs.writeFileSync(join(dir, `route-${process.pid}`), JSON.stringify({ TCP: { [port]: { HTTPS: true } }, Web: { [`${host}:${port}`]: { Handlers: { "/": { Proxy: args[2] } } } } }));
    process.stdout.write(`Available within your tailnet:\n\nhttps://${host}:${port}/\n`);
  });
} else {
  process.stderr.write("the stand-in refuses this command");
  process.exit(9);
}
