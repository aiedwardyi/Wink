import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { readingRoute, readable, type Produce } from "./route.ts";
import { hasRoom, idleLimit } from "./reader.ts";

async function serve(produce: Produce, run: (url: string) => Promise<void>) {
  const handle = readingRoute(() => "Hello!", produce);
  const server = createServer((req,res)=>handle(req,res,new URL(req.url!, "http://localhost")));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address();
  if (!address || !(address instanceof Object)) throw Error();
  try { await run("http://127.0.0.1:"+address.port+"/api/tts/read/1234567890123456?thread=t&message=m"); }
  finally { server.closeAllConnections(); server.close(); }
}
it("only reads saved bot words in this chat or a joined room", () => {
  const row = {role:"bot",kind:"text",text:"hi"};
  expect(readable(row)).toBe("hi");
  expect(readable({...row,role:"user"})).toBeUndefined();
  expect(readable({...row,kind:"secret"})).toBeUndefined();
  expect(readable({...row,author:{kind:"person"}})).toBeUndefined();
  expect(readable(undefined)).toBeUndefined();
});
it("serves Safari probes, suffixes and unsatisfiable ranges from one reading", async () => {
  const make = vi.fn<Produce>(async (_,send)=>{send({total:6});send({bytes:Buffer.from("abcdef")});});
  await serve(make, async url=>{
    const probe = await fetch(url,{headers:{Range:"bytes=0-1"}});
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-range")).toBe("bytes 0-1/6");
    expect(await probe.text()).toBe("ab");
    expect(await (await fetch(url,{headers:{Range:"bytes=-2"}})).text()).toBe("ef");
    expect((await fetch(url,{headers:{Range:"bytes=7-"}})).status).toBe(416);
    expect(await (await fetch(url)).text()).toBe("abcdef");
    expect(make).toHaveBeenCalledTimes(1);
  });
});
it("streams before completion, switches before a late stop and ignores old ranges", async () => {
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  await serve(async (_,send,signal)=>{
    send({total:6});send({bytes:Buffer.from("ab")});
    await new Promise<void>(resolve=>signal.addEventListener("abort",()=>{ stop(); resolve(); }));
  },async url=>{
    const stream = await fetch(url);
    expect((await stream.body!.getReader().read()).value?.length).toBe(2);
    const next = url.replace("/1234","/7890").replace("=m","=n");
    const second = await fetch(next);
    expect(second.status).toBe(200);
    await stopped;
    await fetch(url,{method:"DELETE"});
    expect((await fetch(url+"&audio")).status).toBe(404);
    expect((await fetch(next+"&status")).status).toBe(200);
    await fetch(next,{method:"DELETE"});
  });
});
it("refuses small memory budgets and releases the worker after one minute", () => {
  expect(hasRoom(1400*1024**2)).toBe(false);
  expect(hasRoom(2048*1024**2)).toBe(true);
  expect(idleLimit).toBe(60000);
});
it("reads the displayed projection and checks chat and joined membership before lookup", async () => {
  const { savedText } = await import("./index.ts");
  const lookup = vi.fn(() => ({ id:"line", role:"bot" as const, kind:"text" as const, text:"raw", at:1, parentId:null }));
  const joined = vi.fn(() => ({ author:{kind:"bot"}, text:"local copy" }));
  const source = savedText({
    known: id => id === "chat",
    message: lookup,
    visible: row => ({ ...row, text:"displayed" }),
    room: id => id === "joined",
    entry: joined,
  });
  expect(source("gone","line",false)).toBeUndefined();
  expect(source("gone","line",true)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  expect(joined).not.toHaveBeenCalled();
  expect(source("chat","line",false)).toBe("displayed");
  expect(source("joined","line",true)).toBe("local copy");
});
it("starts a download without holding a media request and survives disconnection",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  let finish!:()=>void;
  const make = vi.fn<Produce>(async (_,send)=>{
    send({progress:42});
    await new Promise<void>(resolve=>{finish=resolve;});
    send({total:6});
    send({bytes:Buffer.from("abcdef")});
  });
  try {
    await serve(make, async url=>{
      const start = await fetch(url+"&start");
      expect(await start.json()).toMatchObject({progress:42});
      for(let i=0;i<5;i++){
        await vi.advanceTimersByTimeAsync(20000);
        expect(await (await fetch(url+"&status")).json()).toMatchObject({progress:42});
      }
      finish();
      await vi.advanceTimersByTimeAsync(840000);
      expect(await (await fetch(url+"&audio",{headers:{Range:"bytes=2-"}})).text()).toBe("cdef");
      expect(make).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(901000);
      expect((await fetch(url+"&audio")).status).toBe(404);
    });
  } finally { vi.useRealTimers(); }
});
it("waits thirty seconds for a listener and stops immediately on close",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  const signals:AbortSignal[]=[];
  try {
    await serve(async (_,send,signal)=>{
      signals.push(signal);
      send({total:10});
      await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve()));
    },async url=>{
      await fetch(url+"&start");
      await vi.advanceTimersByTimeAsync(29999);
      expect(signals[0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(signals[0].aborted).toBe(true);
      await fetch(url+"&start");
      await fetch(url,{method:"DELETE"});
      expect(signals[1].aborted).toBe(true);
    });
  } finally { vi.useRealTimers(); }
});
it("logs one reason without message content",async()=>{
  const log=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    await serve(async()=>{throw Error("memory");},async url=>{expect((await fetch(url)).status).toBe(503);});
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join(" ")).toMatch(/memory/);
    expect(JSON.stringify(log.mock.calls)).not.toContain("Hello!");
  } finally {log.mockRestore();}
});
it("counts reclaimable memory from both page sizes",async()=>{
  const { macAvailable } = await import("./reader.ts");
  const roomy = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                                24428.
Pages active:                            1039653.
Pages inactive:                           626002.
Pages speculative:                        184530.
Pages wired down:                         156244.
Pages purgeable:                            9429.`;
  const tight = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  5584.
Pages inactive:                             78700.
Pages speculative:                           2200.
Pages wired down:                           89332.
Pages purgeable:                             2401.`;
  expect(macAvailable(roomy)).toBe(844389*4096);
  expect(macAvailable(tight)).toBe(88885*16384);
  expect(hasRoom(macAvailable(roomy))).toBe(true);
  expect(hasRoom(macAvailable(tight))).toBe(false);
});
it("uses the saved row key on status checks",async()=>{
  const {createReading}=await import("./index.ts");
  const {Store}=await import("../../store.ts");
  const store=new Store(()=>({instanceId:"test",model:"test"}));
  const {threadId}=store.createBot();
  const row=vi.spyOn(store,"row");
  const handle=createReading("",store,()=>null,()=>null,r=>r);
  const server=createServer((req,res)=>handle(req,res,new URL(req.url!,"http://localhost")));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address=server.address();
  if (!(address instanceof Object)) throw Error();
  try {
    await fetch("http://127.0.0.1:"+address.port+"/api/tts/read/1234567890123456?thread="+threadId+"&message=m&status");
    expect(row).toHaveBeenCalledWith(threadId,"m");
  } finally {server.closeAllConnections(); server.close();}
});
it("answers the first check on the first bytes and bounds the saved audio",async()=>{
  let sendLater!:()=>void;
  await serve(async (_,send)=>{
    send({total:4100000});
    await new Promise<void>(resolve=>{sendLater=resolve;});
    send({bytes:Buffer.alloc(4100000)});
  },async url=>{
    const pending = fetch(url+"&start&wait");
    await vi.waitFor(()=>expect(sendLater).toBeDefined());
    sendLater();
    expect(await (await pending).json()).toMatchObject({length:4100000});
    const next = url.replace("/1234","/7890");
    await fetch(next+"&start");
    sendLater();
    expect((await fetch(url+"&audio")).status).toBe(404);
  });
});
it("switches after an early stop and keeps only the last four readings",async()=>{
  const make=vi.fn<Produce>(async (_,send)=>{
    send({total:1});
    send({bytes:Buffer.from("a")});
  });
  await serve(make,async url=>{
    await fetch(url+"&start");
    await fetch(url,{method:"DELETE"});
    const urls=Array.from({length:5},(_,i)=>url.replace("/1234","/567"+i));
    for(const u of urls) expect(await (await fetch(u)).text()).toBe("a");
    expect((await fetch(urls[0]+"&audio")).status).toBe(404);
    expect((await fetch(urls[1]+"&audio")).status).toBe(200);
    expect(make).toHaveBeenCalledTimes(6);
  });
});
it("does not revive a stopped request that arrived late",async()=>{
  const make=vi.fn<Produce>(async (_,send)=>{
    send({total:1});
    send({bytes:Buffer.from("a")});
  });
  await serve(make,async url=>{
    await fetch(url,{method:"DELETE"});
    const next=url.replace("/1234","/7890");
    await fetch(next+"&start");
    expect((await fetch(url+"&start")).status).toBe(404);
    expect(make).toHaveBeenCalledTimes(1);
  });
});
