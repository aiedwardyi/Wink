// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeReading, currentReading, pauseReading, playReading, readingFor, replay, resumeReading, seekReading } from "./reading";

const row = {id:"m",role:"bot",kind:"text",text:"Hello!",at:1} as const;
const line = {thread:"t",message:"m",name:"Wink",text:"Hello!"};
afterEach(() => { closeReading(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it("only offers completed bot words including joined room entries", () => {
  expect(readingFor(row,"t","Wink",undefined,false)).toMatchObject(line);
  expect(readingFor(row,"t","Wink",undefined,true)).toBeUndefined();
  expect(readingFor({...row,placeholder:true},"t","Wink")).toBeUndefined();
  expect(readingFor({...row,role:"user"},"t","Wink")).toBeUndefined();
  expect(readingFor({...row,text:"🎁"},"t","Wink")).toBeUndefined();
  const bot = {kind:"bot",name:"Wink",id:"b"} as const;
  expect(readingFor({...row,role:"user",author:bot},"/api/joined/rooms/room","Wink")).toMatchObject({thread:"room",room:true});
});
function setup() {
  const players: HTMLAudioElement[] = [];
  vi.stubGlobal("Audio", function () {
    const audio = document.createElement("audio");
    audio.play = vi.fn(async () => { audio.dispatchEvent(new Event("playing")); });
    audio.pause = vi.fn(()=>audio.dispatchEvent(new Event("pause")));
    audio.load = vi.fn();
    players.push(audio);
    return audio;
  });
  vi.stubGlobal("fetch",vi.fn(async ()=>Response.json({total:100,length:50})));
  return players;
}
it("stops the first sound, ignores stale completion and clears the bar at the end", () => {
  const players = setup();
  playReading(line);
  const end = players[0].onended;
  playReading({...line,message:"n"});
  expect(players[0].pause).toHaveBeenCalled();
  end?.call(players[0],new Event("ended"));
  expect(currentReading()?.message).toBe("n");
  players[1].dispatchEvent(new Event("ended"));
  expect(currentReading()).toBeNull();
});
it("pauses for other media and lets a headset resume, replay and stop", async () => {
  const players = setup();
  const actions = new Map<string,()=>void>();
  vi.stubGlobal("navigator",{mediaSession:{setActionHandler:(name:string,fn:()=>void)=>actions.set(name,fn)}});
  vi.stubGlobal("MediaMetadata",class { constructor(data:MediaMetadataInit){Object.assign(this,data);} });
  playReading(line);
  await vi.waitFor(()=>expect(currentReading()?.ready).toBe(true));
  document.body.appendChild(document.createElement("audio")).dispatchEvent(new Event("play"));
  expect(currentReading()?.paused).toBe(true);
  actions.get("play")!();
  expect(players[0].play).toHaveBeenCalledTimes(2);
  players[0].currentTime=12;
  replay();
  expect(players[0].currentTime).toBe(2);
  pauseReading();
  resumeReading();
  actions.get("stop")!();
  expect(currentReading()).toBeNull();
});
it("waits for the download and offers play after a denied automatic start",async()=>{
  vi.useFakeTimers();
  try {
    const players=setup();
    const get=vi.fn(async()=>Response.json({progress:33}));
    vi.stubGlobal("fetch",get);
    playReading(line);
    const player=players[0];
    vi.mocked(player.play).mockRejectedValueOnce(new DOMException("tap","NotAllowedError"));
    await vi.advanceTimersByTimeAsync(65000);
    expect(player.getAttribute("src")).toBeNull();
    expect(currentReading()?.progress).toBe(33);
    get.mockImplementation(async()=>Response.json({total:100,length:50}));
    await vi.advanceTimersByTimeAsync(500);
    expect(currentReading()?.paused).toBe(true);
    expect(currentReading()?.error).toBeUndefined();
    resumeReading();
    expect(currentReading()?.ready).toBe(true);
  } finally {vi.useRealTimers();}
});
it("reconnects at the same position without starting another reading",async()=>{
  vi.useFakeTimers();
  try {
    const players=setup();
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({total:120,length:110})));
    playReading(line);
    await vi.advanceTimersByTimeAsync(500);
    const player=players[0];
    const url=player.src;
    player.currentTime=12;
    player.dispatchEvent(new Event("timeupdate"));
    player.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(2000);
    player.dispatchEvent(new Event("loadedmetadata"));
    expect(player.src).toBe(url);
    expect(player.currentTime).toBe(12);
    expect(player.play).toHaveBeenCalledTimes(2);
  } finally {vi.useRealTimers();}
});
it("uses the final frame duration when a browser guesses from file size",async()=>{
  vi.useFakeTimers();
  try {
    const players=setup();
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({total:6000,length:6000,done:true,duration:7.48})));
    playReading(line);
    await vi.advanceTimersByTimeAsync(500);
    Object.defineProperty(players[0],"duration",{value:9.0});
    players[0].dispatchEvent(new Event("durationchange"));
    expect(currentReading()?.duration).toBe(7.48);
  } finally {vi.useRealTimers();}
});
it("keeps a seek into unrendered audio across a reconnect and leaves media-key back 10 s intact",async()=>{
  vi.useFakeTimers();
  try {
    const players=setup();
    const actions=new Map<string,()=>void>();
    vi.stubGlobal("navigator",{mediaSession:{setActionHandler:(name:string,fn:()=>void)=>actions.set(name,fn)}});
    vi.stubGlobal("MediaMetadata",class { constructor(data:MediaMetadataInit){Object.assign(this,data);} });
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({total:320000,length:40000})));
    playReading(line);
    await vi.advanceTimersByTimeAsync(500);
    const player=players[0];
    Object.defineProperty(player,"duration",{value:40,configurable:true});
    player.dispatchEvent(new Event("durationchange"));
    seekReading(32);
    expect(player.currentTime).toBe(32);
    expect(currentReading()?.position).toBe(32);
    // Simulate browser dropping connection while waiting on unrendered bytes (currentTime resets to 0).
    player.dispatchEvent(new Event("seeking"));
    player.currentTime=0;
    player.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(2000);
    player.dispatchEvent(new Event("loadedmetadata"));
    expect(player.currentTime).toBe(32);
    expect(currentReading()?.position).toBe(32);
    player.dispatchEvent(new Event("seeked"));
    // Media-key seekbackward still jumps back 10 s.
    actions.get("seekbackward")!();
    expect(player.currentTime).toBe(22);
    expect(currentReading()?.position).toBe(22);
  } finally {vi.useRealTimers();}
});
describe("a PC that does not answer",()=>{
  const asked:number[]=[];
  const answers=(answer:(n:number)=>object|undefined)=>{
    asked.length=0;
    vi.stubGlobal("fetch",vi.fn(async(url:string)=>{
      if (!url.includes("&wait")) return Response.json({});
      const body=answer(asked.push(Date.now()));
      if (!body) throw new TypeError("Failed to fetch");
      return Response.json(body);
    }));
  };
  beforeEach(()=>{vi.useFakeTimers();});
  afterEach(()=>{vi.useRealTimers();});
  it("is given up after a minute, and never left alone for the 30 s after which it drops the reading",async()=>{
    setup();
    answers(()=>undefined);
    playReading(line);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(currentReading()?.error).toBe("failed");
    expect(Math.max(...asked.slice(1).map((at,i)=>at-asked[i]))).toBeLessThan(30_000);
    const before=asked.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(asked).toHaveLength(before);
  });
  it("counts from the start again after one good answer",async()=>{
    setup();
    answers(n=>n===20?{total:100,length:50}:n===10?{progress:33}:undefined);
    playReading(line);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(currentReading()).toMatchObject({ready:true,paused:false});
    expect(asked).toHaveLength(20);
  });
  it("is asked now and then for a reading that plays, which then goes on at the same place",async()=>{
    const players=setup();
    let away=false;
    answers(()=>away?undefined:{total:120,length:110});
    playReading(line);
    await vi.advanceTimersByTimeAsync(500);
    const player=players[0];
    player.currentTime=12;
    player.dispatchEvent(new Event("timeupdate"));
    away=true;
    player.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(currentReading()?.error).toBeUndefined();
    expect(asked.length).toBeLessThan(100);
    away=false;
    await vi.advanceTimersByTimeAsync(10_000);
    player.currentTime=0;
    player.dispatchEvent(new Event("loadedmetadata"));
    expect(player.currentTime).toBe(12);
    expect(player.play).toHaveBeenCalledTimes(2);
  });
});
