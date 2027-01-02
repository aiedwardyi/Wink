import { constants, cpus, setPriority } from "node:os";
import { once } from "node:events";
import { createServer } from "node:http";
import { reader } from "../../server/tts/local/reader.ts";
import { readingRoute } from "../../server/tts/local/route.ts";

// node scripts/bench/reading-voice.ts <throwaway data directory> [4|2] [en|ko|delivery|all]
// Runs the real download, worker, MP3 encoder and HTTP stream without a speaker.
const [, , directory, threads = "4", language = "en"] = process.argv;
if (!directory || !["4","2"].includes(threads) || !["en","ko","delivery","all"].includes(language)) {
  throw Error("Expected a data directory, thread count and language");
}
setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
function message(language: string) {
  return language === "delivery" ? "Yes, good news. They deliver all 500 boxes on Friday at 10, and the price stays at $1,240." :
  language === "ko" ? "업무 피씨에 지금 33기가가 비어 있어요." : "The Work PC has 33 GB free now, up from eight.";
}
const handle = readingRoute((_,name) => message(name), reader(directory, Number(threads)));
const server = createServer((req, res) => handle(req, res, new URL(req.url!, "http://localhost")));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!(address instanceof Object)) throw Error("Missing test port");
function cpu() {
  const cores = cpus().map(c=>c.times);
  return { idle: cores.reduce((n,t)=>n+t.idle,0), total: cores.reduce((n,t)=>n+t.idle+t.user+t.sys+t.nice+t.irq,0) };
}
try {
  const samples = language === "all" ? ["en","en","ko","delivery"] : [language,language];
  for (const [i,name] of samples.entries()) {
    const before = cpu();
    const start = performance.now();
    const url = "http://127.0.0.1:" + address.port + "/api/tts/read/" + crypto.randomUUID() + "?thread=test&message="+name;
    let status = await fetch(url+"&start&wait");
    while (status.ok) {
      const data = JSON.parse(await status.text());
      if (data.error) throw Error(data.error);
      if (data.length) break;
      status = await fetch(url+"&status&wait");
    }
    const response = await fetch(url+"&audio");
    if (!response.ok || !response.body) throw Error(await response.text());
    let first = 0, bytes = 0, late = 0;
    let stream = Buffer.alloc(0), audioMs = 0;
    for await (const chunk of response.body) {
      const elapsed = performance.now() - start;
      first ||= elapsed;
      late = Math.max(late, elapsed - first - audioMs);
      bytes += chunk.length;
      stream = Buffer.concat([stream,chunk]);
      while (stream.length >= 4) {
        const rate = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320][stream[2]>>4];
        if (!rate || stream.readUInt16BE(0)!==0xfffb) throw Error("Invalid frame");
        if (stream.length < rate*4.5) break;
        stream = stream.subarray(rate*4.5);
        audioMs += 36;
      }
    }
    const after = cpu();
    const cpuPercent = Math.round(100*(1-(after.idle-before.idle)/(after.total-before.total)));
    console.log(JSON.stringify({ name, threads, run:i?"warm":"cold", firstMs: Math.round(first), gapMs: Math.ceil(late), bytes, audioMs, cpuPercent }));
    if (stream.length || bytes !== Number(response.headers.get("content-length")) || late > 0) process.exitCode = 1;
  }
} finally {
  server.close();
  // Disconnect the private child after this pair, so the next pair starts cold.
  process.exit(process.exitCode ?? 0);
}
