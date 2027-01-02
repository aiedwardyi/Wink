// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeShow, showPane, showWorkers } from "@/lib/show-pane";
import * as questions from "../shared/open-question";
import * as groupJobs from "@/lib/group-jobs";
import type * as workerRows from "./components/WorkerRows";
import { buildPeopleRoster } from "./components/WorkerRows";
import type { useStore } from "@/state/store";
import type { Group, Message } from "@/state/store-types";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { onTestFinished } from "vitest";
import { expectBehavior, fragile } from "../server/testing/fragile.ts";
import { configureRoomDoor, type RoomDoorDeps } from "../server/rooms/door.ts";
import { onDoorStreamsChanged, onlinePeople, openDoorStream, setTeamBotsWorking, teamBotsWorking } from "../server/rooms/door-streams.ts";
import { GuestClient } from "../server/rooms/guest-client.ts";
import { saveJoined } from "../server/rooms/joined.ts";
import { resetOfflineJobsForTests } from "@/lib/use-offline-jobs";
import type { JoinedEntry } from "@/lib/team-rooms";

const store = vi.hoisted(() => ({ dispatch: null as ReturnType<typeof useStore>["dispatch"] | null, selectedId: "", groups: [] as Group[] }));
const renderPeople = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.dispatch = value.dispatch;
    store.selectedId = value.state.selectedId;
    store.groups = value.state.groups;
    return value;
  } };
});
vi.mock("./components/WorkerRows", async (importOriginal) => {
  const actual = await importOriginal<typeof workerRows>();
  const { createElement, memo } = await import("react");
  return { ...actual, PeoplePage: memo(function PeoplePage(props: ComponentProps<typeof actual.PeoplePage>) {
    renderPeople();
    return createElement(actual.PeoplePage, props);
  }) };
});

import App from "./App";
import { endSelectMode } from "./components/MessageMenu";

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
}

type Call = { path: string; method: string; body: unknown };
type Answer = Response | Promise<Response> | undefined;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const nova = { id: "nova", threadId: "nova-thread", name: "Nova", modelSelection: { instanceId: "claude", model: "default" }, messages: [] };

const line = (id: string, author: { kind: "host" | "person"; id: string; name: string }, text: string, roomFiles: Message["roomFiles"] = []): Message =>
  ({ id, role: "user", kind: "text", text, at: Date.UTC(2026, 10, 11, 9, 0), author, roomEntryId: `e-${id}`, roomFiles });

const teamRoom = (people: Array<{ id: string; name: string }> = [], messages: Message[] = []) =>
  ({ id: "g1", threadId: "g1-thread", name: "Design team", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", messages, hosted: { roomId: "r1" }, room: { name: "Design team", people } }) as unknown as Group;

const joinedView = (status: "joined" | "removed" | "left", link: "connecting" | "live" | "offline" | null) => ({
  roomId: "r9",
  status,
  link,
  me: { id: "p-mina", name: "Mina" },
  state: { roomName: "Design team", host: "Edward", people: [{ id: "p-mina", name: "Mina" }] },
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: Call[] = [];

async function boot({ groups = [], route = () => undefined, locale = "en" }: {
  groups?: Group[];
  route?: (call: Call, init?: RequestInit) => Answer;
  locale?: "en" | "ko";
}) {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", locale);
  calls = [];
  FakeEventSource.all = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    const call = { path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body };
    calls.push(call);
    return route(call, init) ?? new Promise<Response>(() => {});
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: [{
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available" }, models: { default: "default", options: [] },
    }] } as never);
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "configStatus", config: { features: {} } as never });
    store.dispatch!({ type: "hydrate", bots: [nova], groups, botsUnreadable: false, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } } as never);
  });
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((each) => each.getAttribute("aria-label") === label || each.textContent?.trim() === label);
const found = <T,>(get: () => T | null | undefined) => vi.waitFor(() => {
  const value = get();
  if (!value) throw new Error("not on screen yet");
  return value;
});
async function click(target: Element | null | undefined) {
  expect(target, "control on screen").toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
}

async function type(target: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  expect(target, "field on screen").toBeTruthy();
  await act(async () => {
    if (!target) return;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function enter(target: Element | null) {
  expect(target, "field on screen").toBeTruthy();
  await act(async () => {
    target!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  });
}

const joinedSource = () => FakeEventSource.all.at(-1);
const sendFrame = (frame: unknown) => act(async () => joinedSource()!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));

async function joinedFrame(roomId: string) {
  await act(async () => joinedSource()!.onmessage?.({ data: JSON.stringify({ kind: "joined", hosted: true, roomId }), lastEventId: `${Date.now()}` }));
}

const asked = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root!.unmount());
  closeShow();
  endSelectMode();
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  store.dispatch = null;
  store.groups = [];
  resetOfflineJobsForTests();
});

import { groupTabThread as peopleThread } from '@/lib/show-pane'
const minute=Date.UTC(2026,10,11,9,0)
  async function joinedWorkers(locale: "en" | "ko" = "en") {
    const id = "joined-offline";
    const me = { id: "seat", name: "Member" };
    const bot = { id: "review", name: "Review", color: "blue" };
    const state = { version: 1, roomName: "Group", instructions: "", host: "Host", people: [me], me, bots: [bot], teamBots: [] };
    const client = new GuestClient({ bases: () => [], joiner: () => ({ name: me.name, device: "test" }) });
    const follow = (person = me) => {
      saveJoined(id, "test.invalid", person, "test");
      const sync = { link: "live" as const, stopped: false, req: null, timer: null, tries: 0, needsSnapshot: false, snapshotting: null, reacts: false, undropped: false };
      client["syncs"].set(id, sync);
      return sync;
    };
    let sync = follow();
    const frame = (value: unknown) => client["frame"](id, sync, "test", JSON.stringify(value));
    const status = (delta: Record<string, unknown> = {}) => frame({ kind: "status", working: [], online: [me.id], ...delta });
    const link = async (next: "live" | "offline") => {
      client["setLink"](id, sync, next);
      await joinedFrame(id);
      expect(client.room(id)).toMatchObject({ link: next, working: [], waiting: [] });
    };
    const ask = { seq: 1, id: "ask", at: minute, author: { kind: "host", id: "host", name: "Host" }, text: "Check" };
    const answer = { seq: 2, id: "answer", at: minute + 1, author: { kind: "bot", ...bot }, text: "Ready?", turnRootId: ask.id };
    await frame({ kind: "state", state });
    await frame({ kind: "entry", entry: ask });
    await frame({ kind: "entry", entry: answer });
    await status({ waiting: [bot.id] });
    await boot({ locale, route: call => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: client.rooms() });
      const [path, query] = call.path.split("?");
      if (path === `/api/joined/rooms/${id}/send` && call.method === "POST") {
        const { text, sendId } = call.body as { text: string; sendId: string };
        return client.send(id, text, undefined, sendId).then(result =>
          result.ok ? reply({ sendId: result.sendId }, 202) : reply(result, result.status));
      }
      if (path === `/api/joined/rooms/${id}`) return reply({ room: client.room(id, undefined, Number(new URLSearchParams(query).get("from")) || undefined) });
    } });
    await act(async () => store.dispatch!({ type: "select", id: `joined:${id}` }));
    await found(() => $("[data-mid=answer]"));
    await click($("main [data-show-pane-button]"));
    await act(async () => { await vi.dynamicImportSettled(); });
    if (!$("[data-activity-list]") && $("[data-pane-activity] > [role=tab]")) await click($("[data-pane-activity] > [role=tab]"));
    expect($("[data-activity-list]")).toBeTruthy();
    return { id, me, bot, state, client, frame, status, link, ask, answer, rejoin: (person = me) => { sync = follow(person); } };
  }

const select = (id:string)=>act(async()=>{store.dispatch!({type:'select',id})})
const hot = async (esc=false)=>{
 await act(async()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:esc?'Escape':'w',code:esc?'Escape':'KeyW',altKey:!esc,bubbles:true,cancelable:true}))})
 await act(async()=>{await vi.dynamicImportSettled()})
}
const rows = ()=>[
  ...[...document.querySelectorAll<HTMLElement>('[data-activity-row]')].filter(el=>!['done','failed','cancelled'].includes(el.dataset.jobState??'')).map(el=>[el.dataset.activityRow,el.dataset.jobState,el.dataset.target??'-']),
  ...[...document.querySelectorAll<HTMLElement>('[data-worker-list] [data-group-job], [data-people-list] [data-group-job]')].map(el=>[el.dataset.groupJob,el.dataset.jobState,el.dataset.jobTarget??'-']),
]
const activityTab = async ()=>{
  if(!$('[data-side-panel]'))await click($('main [data-show-pane-button]'))
  await act(async()=>{await vi.dynamicImportSettled()})
  const tab=$('[data-pane-activity] > [role=tab]')
  if(tab&&!$('[data-activity-list]'))await click(tab)
}
const labels = ()=>[...document.querySelectorAll('[data-people-list] [data-member=bot]')].map(row=>row.querySelector<HTMLElement>('[data-worker-state]')?.title.split(' since ')[0]??'')
const peopleTab = ()=>click($('[data-pane-people] > [role=tab]'))
const trace=(tag:string, data:unknown)=>console.log("PROOF "+tag+" "+JSON.stringify(data))
const motion=(phone=false)=>{
 vi.stubGlobal('matchMedia',vi.fn((q:string)=>({matches:q.includes('reduced-motion')||phone&&q.includes('max-width'),addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}})))
 if(phone){vi.stubGlobal('innerWidth',390);vi.stubGlobal('innerHeight',844)}
}
const onlyOne = ()=>{
 for(const selector of ['[data-side-panel]','[data-worker-list]','[data-people-list]','[data-group-jobs]'])expect(document.querySelectorAll(selector).length).toBeLessThanOrEqual(1)
 expect(new Set(rows().map(r=>r[0])).size).toBe(rows().length)
 expect($('[data-side-panel]')?.textContent??'').not.toMatch(/token|\$|cost/i)
}
const startHost=async(groups:any[])=>{
 await boot({groups,route:call=>call.path==='/api/bots?messages=200'?reply({bots:[nova],groups}):undefined})
 await sendFrame({kind:'hello',resumed:false,cursor:'c0'})
 await select(groups[0].id)
}
const delta=(group:object)=>sendFrame({kind:'group',group:{id:'g1',...group}})
const source={botId:nova.id,name:nova.name,color:'blue'}
const approval={id:'first',role:'bot',kind:'options',at:1,from:source,card:{requestId:'req',tool:'Read',title:'Approval',subtitle:'Review',options:['Allow','Deny']}}
const historyOf=(n:number)=>[approval,...Array.from({length:n-1},(_,i)=>line('m'+i,{kind:'host',id:'host',name:'Host'},'Check'))]
const groupA={...teamRoom(),memberIds:[nova.id],setupCompletedAt:1}
const privateLaunchInGroup=async()=>{
 motion()
 const label='REVIEW | Opus 5.5 | high', sessionId='33333333-0000-4000-8000-000000000003'
 const launch={id:'review',role:'bot',kind:'launch',at:Date.now(),from:source,text:'Launched '+label+'\nLabel: '+label+'\nSession: '+sessionId}
 const bot={...nova,messages:[launch]}
 const session='/api/bots/'+bot.id+'/terminal?panes=1'
 await boot({groups:[groupA],route:({path})=>{
  if(path==='/api/bots?messages=200')return reply({bots:[bot],groups:[groupA]})
  if(path==='/api/config')return reply({features:{terminalHost:true}})
  if(path==='/api/terminal/pane-counts')return reply({panes:{[bot.id]:[label]}})
  if(path===session)return reply({panes:[{sessionId,label,main:false,exited:false,workerActivity:{state:'working',at:Date.now()}}]})
 }})
 await sendFrame({kind:'hello',resumed:false,cursor:'c0'})
 await select(bot.id)
 await hot()
 const matches=()=>[...document.querySelectorAll('[data-worker-list] li, [data-people-list] [data-member-worker]')].filter(x=>x.textContent?.includes('REVIEW')).length
 trace('session',{counts:asked('GET','/api/terminal/pane-counts').length,session:asked('GET',session).length,chat:matches(),working:!!$('[data-worker-list] [data-worker-state=working]')})
 expect(asked('GET',session).length).toBeGreaterThan(0)
 expect(matches()).toBe(1)
 expect($('[data-worker-list] [data-worker-state=working]')).toBeTruthy()
 await hot(true)
 await select('g1')
 await hot()
 expect($('[data-people-list]')).toBeTruthy()
 trace('privateOnly',{group:matches()})
 return matches
}
fragile('G3 requested group row for private launch',async()=>{
 const matches=await privateLaunchInGroup()
 expectBehavior('G3',matches(),1,0)
})
it('controlled G3 live session and explicit receipt', async()=>{
 const matches=await privateLaunchInGroup()
 const live={id:'REVIEW',botId:nova.id,pc:'Home',state:'working',at:10}
 const done={...live,state:'done',at:20}
 for(const [tag,helpers] of [['explicit',[live]],['duplicate',[done,live,done]],['stale',[live]],['recovered',[done]]] as const){
  await delta({helpers})
  onlyOne()
  trace('host-'+tag,rows())
  if(tag==='explicit'){
   expect(matches()).toBe(1)
   expect.soft(rows()[0][1],tag).toBe('working')
  }else{
   expect(matches(),tag).toBe(0)
   expect.soft(rows(),tag).toEqual([])
  }
 }
})
it("does not reopen a helper after newer finishes push it out of recent history", async () => {
  motion()
  await startHost([groupA])
  await hot()
  const done = { id: "old", botId: nova.id, pc: "Home", state: "done", at: 20 }
  await delta({ helpers: [done] })
  await delta({ helpers: Array.from({ length: 20 }, (_, i) => ({ ...done, id: "new" + i, at: 21 + i })) })
  expect(rows()).toEqual([])
  await delta({ helpers: [{ ...done, state: "working", at: 10 }] })
  expect(rows()).toEqual([])
})
it('count scans by pane and after switching groups',async()=>{
 motion()
 const second={...groupA,id:'g2',threadId:'t2',hosted:{roomId:'other'},name:'Second'}
 await startHost([groupA,second])
 const checks=vi.spyOn(questions,'isOpenRequest'),jobs=vi.spyOn(groupJobs,'hostJobLines')
 const read=async(tag:string,action:()=>Promise<unknown>)=>{
  checks.mockClear();jobs.mockClear()
  await action()
  onlyOne()
  const stats={extra:checks.mock.calls.filter(([m])=>/^m\d+$/.test(m.id ?? "")).length,jobReads:jobs.mock.calls.length,jobLines:jobs.mock.calls.reduce((n,[a])=>n+a.length,0),people:!!$('[data-people-list]'),workers:$('[data-worker-list]')?.hasAttribute('data-kept')?'covered':!!$('[data-worker-list]'),thread:peopleThread()??'-'}
  trace(tag,stats)
  return stats
 }
 const patch=()=>delta({messages:historyOf(160),busyBotId:nova.id,working:true})
 await read('closed',patch)
 await read('people-first',async()=>{await act(async()=>showPane(groupA.threadId));await act(async()=>{await vi.dynamicImportSettled()});await peopleTab()})
 expect(labels()).toContain('Needs someone')
 await read('activity',activityTab)
 await read('cover',peopleTab)
 await read('covered-history',patch)
 await read('covered-status',()=>delta({working:true,busyBotId:nova.id}))
 await read('escape',()=>hot(true))
 await read('after-escape',patch)
 await hot()
 expect($('[data-people-list]')).toBeTruthy()
 await read('switch',()=>select('g2'))
 expect(rows()).toEqual([])
 await read('old-thread',patch)
 await read('other-thread',()=>delta({id:'g2',messages:historyOf(160)}))
 await hot(true)
 await select('g1')
 await read('returned-closed',patch)
})
it('dismiss from composer while People covers Workers',async()=>{
 motion()
 const ask=line('ask',{id:'host',kind:'host',name:'Host'},'Check')
 const answer={id:'answer',role:'bot',kind:'text',text:'Confirm?',at:ask.at+1,from:source,turnLineId:ask.id,roomEntryId:'entry'}
 const q={id:'q',role:'bot',kind:'options',at:ask.at+2,from:source,card:{askUser:true,title:'Question',subtitle:'Confirm?',options:['Yes','No']}}
 await startHost([{...groupA,messages:[ask,answer,q]}])
 await activityTab()
 expect(rows()[0][1]).toBe('waiting')
 await peopleTab()
 await click(button('Dismiss question'))
 expect(labels()).toEqual([''])
 await activityTab()
 expect(rows()).toEqual([])
 await hot(true)
 await activityTab()
 expect(rows()).toEqual([])
})
const swipeTabsAndClose=async()=>{
 const activePage=()=>{
  const pages=document.querySelectorAll<HTMLElement>('[data-side-panel] > .verify-watch-frame:not([data-kept])')
  expect(pages).toHaveLength(1)
  return pages[0]!
 }
 const swipe=async(from:number,to:number)=>{
  const page=activePage()
  for(const [kind,x] of [['touchstart',from],['touchmove',to],['touchend',0]] as const){
   const event=new Event(kind,{bubbles:true,cancelable:true})
   Object.defineProperty(event,'touches',{value:x?[{clientX:x,clientY:300}]:[]})
   await act(async()=>{page.dispatchEvent(event)})
  }
 }
 await swipe(295,75)
 expect($('[data-side-panel]')?.getAttribute('data-tab')).toBe('people')
 expect(activePage().hasAttribute('data-people-list')).toBe(true)
 await swipe(75,295)
 expect($('[data-side-panel]')).toBeNull()
 await click($('main [data-show-pane-button]'))
 expect($('[data-side-panel]')?.getAttribute('data-tab')).toBe('people')
 await activityTab()
 expect(activePage().querySelector('[data-activity-list]')).toBeTruthy()
 await click($('[data-side-panel] .show-pane-holder button[aria-label="Close"]'))
 expect($('[data-side-panel]')).toBeNull()
}
it('joined reconnect plus current and stale receipts',async()=>{
 motion()
 const {id,link,status,client,bot}=await joinedWorkers()
 onTestFinished(()=>client.stop())
 const history=vi.spyOn(groupJobs,'joinedJobLines')
 await peopleTab()
 const sample=(tag:string)=>{
 onlyOne()
 trace('joined-'+tag,{people:labels(),workers:rows(),jobs:history.mock.calls.length,waiting:client.room(id)?.waiting?.length})
 history.mockClear()
 }
 sample('initial')
 await link('offline')
 sample('lost')
 await link('live')
 sample('link')
 expect.soft(labels()[0],'premature idle').not.toBe('')
 await activityTab()
 expect.soft(rows()[0]?.[1],'unconfirmed').toBe('unreachable')
 await peopleTab()
 await status({waiting:[bot.id]});await joinedFrame(id)
 sample('confirmed')
 expect(labels()).toEqual(['Needs someone'])
 await hot(true)
 history.mockClear()
 const active={id:'run',botId:bot.id,at:10,pc:'Home',state:'working'}
 const done={...active,state:'done',at:20}
 const patch=async(helpers:unknown[])=>{await status({helpers});await joinedFrame(id)}
 await patch([active]);sample('closed')
 expect(history).not.toHaveBeenCalled()
 await hot()
 sample('active')
 await link('offline')
 sample('active-lost')
 expect(rows()).toEqual([['helper:run','unreachable','-']])
 await link('live')
 sample('active-resume')
 for(const [tag,snapshot] of [['duplicate',[done,active,done]],['stale',[active]],['recovery',[done]]] as const){
 await patch([...snapshot]);sample(tag)
 expect.soft(rows(),tag).toEqual([])
 }
})
it('joined phone swipes and offline navigation leave the waiting send alone',async()=>{
 motion(true)
 const {id,link,status,client,bot}=await joinedWorkers()
 onTestFinished(()=>client.stop())
 expect($('[data-pane-people]')).toBeTruthy()
 expect($('[data-pane-tab="workers"]')).toBeNull()
 await swipeTabsAndClose()
 const history=vi.spyOn(groupJobs,'joinedJobLines')
 await link('offline')
 expect(history).not.toHaveBeenCalled()
 await click($('main [data-show-pane-button]'))
 onlyOne()
 trace('phone-lost',rows())
 expect(rows()).toEqual([['answer','unreachable','answer']])
 const postCount=()=>calls.filter(c=>c.method!=='GET'&&c.path.includes('/api/joined/')).length
 const before=postCount()
 await click($('[data-target=answer]'))
 const row=$('[data-mid=answer]')!
 expect(row.parentElement!.hasAttribute('data-landing')).toBe(true)
 expect(document.activeElement).toBe(row)
 expect($('[data-side-panel]')).toBeNull()
 expect(postCount()).toBe(before)
 await type($('main textarea'),'held')
 await enter($('main textarea'))
 expect(asked('POST',`/api/joined/rooms/${id}/send`)).toHaveLength(1)
 expect(client.room(id)?.outbox?.map(line=>line.text)).toEqual(['held'])
 expect(postCount()).toBe(before+1)
 await link('live')
 await status({working:[{id:bot.id,since:minute}]});await joinedFrame(id)
 await link('offline')
 await click($('main [data-show-pane-button]'))
 const item=$('[data-job-state=unreachable]')!
 expect(item.getAttribute('aria-disabled')).toBe('true')
 await click(item)
 expect(postCount()).toBe(before+1)
 await swipeTabsAndClose()
 expect(postCount()).toBe(before+1)
 trace('phone-joined',{jump:true,queued:postCount()-before,swipes:4})
})
const owner={id:'owner',name:'Peer'}
const roomWith=(here:boolean,busy:boolean)=>({name:'Group',people:[owner],joins:[],teamBots:[{id:'peer',owner:'owner',name:'Remote',color:'blue'}],online:here?['owner']:[],working:busy?[{id:'peer',since:minute}]:[]})
it("shows a teammate's registered helper on a host with no local bots", async () => {
  motion()
  await startHost([{ ...groupA, memberIds: [], room: roomWith(true, false) }])
  await hot()
  await delta({ helpers: [{ id: "run", botId: "peer", pc: "Home", state: "working", at: minute }] })
  expect(rows()).toEqual([["helper:run", "working", "-"]])
})
it.each([true,false])('host phone disconnect behind closed pane local %s',async local=>{
 motion(true)
 await startHost([{...groupA,threadId:'phone-host-'+local,memberIds:local?[nova.id]:[],room:roomWith(true,true)}])
 const history=vi.spyOn(groupJobs,'hostJobLines')
 await delta({room:roomWith(false,false)})
 expect(history).not.toHaveBeenCalled()
 await click($('main [data-show-pane-button]'))
 await act(async()=>{await vi.dynamicImportSettled()})
 trace('phone-host-'+local,rows())
 expect(rows()).toEqual([['live:peer','unreachable','-']])
 onlyOne()
 const before=calls.filter(c=>c.method!=='GET').length
 const item=$('[data-activity-row][data-job-state=unreachable]')!
 expect(item.getAttribute('aria-disabled')).toBe('true')
 await click(item)
 expect(calls.filter(c=>c.method!=='GET').length).toBe(before)
 await swipeTabsAndClose()
 expect(calls.filter(c=>c.method!=='GET').length).toBe(before)
 history.mockClear()
 await delta({room:roomWith(true,false)})
 expect(history).not.toHaveBeenCalled()
 await click($('main [data-show-pane-button]'))
 expect(rows()).toEqual([])
 expect($('[data-activity-list]')).toBeTruthy()
 expect($('[data-worker-list]')).toBeNull()
})
it('switch among hosts with the same peer and stale frames',async()=>{
 motion()
 const first={...groupA,room:roomWith(true,true)}
 const next={...first,id:'g2',threadId:'t2',hosted:{roomId:'other'},name:'Second',room:roomWith(false,false)}
 await startHost([first,next])
 await activityTab()
 await delta({room:roomWith(false,false)})
 expect(rows()).toEqual([['live:peer','unreachable','-']])
 await peopleTab()
 expect(labels()[1]).toMatch(/reach/)
 await select('g2')
 await act(async()=>showWorkers(next.threadId))
 await activityTab()
 expect(rows()).toEqual([])
 await delta({room:roomWith(true,true),messages:historyOf(160)})
 expect(rows()).toEqual([])
 onlyOne()
 await delta({id:'g2',room:roomWith(true,true)})
 expect(rows()).toEqual([['live:peer','working','-']])
 await delta({id:'g2',room:roomWith(true,false)})
 expect(rows()).toEqual([])
 await delta({id:'g2',room:roomWith(true,true)})
 await delta({id:'g2',room:roomWith(false,false)})
 expect(rows()).toEqual([['live:peer','unreachable','-']])
 await delta({id:'g2',threadId:'new-thread',room:roomWith(false,false)})
 await act(async()=>showWorkers('new-thread'))
 expect($('[data-people-list]')).toBeTruthy()
 expect($('[data-worker-list]')).toBeNull()
 await activityTab()
 expect(rows()).toEqual([])
})
it('ignore obsolete joined detail response and isolate room switch',async()=>{
 motion()
 const a={...joinedView('joined','live'),roomId:'ja',working:[{id:'remote'}],online:['p-mina'],entries:[]}
 const shared={...a.state,bots:[{id:'remote',name:'Remote',color:'blue'}],teamBots:[]}
 const b={...a,roomId:'jb',state:{...shared,roomName:'Other'},working:[]}
 let current={...a,state:shared}, block=false
 let release!:(r:Response)=>void
 const slow=new Promise<Response>(resolve=>{release=resolve})
 await boot({route:({path})=>{
 if(path==='/api/joined/rooms')return reply({rooms:[current,b]})
 if(path==='/api/joined/rooms/ja')return block?slow:reply({room:current})
 if(path==='/api/joined/rooms/jb')return reply({room:b})
 }})
 await select('joined:ja');await activityTab()
 expect(rows()[0]?.[1]).toBe('working')
 const old=current
 block=true
 const count=()=>asked('GET','/api/joined/rooms/ja').length
 const before=count()
 await joinedFrame('ja')
 expect(count()).toBe(before+1)
 block=false
 current={...current,working:[]}
 await joinedFrame('ja')
 expect(rows()).toEqual([])
 await act(async()=>release(reply({room:old})))
 expect(rows()).toEqual([])
 current=old;await joinedFrame('ja')
 expect(rows()[0]?.[1]).toBe('working')
 current={...old,link:'offline',online:[],working:[]};await joinedFrame('ja')
 trace('joined-after-late',rows())
 await select('joined:jb')
 await activityTab()
 expect(rows()).toEqual([])
 onlyOne()
 trace('joined-switched',rows())
})
const media=async()=>{
 await act(async()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'p',code:'KeyP',altKey:true,bubbles:true,cancelable:true}))})
 await act(async()=>{await vi.dynamicImportSettled()})
 expect($('[data-side-panel]')?.getAttribute('data-tab')).toBe('media')
}
it.each([160,5000])('Media with and without retained Workers %i',async n=>{
 motion()
 const g={...groupA,id:'h'+n,threadId:'tt'+n}
 await startHost([g])
 const jobs=vi.spyOn(groupJobs,'hostJobLines'),checks=vi.spyOn(questions,'isOpenRequest')
 const update=async(tag:string,withHistory=true)=>{
  jobs.mockClear();checks.mockClear()
  await delta({id:g.id,...(withHistory?{messages:historyOf(n)}:{}),working:true,busyBotId:nova.id})
  const extra=checks.mock.calls.filter(([m])=>/^m\d+$/.test(m.id ?? "")).length
  const counts={extra,reads:jobs.mock.calls.length,lines:jobs.mock.calls.reduce((sum,[lines])=>sum+lines.length,0),hidden:!!$('[data-worker-list][data-kept]'),people:!!$('[data-people-list]')}
  trace('media-'+n+'-'+tag,counts)
  onlyOne()
  expect.soft(counts.extra,tag+' extra approvals').toBe(0)
  expect.soft(counts.lines,tag+' history').toBe(0)
 }
 await media()
 await update('alone')
 await hot()
 await activityTab()
 expect(rows()[0]?.[1]).toBe('waiting')
 await media()
 expect($('[data-worker-list]')).toBeNull()
 await update('retained')
 await update('status',false)
 await hot(true)
 await update('dismissed')
})
it('joined working and waiting together and link restore',async()=>{
 motion()
 const {id,link,status,client,bot}=await joinedWorkers()
 onTestFinished(()=>client.stop())
 await peopleTab()
 await status({working:[{id:bot.id,since:minute}],waiting:[bot.id,bot.id]})
 await joinedFrame(id)
 onlyOne()
 trace('both-confirmed',[labels(),rows()])
 await link('offline')
 onlyOne()
 trace('both-lost',[labels(),rows()])
 await link('live')
 trace('both-link',[labels(),rows()])
 await status()
 await joinedFrame(id)
 trace('both-idle',[labels(),rows()])
 expect(rows()).toEqual([])
})
it('host active peer after previous reply with approval as latest line',async()=>{
 motion()
 const ask=line('old',{id:'host',kind:'host',name:'Host'},'Previous task')
 const reply={id:'finished',role:'bot',kind:'text',at:ask.at+1,text:'Complete',author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},replyToId:ask.id,roomEntryId:'e-finished'}
 const next=line('now',{id:'host',kind:'host',name:'Host'},'New task')
 const messages=[ask,reply,next,{...approval,at:ask.at+3}]
 await startHost([{...groupA,messages,room:roomWith(true,true),busyBotId:nova.id,working:true}])
 await activityTab()
 expect(rows().some(r=>r[0]==='live:peer')).toBe(true)
 await delta({room:roomWith(false,false)})
 expect.soft(rows().find(r=>r[0]==='live:peer')?.[1],'older reply must not erase disconnected work').toBe('unreachable')
 await delta({room:roomWith(true,true),messages:[ask,reply,next]})
 await delta({room:roomWith(false,false)})
 expect(rows().find(r=>r[0]==='live:peer')?.[1]).toBe('unreachable')
})
it("updates People on an append and an approval change without scanning unrelated rows", async () => {
  motion()
  const group = { ...groupA, threadId: "people-append" }
  await startHost([group])
  await delta({ messages: historyOf(5000) })
  await act(async () => showPane(group.threadId))
  await act(async () => { await vi.dynamicImportSettled() })
  await peopleTab()
  expect($("[data-worker-list]")).toBeNull()
  expect(labels()).toEqual(["Needs someone"])
  const checks = vi.spyOn(questions, "isOpenRequest")
  await sendFrame({ kind: "message", threadId: group.threadId, message: line("new", { kind: "host", id: "host", name: "Host" }, "Check") })
  expect(labels()).toEqual(["Needs someone"])
  expect(checks.mock.calls.filter(([m]) => /^m\d+$/.test(m.id ?? "")).length).toBe(0)
  await sendFrame({ kind: "message.patch", threadId: group.threadId, message: { ...approval, card: { ...approval.card, answered: "Allow" } } })
  expect(labels()).toEqual([""])
  await sendFrame({ kind: "message.patch", threadId: group.threadId, message: approval })
  expect(labels()).toEqual(["Needs someone"])
})
it('pending host approval without active or queued job',async()=>{
 motion()
 await startHost([groupA])
 await delta({messages:historyOf(2)})
 await activityTab()
 expect(rows()).toEqual([['live:'+nova.id,'waiting','m0']])
 await peopleTab()
 expect(labels()).toEqual(['Needs someone'])
 await delta({waitingBotIds:[nova.id,nova.id]})
 trace('approval-queue',[labels(),rows()])
 onlyOne()
 await delta({busyBotId:nova.id,working:true})
 trace('approval-both',[labels(),rows()])
 onlyOne()
})
it.each(['host','joined'])('transcript presence and repeated IDs on %s',async side=>{
 motion()
 const peer={id:'peer',owner:owner.id,name:'Remote',color:'blue'}
 const teamBots=[peer,{...peer,id:'other',name:'Second'}]
 const room={...roomWith(true,false),teamBots}
 const g={...groupA,room}
 const view=joinedView('joined','live')
 const state={...view.state,people:[...view.state.people,owner],bots:[nova],teamBots}
 let working:any[]=[]
 await boot({groups:[g],route:({path})=>{
 if(path==='/api/bots?messages=200')return reply({bots:[nova],groups:[g]})
 if(path==='/api/joined/rooms')return reply({rooms:[{...view,state}]})
 if(path==='/api/joined/rooms/r9')return reply({room:{...view,state,online:room.online,working,entries:[]}})
 }})
 await sendFrame({kind:'hello',resumed:false,cursor:'c0'})
 await select(side==='host'?'g1':'joined:r9')
 for(const ids of [['peer'],['peer','peer'],['peer','other'],['other','peer','peer'],['other'],[]]){
 working=ids.map(id=>({id,since:minute}))
 if(side==='host')await delta({room:{...room,working}})
 else await joinedFrame('r9')
 const active=[...document.querySelectorAll('main .turn-presence .turn-mascot-in')].map(x=>x.textContent?.replace(/[0-9]+[hms]/g,''))
 await activityTab()
 onlyOne()
 expect.soft(rows().length,'jobs').toBe(new Set(ids).size)
 await peopleTab()
 expect.soft(labels().filter(x=>x==='Working').length,'people').toBe(new Set(ids).size)
 expect.soft(active.length,'transcript').toBe(new Set(ids).size)
 }
})
it.each(['options','text','no-prior'])('real last stream close with %s tail control',async mode=>{
 motion()
 const ask=line('old',{id:'host',kind:'host',name:'Host'},'Previous task')
 const previous={id:'finished',role:'bot',kind:'text',at:ask.at+1,text:'Complete',author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},replyToId:ask.id,roomEntryId:'e-finished'}
 const next={...ask,id:'now',roomEntryId:'e-now',at:ask.at+2,text:'New task'}
 const messages=[...(mode==='no-prior'?[]:[ask,previous]),next,...(mode==='text'?[]:[{...approval,at:ask.at+3}])]
 configureRoomDoor({hostName:()=>'Host',store:{groups:[],onChange:()=>()=>{}} as unknown as RoomDoorDeps['store']})
 const stream=new EventEmitter()
 onTestFinished(()=>{stream.emit('close');configureRoomDoor(null);onDoorStreamsChanged(null)})
 openDoorStream('r1',owner.id,stream as ServerResponse)
 setTeamBotsWorking('r1',owner.id,['peer'])
 const presence=()=>({...roomWith(true,true),online:onlinePeople('r1'),working:teamBotsWorking('r1')})
 const g={...groupA,room:presence(),messages,busyBotId:nova.id,working:true}
 await startHost([g])
 await activityTab()
 const before=rows()
 expect(before.find(r=>r[0]==='live:peer')?.[1]).toBe('working')
 stream.emit('close')
 expect(presence()).toMatchObject({working:[],online:[]})
 await delta({room:presence()})
 const lines=groupJobs.hostJobLines(store.groups[0].messages,'Host')
 trace('door-'+mode,{before,after:rows(),people:labels(),tail:messages.at(-1)?.id,jobLines:lines.map(m=>m.id)})
 expect.soft(rows().find(r=>r[0]==='live:peer')?.[1],'lost active row').toBe('unreachable')
 await delta({room:presence(),messages:[...messages,{...previous,id:'latest',at:ask.at+4,replyToId:'now',roomEntryId:'e-latest'}]})
 expect(rows().find(r=>r[0]==='live:peer')).toBeUndefined()
})
it("keeps the disconnected round when a late cancellation was the last presence update", async () => {
  motion();
  const old = line("old", { id: "host", kind: "host", name: "Host" }, "Previous task");
  const current = { ...old, id: "now", roomEntryId: "e-now", at: old.at + 1, text: "New task" };
  const reply = { id: "late", role: "bot", kind: "text", at: old.at + 2, text: "Cancelled.", author: { kind: "bot", id: "peer", name: "Remote", owner: owner.id }, replyToId: old.id, roomEntryId: "e-late", askEnd: "cancelled" };
  const room = { ...roomWith(true, true), working: [{ id: "peer", since: current.at }] };
  await startHost([{ ...groupA, messages: [old, current], room }]);
  await activityTab();
  await delta({ room, messages: [old, current, reply] });
  await delta({ room: roomWith(false, false) });
  expect(rows()).toEqual([["live:peer", "unreachable", "-"]]);
  const done = { ...reply, id: "done", roomEntryId: "e-done", at: old.at + 3, replyToId: current.id, text: "Done.", askEnd: undefined };
  await delta({ room: roomWith(false, false), messages: [old, current, reply, done] });
  expect(rows()).toEqual([]);
});

it('host peer row stays when the line it was lost at is summarized or deleted',async()=>{
 motion()
 const ask=line('old',{id:'host',kind:'host',name:'Host'},'Previous task')
 const previous={id:'finished',role:'bot',kind:'text',at:ask.at+1,text:'Complete',author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},replyToId:ask.id,roomEntryId:'e-finished'}
 const next={...ask,id:'now',roomEntryId:'e-now',at:ask.at+2,text:'New task'}
 const note={id:'note',role:'bot',kind:'text',at:ask.at+3,text:'Looking at the files first.',from:source,turnLineId:next.id}
 await startHost([{...groupA,messages:[ask,previous,next,note],room:roomWith(true,true),busyBotId:nova.id,working:true}])
 await activityTab()
 await delta({room:roomWith(false,false)})
 expect(rows().find(r=>r[0]==='live:peer')?.[1]).toBe('unreachable')
 await delta({room:roomWith(false,false),busyBotId:null,working:false,messages:[ask,previous,next,{...note,summarized:true}]})
 expect.soft(rows().find(r=>r[0]==='live:peer')?.[1],'note summarized').toBe('unreachable')
 await delta({room:roomWith(false,false),messages:[ask,previous,next]})
 expect(rows().find(r=>r[0]==='live:peer')?.[1],'note deleted').toBe('unreachable')
 await peopleTab()
 expect(labels()[1]).toMatch(/reach/)
 await activityTab()
 await delta({room:roomWith(false,false),messages:[ask,previous,next,{...previous,id:'latest',at:ask.at+4,replyToId:'now',roomEntryId:'e-latest'}]})
 expect(rows().find(r=>r[0]==='live:peer')).toBeUndefined()
})
it('host unreachable row counts its last update from when the bot was last heard',async()=>{
 motion()
 const started=Date.now()-40*60_000
 const room=(here:boolean)=>({...roomWith(here,false),working:here?[{id:'peer',since:started}]:[]})
 const ask={...line('ask',{id:'host',kind:'host',name:'Host'},'Task'),at:started}
 const note={id:'prog',role:'bot',kind:'text',at:Date.now()-5*60_000-1000,text:'Halfway there',author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},roomEntryId:'e-prog',turnLineId:'ask'}
 await startHost([{...groupA,messages:[ask,note],room:room(true)}])
 await activityTab()
 await delta({room:room(false)})
 const meta=()=>$('[data-activity-row="live:peer"] .activity-time')?.textContent
 expect(meta()).toBe('5 min')
 await delta({room:room(false),messages:[ask,note,{...line('later',{id:'host',kind:'host',name:'Host'},'Anyone?'),at:Date.now()}]})
 expect(meta()).toBe('5 min')
})
it('host remembered peer work survives a chat round trip',async()=>{
 motion()
 const first={...groupA,room:roomWith(true,true)}
 const next={...first,id:'g2',threadId:'t2',hosted:{roomId:'other'},name:'Second',room:roomWith(true,false)}
 await startHost([first,next])
 await activityTab()
 await delta({room:roomWith(false,false)})
 expect(rows()).toEqual([['live:peer','unreachable','-']])
 const back=async()=>{
  await select('g2');await select('g1')
  await activityTab()
 }
 await back()
 trace('round-trip',rows())
 expect(rows()).toEqual([['live:peer','unreachable','-']])
 await peopleTab()
 expect(labels()[1]).toMatch(/reach/)
 await delta({room:roomWith(true,false)})
 await back()
 expect(rows()).toEqual([])
})
it('joined remembered host work survives a chat round trip',async()=>{
 motion()
 const {id,link,status,client,bot}=await joinedWorkers()
 onTestFinished(()=>client.stop())
 await status({working:[{id:bot.id,since:minute}]});await joinedFrame(id)
 await link('offline')
 expect(rows()).toEqual([['live:review','unreachable','-']])
 await select(nova.id)
 await select('joined:'+id)
 await found(()=>$('[data-mid=answer]'))
 await activityTab()
 trace('joined-round-trip',rows())
 expect(rows()).toEqual([['live:review','unreachable','-']])
})
it("keeps a lone teammate unreachable while reconnecting until presence arrives", async () => {
  motion()
  const { id, status, client, frame, state, me, link } = await joinedWorkers()
  onTestFinished(() => client.stop())
  const other = { id: "other", name: "Peer" }
  await frame({ kind: "state", state: { ...state, version: 2, people: [me, other], teamBots: [{ id: "tb", owner: other.id, name: "Team", color: "blue" }] } })
  await status({ working: [{ id: "tb", since: minute }], online: [me.id, other.id] })
  await joinedFrame(id)
  await peopleTab()
  await link("offline")
  await link("live")
  expect(labels()).toContain("Can't reach Peer's PC")
  await activityTab()
  expect(rows()).toEqual([["live:tb", "unreachable", "-"]])
  await peopleTab()
  await status({ online: [me.id] })
  await joinedFrame(id)
  expect(labels()).toEqual(["", "Can't reach Peer's PC"])
  await status({ online: [me.id, other.id] })
  await joinedFrame(id)
  expect(labels()).toEqual(["", ""])
})
it('joined lost teammate bot keeps its last update while others keep talking',async()=>{
 motion()
 const {id,status,client,frame,state,me}=await joinedWorkers()
 onTestFinished(()=>client.stop())
 const now=Date.now()
 const other={id:'other',name:'Peer'}
 const meta=()=>$('[data-activity-row="live:tb"] .activity-time')?.textContent
 await frame({kind:'state',state:{...state,version:2,people:[me,other],teamBots:[{id:'tb',owner:other.id,name:'Team',color:'blue'}]}})
 await frame({kind:'entry',entry:{seq:3,id:'e3',at:now-10*60_000-500,author:{kind:'host',id:'host',name:'Host'},text:'Team, please check'}})
 await status({working:[{id:'tb',since:now-40*60_000}],online:[me.id,other.id]});await joinedFrame(id)
 await status({online:[me.id]});await joinedFrame(id)
 expect(meta()).toBe('10 min')
 await frame({kind:'entry',entry:{seq:4,id:'e4',at:now-1000,author:{kind:'host',id:'host',name:'Host'},text:'Anyone?'}});await joinedFrame(id)
 expect(meta()).toBe('10 min')
 await status({online:[me.id,other.id]});await joinedFrame(id)
 expect(rows()).toEqual([])
})

const offlineStrip=()=>[...document.querySelectorAll('main [data-room-bot-offline]')].map(el=>el.textContent)
const atRow=(name:string)=>{
 const row=[...document.querySelectorAll<HTMLElement>('main [role="option"]')].find(el=>el.textContent?.startsWith(name))
 return row&&{word:row.lastElementChild!.textContent,dimmed:row.className.includes('opacity-60')}
}
/** The strip, the @ list and Members, read from the screen at the same moment. */
const threePlaces=()=>({strip:offlineStrip(),at:atRow('Remote'),members:labels().at(-1)})
const offWords={en:{strip:"Remote is offline. It answers when Peer's PC is back.",word:'Offline',agent:'Agent',members:"Can't reach Peer's PC"},ko:{strip:'Remote 봇은 오프라인이에요. Peer 님 PC가 연결되면 답해요.',word:'오프라인',agent:'봇',members:'Peer 님 PC 연결 안 됨'}}
async function sharedRoom(side:'bots'|'people'|'joined',locale:'en'|'ko'='en'){
 motion()
 const text='@Remote please check the cover'
 if(side!=='joined'){
  const groups=[{...groupA,memberIds:side==='bots'?[nova.id]:[],room:roomWith(true,false)}]
  await boot({groups,locale,route:call=>call.path==='/api/bots?messages=200'?reply({bots:[nova],groups}):undefined})
  await sendFrame({kind:'hello',resumed:false,cursor:'c0'})
  await select('g1')
  // the host leaves the list out when nobody is on
  const roomNow=(on:boolean,busy=false)=>({...roomWith(on,busy),online:on?[owner.id]:undefined})
  let room=roomNow(true)
  const messages:Message[]=[]
  return {
   pc:(on:boolean,busy=false)=>delta({room:room=roomNow(on,busy),messages:[...messages]}),
   ask:(id:string)=>{messages.push({...line(id,{kind:'host',id:'host',name:'Host'},text),at:Date.now()});return delta({room,messages:[...messages]})},
   answer:(id:string,to:string)=>{messages.push({id,role:'bot',kind:'text',at:Date.now(),text:'Done.',author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},replyToId:to,roomEntryId:'e-'+id});return delta({room,messages:[...messages]})},
  }
 }
 const {id,me,client,frame,state,status}=await joinedWorkers(locale)
 onTestFinished(()=>client.stop())
 await frame({kind:'state',state:{...state,version:2,people:[me,owner],teamBots:[{id:'peer',owner:owner.id,name:'Remote',color:'blue'}]}})
 let seq=2
 const pc=async(on:boolean,busy=false)=>{await status({online:on?[me.id,owner.id]:[me.id],working:busy?[{id:'peer',since:Date.now()}]:[]});await joinedFrame(id)}
 await pc(true)
 const entry=async(value:Pick<JoinedEntry,'id'|'author'|'text'|'turnRootId'>)=>{await frame({kind:'entry',entry:{seq:++seq,at:Date.now(),...value}});await joinedFrame(id)}
 return {
  pc,
  ask:(key:string)=>entry({id:key,author:{kind:'host',id:'host',name:'Host'},text}),
  answer:(key:string,to:string)=>entry({id:key,author:{kind:'bot',id:'peer',name:'Remote',owner:owner.id},text:'Done.',turnRootId:to}),
 }
}
describe.each(['bots','people','joined'] as const)('a teammate bot whose PC is off, %s view',side=>{
 const {strip,word,agent,members}=offWords.en
 const on={strip:[],at:{word:agent,dimmed:false},members:''}
 const openAll=async()=>{
  if(!$('[data-side-panel]'))await click($('main [data-show-pane-button]'))
  await act(async()=>{await vi.dynamicImportSettled()})
  await peopleTab()
  await type($<HTMLTextAreaElement>('main textarea'),'@')
 }
 it('says it for a line sent while the PC is off and clears when it is back',async()=>{
  const room=await sharedRoom(side)
  await openAll()
  expect(threePlaces()).toEqual(on)
  await room.pc(false)
  expect(threePlaces()).toEqual({strip:[],at:{word,dimmed:true},members})
  await room.ask('one')
  await room.ask('two')
  expect(threePlaces()).toEqual({strip:[strip],at:{word,dimmed:true},members})
  await room.pc(true)
  expect(threePlaces()).toEqual(on)
  await room.pc(true,true)
  expect(threePlaces()).toEqual({...on,members:'Working'})
  await room.answer('done','one')
  await room.pc(true)
  expect(threePlaces()).toEqual(on)
 })
 it('says it when the PC goes off before the answer, and not after it',async()=>{
  const room=await sharedRoom(side)
  await openAll()
  await room.ask('one')
  expect(threePlaces()).toEqual(on)
  await room.pc(false)
  expect(threePlaces()).toEqual({strip:[strip],at:{word,dimmed:true},members})
  await room.pc(true)
  await room.answer('done','one')
  await room.pc(false)
  expect(threePlaces()).toEqual({strip:[],at:{word,dimmed:true},members})
 })
 it('still lets the offline bot be picked',async()=>{
  const room=await sharedRoom(side)
  await room.pc(false)
  await type($<HTMLTextAreaElement>('main textarea'),'@Rem')
  await click([...document.querySelectorAll('main [role="option"]')].find(el=>el.textContent?.startsWith('Remote')))
  expect($<HTMLTextAreaElement>('main textarea')!.value).toBe('@Remote ')
 })
 it('says it in Korean',async()=>{
  const room=await sharedRoom(side,'ko')
  await openAll()
  await room.pc(false)
  await room.ask('one')
  expect(threePlaces()).toEqual({strip:[offWords.ko.strip],at:{word:offWords.ko.word,dimmed:true},members:offWords.ko.members})
 })
})
it('Members and the chat call the same bots offline for every kind of room',()=>{
 const bots=[{id:'mine',name:'Mine'},{id:'peer',name:'Remote',owner:owner.id},{id:'other',name:'Other',owner:'seat'}]
 const seen=new Set<string>()
 for(const me of [{id:'host',host:true},{id:'seat'},{id:'p9'}])for(const live of [undefined,true,false])for(const online of [undefined,[],[owner.id],['seat'],[owner.id,'seat']])for(const here of [undefined,new Set(['peer'])]){
  const room={bots,people:[owner,{id:'seat',name:'Seat'}],host:'Host',me,live,online,here,working:[]}
  const roster=buildPeopleRoster({name:'Group',directory:[],instances:[],t:(key:string)=>key,room})
  const members=roster.bots.filter(bot=>bot.unreachablePc!==undefined).map(bot=>bot.id).sort()
  const chat=[...groupJobs.roomAway(room,()=>[])?.ids??[]].sort()
  expect(chat).toEqual(members)
  seen.add(chat.join())
 }
 expect(seen.size).toBeGreaterThan(3)
})
