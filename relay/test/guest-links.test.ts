import { appendFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { encodeFrame, LINK_TAG_TRIES, linkTag, readyMessageSchema, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { GuestLinkStore } from "../src/room-codes.ts";
import { makePc, openControl, startRelay, type Control, type Harness } from "./fixtures.ts";

const guestSite = "https://site.test";
const NAME = "harbor-cafe";

let h: Harness | undefined;
afterEach(async () => {
  Reflect.deleteProperty(TLSSocket.prototype, "remoteAddress");
  await h?.close();
  h = undefined;
});

function lookup(harness: Harness, name: string, tag: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown>; cors?: string }> {
  const host = `relay.${harness.base}`;
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: harness.port, servername: host, ca: harness.ca.certPem, method: "GET", path: `/v1/links/${name}/${tag}`, agent: false, headers: { host, ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text), cors: res.headers["access-control-allow-origin"] }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function announce(ctl: Control, links: GuestLinkName[], id = "l1"): Promise<GuestLinkName[]> {
  ctl.socket.write(encodeFrame({ type: "links", id, links }));
  const reply = await ctl.reader.next();
  if (reply?.type !== "linked" || reply.id !== id) throw new Error(`got ${reply?.type}`);
  return reply.links;
}

const mine = (label: string, name = NAME, turn = 0) => ({ name, tag: linkTag(name, label, turn) });

describe("short guest links at the relay", () => {
  it("offers them only when the site has their page, and an old PC strips the offer", async () => {
    h = await startRelay();
    const plain = await openControl(h, makePc(), { shortLinks: true });
    expect(plain.ready.shortLinks).toBeUndefined();
    expect((await lookup(h, NAME, "k7")).status).toBe(404);
    plain.socket.destroy();
    await h.close();

    h = await startRelay({ guestSite });
    const ctl = await openControl(h, makePc(), { shortLinks: true });
    expect(ctl.ready.shortLinks).toBe(true);
    expect(readyMessageSchema.omit({ shortLinks: true }).parse(ctl.ready)).not.toHaveProperty("shortLinks");
    ctl.socket.destroy();
  });

  it("says nothing of them in the words a PC on 1.0.361 knows, and holds none for it", async () => {
    h = await startRelay({ guestSite });
    const pc = makePc();
    const link = mine(pc.label);
    const ctl = await openControl(h, pc, { shortLinks: true });
    await announce(ctl, [link]);
    const older = await openControl(h, pc, { links: true });
    expect(older.raw).toContain('"type":"ready"');
    expect(older.raw).not.toContain('"links"');
    expect((await lookup(h, link.name, link.tag)).status).toBe(404);
    ctl.socket.destroy();
    older.socket.destroy();
  });

  it("leads to the PC while the link is open, readable from the site only, and never logs a name", async () => {
    h = await startRelay({ guestSite });
    const pc = makePc();
    const ctl = await openControl(h, pc, { shortLinks: true });
    const link = mine(pc.label);
    expect(await announce(ctl, [link])).toEqual([link]);
    expect(await lookup(h, link.name, link.tag)).toEqual({ status: 200, body: { label: pc.label, online: true }, cors: guestSite });
    expect(h.logs.join("\n")).not.toContain(NAME);
    expect(await announce(ctl, [])).toEqual([]);
    expect((await lookup(h, link.name, link.tag)).status).toBe(404);
    ctl.socket.destroy();
  });

  it("says when the PC is not there, and keeps its links for its return", async () => {
    h = await startRelay({ guestSite });
    const pc = makePc();
    const link = mine(pc.label);
    const ctl = await openControl(h, pc, { shortLinks: true });
    await announce(ctl, [link]);
    ctl.socket.destroy();
    await expect.poll(async () => (await lookup(h!, link.name, link.tag)).body).toEqual({ label: pc.label, online: false });
    const again = await openControl(h, pc, { shortLinks: true });
    expect((await lookup(h, link.name, link.tag)).body).toEqual({ label: pc.label, online: true });
    again.socket.destroy();
  });

  it("drops the links of a PC that went back to a Wink without them", async () => {
    h = await startRelay({ guestSite });
    const pc = makePc();
    const link = mine(pc.label);
    const ctl = await openControl(h, pc, { shortLinks: true });
    await announce(ctl, [link]);
    const older = await openControl(h, pc);
    expect((await lookup(h, link.name, link.tag)).status).toBe(404);
    ctl.socket.destroy();
    older.socket.destroy();
  });

  it("keeps two groups of one name apart, on two PCs and on one", async () => {
    h = await startRelay({ guestSite });
    const [one, two] = [makePc(), makePc()];
    const [a, b] = [await openControl(h, one, { shortLinks: true }), await openControl(h, two, { shortLinks: true })];
    const [first, second] = [mine(one.label), mine(two.label, NAME, linkTag(NAME, two.label, 0) === linkTag(NAME, one.label, 0) ? 1 : 0)];
    expect(await announce(a, [first, first])).toEqual([first, first]);
    expect(await announce(b, [second])).toEqual([second]);
    expect((await lookup(h, NAME, first.tag)).body.label).toBe(one.label);
    expect((await lookup(h, NAME, second.tag)).body.label).toBe(two.label);
    a.socket.destroy();
    b.socket.destroy();
  });

  it("never gives an address to another PC, also after its link ended and the relay started again", async () => {
    h = await startRelay({ guestSite });
    const dir = h.dataDir;
    await h.relay.close();
    const one = makePc();
    const tags = (label: string) => Array.from({ length: LINK_TAG_TRIES }, (_, turn) => linkTag(NAME, label, turn));
    let two = makePc();
    while (!tags(two.label).some((tag) => tags(one.label).includes(tag))) two = makePc();
    const link = { name: NAME, tag: tags(two.label).find((tag) => tags(one.label).includes(tag))! };
    let store = await GuestLinkStore.open(dir);
    expect(store.set(one.label, [link])).toEqual([link]);
    expect(store.set(one.label, [])).toEqual([]);
    await store.close();
    store = await GuestLinkStore.open(dir);
    expect(store.lookup(link.name, link.tag)).toBeNull();
    expect(store.set(two.label, [link])).toEqual([]);
    expect(store.set(one.label, [link])).toEqual([link]);
    expect(store.lookup(link.name, link.tag)).toBe(one.label);
    await store.close();
    h = await startRelay({ guestSite, dataDir: dir });
  });

  it("takes no name that borrows trust", async () => {
    h = await startRelay({ guestSite });
    const pc = makePc();
    const ctl = await openControl(h, pc, { shortLinks: true });
    expect(await announce(ctl, [mine(pc.label, "kb-bank"), mine(pc.label, "paypa1-help"), mine(pc.label, "bankside-cafe")])).toEqual([mine(pc.label, "bankside-cafe")]);
    ctl.socket.destroy();
  });

  it("takes no tag that is not the PC's own, and no page of the site", async () => {
    h = await startRelay({ guestSite });
    const [pc, other] = [makePc(), makePc()];
    const ctl = await openControl(h, pc, { shortLinks: true });
    const own = Array.from({ length: LINK_TAG_TRIES }, (_, turn) => linkTag(NAME, pc.label, turn));
    const foreign = Array.from({ length: LINK_TAG_TRIES }, (_, turn) => linkTag(NAME, other.label, turn)).find((tag) => !own.includes(tag))!;
    expect(await announce(ctl, [{ name: NAME, tag: foreign }, mine(pc.label, "download"), mine(pc.label, "a--b")])).toEqual([]);
    expect(await announce(ctl, own.map((tag) => ({ name: NAME, tag })))).toHaveLength(LINK_TAG_TRIES);
    ctl.socket.destroy();
  });

  it("counts wrong lookups per address and never the right ones", async () => {
    h = await startRelay({ guestSite, limits: { linkMissesPerIpPerHour: 3 } });
    const pc = makePc();
    const ctl = await openControl(h, pc, { shortLinks: true });
    const link = mine(pc.label);
    await announce(ctl, [link]);
    for (let i = 0; i < 10; i++) expect((await lookup(h, link.name, link.tag)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await lookup(h, "kb-bank", "k7")).status).toBe(404);
    expect(await lookup(h, link.name, link.tag)).toEqual({ status: 429, body: { error: "rate-limited" }, cors: guestSite });
    ctl.socket.destroy();
  });

  it("counts the wrong lookups of a whole IPv6 /48 together, and nobody else's with them", async () => {
    h = await startRelay({ guestSite, limits: { linkMissesPerIpPerHour: 3 } });
    const pc = makePc();
    const ctl = await openControl(h, pc, { shortLinks: true });
    const link = mine(pc.label);
    await announce(ctl, [link]);
    const from = async (address: string, tag = "k7", name = "kb-bank") => {
      Object.defineProperty(TLSSocket.prototype, "remoteAddress", { configurable: true, value: address });
      return (await lookup(h!, name, tag)).status;
    };
    const right = (address: string) => from(address, link.tag, link.name);
    for (let i = 0; i < 5; i++) expect(await right(`2001:db8:1:${i}::1`)).toBe(200);
    const tries = [];
    for (let i = 0; i < 4; i++) tries.push(await from(`2001:db8:1:${i}::1`));
    expect(tries).toEqual([404, 404, 404, 429]);
    expect(await right("2001:db8:2::1")).toBe(200);
    for (let i = 0; i < 3; i++) await from("203.0.113.7");
    expect([await right("203.0.113.7"), await right("::ffff:203.0.113.7"), await right("203.0.113.8")]).toEqual([429, 429, 200]);
    ctl.socket.destroy();
  });

  it("switches one link off by hand, whatever the PC says, and on again", async () => {
    h = await startRelay({ guestSite, linksOffPollMs: 20 });
    const pc = makePc();
    const [bank, cafe] = [mine(pc.label, "bankside"), mine(pc.label)];
    const ctl = await openControl(h, pc, { shortLinks: true });
    await announce(ctl, [bank, cafe]);
    const file = join(h.dataDir, "links-off");
    await appendFile(file, `\n${bank.name} ${bank.tag}m2qx9p  # reported Dec 27\n`);
    const status = async (link: GuestLinkName) => (await lookup(h!, link.name, link.tag)).status;
    await expect.poll(() => status(bank)).toBe(410);
    await announce(ctl, [bank, cafe]);
    expect([await status(bank), await status(cafe)]).toEqual([410, 200]);
    await writeFile(file, "");
    await expect.poll(() => status(bank)).toBe(200);
    ctl.socket.destroy();
  });

  it("counts a try on a link switched off like a wrong one", async () => {
    h = await startRelay({ guestSite, limits: { linkMissesPerIpPerHour: 3 } });
    await writeFile(join(h.dataDir, "links-off"), `${NAME} k7\n`);
    await h.relay.reloadRevocations();
    const tries = [];
    for (let i = 0; i < 4; i++) tries.push((await lookup(h, NAME, "k7")).status);
    expect(tries).toEqual([410, 410, 410, 429]);
  });

  it("leads nowhere once the PC is revoked", async () => {
    const pc = makePc();
    const link = mine(pc.label);
    h = await startRelay({ guestSite });
    const revokedLabelsFile = join(h.dataDir, "revoked");
    await writeFile(revokedLabelsFile, "");
    const dir = h.dataDir;
    await h.relay.close();
    const store = await GuestLinkStore.open(dir);
    expect(store.set(pc.label, [link])).toEqual([link]);
    await store.close();
    h = await startRelay({ guestSite, dataDir: dir, revokedLabelsFile });
    expect((await lookup(h, link.name, link.tag)).body).toEqual({ label: pc.label, online: false });
    await writeFile(revokedLabelsFile, pc.label);
    await h.relay.reloadRevocations();
    expect((await lookup(h, link.name, link.tag)).status).toBe(404);
  });
});
