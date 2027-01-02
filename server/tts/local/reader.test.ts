import { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import { reader } from "./reader.ts";
import { phrases } from "./text.ts";

it("finishes only the current piece and reuses the awake worker",async()=>{
  const worker = new ChildProcess();
  Object.defineProperty(worker,"connected",{value:true});
  worker.send=vi.fn(()=>true);
  vi.spyOn(worker,"kill").mockReturnValue(true);
  const launch=vi.fn(async()=>worker);
  const make=reader("test",4,launch);
  const old=new AbortController();
  const first=vi.fn(), second=vi.fn();
  const previous=make(phrases("First. Second."),first,old.signal);
  await vi.waitFor(()=>expect(worker.send).toHaveBeenCalledTimes(1));
  old.abort();
  const next=make(phrases("New."),second,new AbortController().signal);
  worker.emit("message",{total:4,bytes:Buffer.from("ab")});
  await previous;
  await vi.waitFor(()=>expect(worker.send).toHaveBeenLastCalledWith(phrases("New.")));
  worker.emit("message",{total:2,bytes:Buffer.from("cd"),done:true});
  await next;
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenLastCalledWith({bytes:Buffer.from("cd")});
  expect(worker.send).not.toHaveBeenCalledWith("next");
  expect(worker.kill).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(1);
});
