import "reflect-metadata";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { request } from "node:https";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gateway } from "../src/gateway/index.ts";
import { requestPeerHttps } from "../src/peer/https.ts";
import { initializePeerIdentity } from "../src/identity/peer-tls.ts";
import type { PeerDescriptor, PeerHello, PeerProtocol } from "../src/peer/protocol.ts";
import { startHost } from "../src/runtime/index.ts";
import { getHostMeta } from "../src/store/host-meta.ts";
import { issueTestDevice } from "./identity-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function host(name: string, peerProtocol?: PeerProtocol) {
  const dir = mkdtempSync(join(tmpdir(), "cattt-peer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return launch(dir, name, peerProtocol);
}

async function launch(dir: string, name: string, peerProtocol?: PeerProtocol) {
  const gateway = new Gateway({
    lanPort: 0,
    tls: { ips: () => [], hostname: name },
    peerPort: 0,
    peerHostname: "::",
    peerProtocol,
    peerHandlers: {
      changes: (request, actor) => Response.json({ ...actor, range: request.headers.get("range") }),
      inbox: async (request, actor) => Response.json({ ...actor, payload: await request.json() }),
    },
  });
  const ctx = await startHost({ dataDir: dir, port: 0, householdName: name }, [gateway]);
  cleanups.push(ctx.stop);
  const token = readFileSync(join(dir, "host-admin.token"), "utf8");
  const admin = (path: string, method = "GET", body?: unknown, bearer = token) =>
    fetch(`http://127.0.0.1:${gateway.port}/host${path}`, {
      method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const descriptor = async (): Promise<PeerDescriptor> => {
    const response = await admin("/peer-identity");
    expect(response.status).toBe(200);
    return response.json();
  };
  return { ctx, gateway, admin, descriptor, dir, token };
}

type TestHost = Awaited<ReturnType<typeof host>>;

function approved(identity: PeerDescriptor) {
  return { identity, confirmed_fingerprint: identity.fingerprint };
}

async function pair(authority: TestHost, joining: TestHost) {
  const a = await authority.descriptor();
  const b = await joining.descriptor();
  expect(a.host_id).not.toBe(b.host_id);
  expect(a.household_id).not.toBe(b.household_id);
  expect(a.fingerprint).not.toBe(b.fingerprint);
  const permit = await authority.admin(`/peers/${b.host_id}`, "PUT", { ...approved(b), allow_join: true });
  expect(permit.status, await permit.text()).toBe(200);
  const claimed = { host_id: b.host_id, household_id: a.household_id, protocol_version: b.protocol_version, fingerprint: b.fingerprint };
  expect((await rawPeer(a, "/peer/hello", {
    ...credential(joining), method: "POST", body: claimed,
  })).status).toBe(403);
  expect((await rawPeer(a, "/peer/changes", {
    ...credential(joining), headers: { "x-cattt-peer-version": String(b.protocol_version) },
  })).status).toBe(403);
  const connect = await joining.admin("/peers/connect", "POST", { ...approved(a), join_household: true });
  expect(connect.status, await connect.text()).toBe(200);
  return { a, b };
}

function rawPeer(
  endpoint: PeerDescriptor,
  path: string,
  options: { method?: string; body?: PeerHello; headers?: Record<string, string>; key?: string; cert?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: endpoint.address.host, port: endpoint.address.port, path, method: options.method ?? "GET",
      ca: endpoint.ca_certificate, servername: `${endpoint.host_id}.peer.cattt`,
      key: options.key, cert: options.cert, rejectUnauthorized: true, agent: false,
      signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json", ...options.headers },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8").on("data", (part: string) => { body += part; });
      response.on("end", () => resolve({ status: response.statusCode!, body }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

function credential(host: TestHost) {
  return JSON.parse(readFileSync(join(host.dir, "peer-tls", "identity.json"), "utf8")) as { key: string; cert: string };
}

test("两个独立宿主由两端管理员确认，mTLS 固定叶证书，存储和撤销跨重启", async () => {
  const aHost = await host("甲");
  const bHost = await host("乙");
  const phone = issueTestDevice(aHost.ctx);
  const { a, b } = await pair(aHost, bHost);
  expect(bHost.ctx.householdId).toBe(a.household_id);
  expect((await bHost.descriptor()).household_id).toBe(a.household_id);
  expect(getHostMeta(bHost.ctx.store.db, "host_id")).toBe(b.host_id);
  expect((await bHost.admin("/members", "POST", { display_name: "伪造首成员" })).status).toBe(409);
  const read = await bHost.gateway.peerTransport!.request(a.host_id, "changes", { headers: { range: "bytes=0-99" } });
  expect(await read.json()).toEqual({
    hostId: b.host_id, householdId: a.household_id, fingerprint: b.fingerprint,
    protocolVersion: a.protocol_version, access: "read_write", range: "bytes=0-99",
  });
  const write = await aHost.gateway.peerTransport!.request(b.host_id, "inbox", { body: '{"id":1}' });
  expect(await write.json()).toMatchObject({ hostId: a.host_id, payload: { id: 1 } });
  const local = await initializePeerIdentity(bHost.dir, bHost.ctx.clock, b.host_id);
  await expect(requestPeerHttps(local.current(), {
    hostId: a.host_id, addressHost: a.address.host, addressPort: a.address.port,
    caCertificate: a.ca_certificate, fingerprint: b.fingerprint,
  }, "GET", "/peer/changes")).rejects.toThrow("指纹");
  const phoneResponse = await fetch(`https://127.0.0.1:${aHost.gateway.lanPort}/peer/changes`, {
    headers: { authorization: `Bearer ${phone.token}` },
    tls: { ca: readFileSync(join(aHost.dir, "tls/ca.crt"), "utf8") },
  });
  expect(phoneResponse.status).toBe(404);
  await expect(rawPeer(a, "/peer/changes", {
    headers: { authorization: `Bearer ${phone.token}`, "x-cattt-peer-fingerprint": b.fingerprint },
  })).rejects.toThrow();
  expect((await rawPeer(a, "/v2/me", { ...credential(bHost) })).status).toBe(404);
  expect((await rawPeer(a, "/host/peers", { ...credential(bHost), headers: { authorization: `Bearer ${aHost.token}` } })).status).toBe(404);
  const wrongClaims = {
    host_id: a.host_id, household_id: a.household_id, protocol_version: 1, fingerprint: b.fingerprint,
  };
  expect((await rawPeer(a, "/peer/hello", { ...credential(bHost), body: wrongClaims, method: "POST" })).status).toBe(403);
  expect((await rawPeer(a, "/peer/hello", {
    ...credential(bHost), method: "POST", body: { ...wrongClaims, host_id: b.host_id, household_id: b.household_id },
  })).status).toBe(403);
  expect((await rawPeer(a, "/peer/hello", {
    ...credential(bHost), method: "POST", body: { ...wrongClaims, host_id: b.host_id, fingerprint: a.fingerprint },
  })).status).toBe(403);
  expect((await aHost.admin(`/peers/${b.host_id}`, "DELETE")).status).toBe(200);
  await expect(rawPeer(a, "/peer/changes", { ...credential(bHost) })).rejects.toThrow();
  await expect(aHost.gateway.peerTransport!.request(b.host_id, "changes")).rejects.toThrow();
  await aHost.ctx.stop();
  const rerun = await launch(aHost.dir, "甲");
  const next = await rerun.descriptor();
  expect(next.fingerprint).toBe(a.fingerprint);
  expect((await (await rerun.admin("/peers")).json()).peers).toEqual([
    expect.objectContaining({ host_id: b.host_id, status: "revoked" }),
  ]);
  await expect(rawPeer(next, "/peer/changes", { ...credential(bHost) })).rejects.toThrow();
});

test("陌生宿主、未经确认的指纹与非空家庭无法加入", async () => {
  const aHost = await host("甲");
  const bHost = await host("乙");
  const a = await aHost.descriptor();
  const b = await bHost.descriptor();
  const path = `/peers/${b.host_id}`;
  expect((await aHost.admin(path, "PUT", approved(b), "bogus")).status).toBe(401);
  expect((await aHost.admin(path, "PUT", { ...approved(b), allow_join: true, confirmed_fingerprint: a.fingerprint })).status).toBe(400);
  expect((await aHost.admin(path, "PUT", { ...approved(b), allow_join: true, identity: { ...b, ca_certificate: b.certificate } })).status).toBe(400);
  expect((await aHost.admin(path, "PUT", approved(b))).status).toBe(409);
  const connect = { ...approved(a), join_household: true };
  expect((await bHost.admin("/peers/connect", "POST", connect)).status).toBe(502);
  expect(bHost.ctx.householdId).toBe(b.household_id);
  expect((await aHost.admin(path, "PUT", { ...approved(b), allow_join: true })).status).toBe(200);
  issueTestDevice(bHost.ctx);
  expect((await bHost.admin("/peers/connect", "POST", connect)).status).toBe(409);
  expect(bHost.ctx.householdId).toBe(b.household_id);
});

test("只用八位码完成双宿主认证和入组，同码无法替换为另一台 Mac", async () => {
  const a = await host("甲");
  const b = await host("乙");
  const c = await host("丙");
  const before = await b.descriptor();
  const authority = await a.descriptor();
  const offerPath = "/mac-pairing/offer";
  const connectPath = "/mac-pairing/connect";
  const phone = issueTestDevice(a.ctx);
  const endpoint = { host: "127.0.0.1", port: a.gateway.lanPort };

  const offer = await a.admin(offerPath, "POST");
  expect(offer.status, await offer.clone().text()).toBe(200);
  const { code, offer: offerId } = await offer.json() as { code: string; offer: string };
  const wrongCode = `AAAA-${code.slice(-4) === "AAAA" ? "BBBB" : "AAAA"}`;
  expect((await b.admin(connectPath, "POST", { ...endpoint, code: wrongCode })).status).toBe(401);
  expect((await b.descriptor()).household_id).toBe(before.household_id);
  expect((await (await a.admin("/peers")).json()).peers).toEqual([]);

  const connect = (host: TestHost) => host.admin(connectPath, "POST", { ...endpoint, code });
  const results = await Promise.all([connect(b), connect(c)]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 401]);
  const winner = results[0]!.ok ? b : c;
  const other = winner === b ? c : b;
  const joined = await winner.descriptor();
  expect(joined.household_id).toBe(authority.household_id);
  if (winner === b) expect(joined.host_id).toBe(before.host_id);
  for (const [host, peerID] of [[a, joined.host_id], [winner, authority.host_id]] as const) {
    expect((await (await host.admin("/peers")).json()).peers).toEqual([
      expect.objectContaining({ host_id: peerID, status: "paired", access: "read_write" }),
    ]);
  }
  expect((await connect(other)).status).toBe(401);
  let members = [];
  for (let attempt = 0; attempt < 50 && members.length === 0; attempt++) {
    members = (await (await winner.admin("/members")).json()).members;
    if (members.length === 0) await Bun.sleep(50);
  }
  expect(members).toEqual([expect.objectContaining({ home_host_id: authority.host_id })]);
  expect((await winner.admin("/invites", "POST", { display_name: "第二位成员" })).status).toBe(200);
  const cancel = await a.admin(offerPath, "POST");
  const replacement = await cancel.json() as { code: string; offer: string };
  await a.admin(`${offerPath}/${offerId}`, "DELETE");
  expect((await a.admin(`${offerPath}/${replacement.offer}`, "DELETE")).status).toBe(200);
  expect((await other.admin(connectPath, "POST", { ...endpoint, code: replacement.code })).status).toBe(401);
  const phoneStillPaired = await fetch(`https://127.0.0.1:${a.gateway.lanPort}/v2/me`, {
    headers: { authorization: `Bearer ${phone.token}` },
    tls: { ca: readFileSync(join(a.dir, "tls/ca.crt"), "utf8") },
  });
  expect(phoneStillPaired.status).toBe(200);

  issueTestDevice(other.ctx);
  const next = await (await a.admin(offerPath, "POST")).json() as { code: string };
  const cannotJoin = await other.admin(connectPath, "POST", { ...endpoint, code: next.code });
  expect(cannotJoin.status, await cannotJoin.clone().text()).toBe(409);
  expect((await (await a.admin("/peers")).json()).peers).toHaveLength(1);
});

test("暂停拉取只阻断本机复制请求，不阻断对端拉取或行为投递", async () => {
  const aHost = await host("甲");
  const bHost = await host("乙");
  const { a, b } = await pair(aHost, bHost);
  const fromA = aHost.gateway.peerTransport!;
  const fromB = bHost.gateway.peerTransport!;
  const snapshot = { query: { op: "snapshot", protocol_version: "1" } };
  const setPaused = (paused: boolean) => bHost.admin(`/peers/${a.host_id}/sync`, "PUT", { paused });

  const paused = await setPaused(true);
  expect(paused.status).toBe(200);
  expect(await paused.json()).toMatchObject({ peer: { status: "paired", sync: { status: "paused", paused: true } } });
  await expect(fromB.request(a.host_id, "typedChanges", snapshot)).rejects.toThrow();

  const pull = await fromA.request(b.host_id, "typedChanges", snapshot);
  expect(pull.status).toBe(200);
  expect(await pull.json()).toMatchObject({ source: { sourceHostId: b.host_id } });
  const behavior = await fromB.request(a.host_id, "inbox", { body: '{"id":1}' });
  expect(behavior.status).toBe(200);
  expect(await behavior.json()).toMatchObject({ hostId: b.host_id, payload: { id: 1 } });

  const resumed = await setPaused(false);
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toMatchObject({ peer: { sync: { paused: false } } });
  const resumedPull = await fromB.request(a.host_id, "typedChanges", snapshot);
  expect(resumedPull.status).toBe(200);
  expect(await resumedPull.json()).toMatchObject({ source: { sourceHostId: a.host_id } });
});

test("未知版本拒绝，明确兼容的不同版本只能读同步资源", async () => {
  const aHost = await host("甲", { version: 1, readOnlyVersions: [2] });
  const bHost = await host("乙", { version: 1, readOnlyVersions: [2] });
  const { a, b } = await pair(aHost, bHost);
  await bHost.ctx.stop();
  const upgraded = await launch(bHost.dir, "乙", { version: 2, readOnlyVersions: [1] });
  const nextB = await upgraded.descriptor();
  // Update the address without yet confirming the new version.
  expect((await aHost.admin(`/peers/${b.host_id}`, "PUT", approved(nextB))).status).toBe(200);
  await expect(aHost.gateway.peerTransport!.request(b.host_id, "changes")).rejects.toThrow("Peer");
  expect((await aHost.admin(`/peers/${b.host_id}`, "PUT", approved(nextB))).status).toBe(200);
  expect((await upgraded.admin("/peers/connect", "POST", approved(a))).status).toBe(200);
  const read = await upgraded.gateway.peerTransport!.request(a.host_id, "changes");
  expect(await read.json()).toMatchObject({ protocolVersion: 2, access: "read_only" });
  const typed = await upgraded.gateway.peerTransport!.request(a.host_id, "typedChanges", {
    query: { op: "snapshot", protocol_version: "1" },
  });
  expect(typed.status).toBe(200);
  expect(await typed.json()).toMatchObject({
    protocol_version: 1, source: { sourceHostId: a.host_id, householdId: a.household_id },
  });
  await expect(upgraded.gateway.peerTransport!.request(a.host_id, "inbox")).rejects.toThrow();
  await expect(upgraded.gateway.peerTransport!.request(a.host_id, "lease")).rejects.toThrow();
  expect((await rawPeer(a, "/peer/inbox", {
    ...credential(upgraded), method: "POST", headers: { "x-cattt-peer-version": "2" },
  })).status).toBe(403);
  expect((await rawPeer(a, "/peer/changes", {
    ...credential(upgraded), headers: { "x-cattt-peer-version": "99" },
  })).status).toBe(409);
  const hello = { host_id: b.host_id, household_id: a.household_id, protocol_version: 99, fingerprint: b.fingerprint };
  expect((await rawPeer(a, "/peer/hello", { ...credential(upgraded), method: "POST", body: hello })).status).toBe(409);
});


test("本机证书轮换后双方须重新确认，旧指纹无法继续访问", async () => {
  const aHost = await host("甲");
  const bHost = await host("乙");
  const { a, b } = await pair(aHost, bHost);
  const oldB = credential(bHost);
  const rotate = await bHost.admin("/peer-identity/rotate", "POST");
  expect(rotate.status).toBe(200);
  const nextB: PeerDescriptor = await rotate.json();
  expect(nextB.fingerprint).not.toBe(b.fingerprint);
  expect(nextB.host_id).toBe(b.host_id);
  expect(nextB.household_id).toBe(a.household_id);
  expect((await (await bHost.admin("/peers")).json()).peers[0]).toMatchObject({ status: "approved", access: null });
  await expect(bHost.gateway.peerTransport!.request(a.host_id, "changes")).rejects.toThrow();
  await expect(aHost.gateway.peerTransport!.request(b.host_id, "changes")).rejects.toThrow();
  expect((await aHost.admin(`/peers/${b.host_id}`, "PUT", approved(nextB))).status).toBe(200);
  expect((await bHost.admin("/peers/connect", "POST", approved(a))).status).toBe(200);
  await expect(rawPeer(a, "/peer/changes", oldB)).rejects.toThrow();
  expect((await bHost.gateway.peerTransport!.request(a.host_id, "changes")).ok).toBe(true);
});

test("多个发现会话与多地址仅用匹配码入组，可信地址更新拒绝伪装与撤销对端", async () => {
  const a = await host("甲");
  const b = await host("乙");
  const c = await host("丙");
  issueTestDevice(a.ctx);
  issueTestDevice(c.ctx);
  const aOffer = await (await a.admin("/mac-pairing/offer", "POST")).json();
  const cOffer = await (await c.admin("/mac-pairing/offer", "POST")).json();
  const response = await b.admin("/mac-pairing/connect", "POST", {
    code: ` ${aOffer.code.toLowerCase().replace("-", " - ")} `,
    candidates: [
      { id: cOffer.offer, addresses: [{ host: "127.0.0.1", port: c.gateway.lanPort }] },
      { id: aOffer.offer, addresses: [{ host: "127.0.0.1", port: 1 }, { host: "::1", port: a.gateway.lanPort }] },
    ],
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect((await (await c.admin("/peers")).json()).peers).toHaveLength(0);
  const aID = await a.descriptor();
  const cID = await c.descriptor();
  const path = `/peers/${aID.host_id}/address`;
  expect((await b.admin(path, "POST", cID.address)).status).toBe(502);
  expect((await b.admin(path, "POST", aID.address)).status).toBe(200);
  expect((await (await b.admin("/peers")).json()).peers[0].address).toEqual(aID.address);
  await b.admin(`/peers/${aID.host_id}`, "DELETE");
  expect((await b.admin(path, "POST", aID.address)).status).toBe(404);
});

test("认证完成的恢复记录跨双方重启重放，重复回复只保留一份家庭和信任", async () => {
  const a = await host("甲");
  const b = await host("乙");
  issueTestDevice(a.ctx);
  const pristine = b.ctx.store.raw.serialize();
  const original = await b.descriptor();
  const originalAuthority = await a.descriptor();
  // Capture the real encrypted journal immediately before /finish is sent.
  b.ctx.store.raw.exec(`CREATE TABLE recovery_capture (value TEXT);
    CREATE TRIGGER capture_pairing BEFORE INSERT ON host_meta
    WHEN NEW.key = 'mac_pairing_recovery' AND NEW.value != ''
    BEGIN INSERT INTO recovery_capture VALUES (NEW.value); END;`);
  const offer = await (await a.admin("/mac-pairing/offer", "POST")).json();
  expect((await b.admin("/mac-pairing/connect", "POST", {
    code: offer.code, host: "127.0.0.1", port: a.gateway.lanPort,
  })).status).toBe(200);
  const saved = b.ctx.store.raw.query("SELECT value FROM recovery_capture LIMIT 1").get() as { value: string };
  expect(saved.value).toBeTruthy();
  expect(saved.value).not.toContain(offer.code);
  b.ctx.store.raw.query("UPDATE host_meta SET value = ? WHERE key = 'mac_pairing_recovery'").run(saved.value);
  const before = await b.descriptor();
  const oldLanPort = a.gateway.lanPort!;
  // Restore the issuer to its durable state immediately after approval, before /peer/hello.
  a.ctx.store.raw.query("UPDATE peers SET confirmed_at = NULL, confirmed_local_fingerprint = NULL, join_prepared_at = NULL, join_from_household_id = ? WHERE host_id = ?")
    .run(original.household_id, original.host_id);
  await a.ctx.stop();
  await b.ctx.stop();
  // Relaunch the issuer on the recorded bootstrap port to simulate a lost /finish response.
  const gateway = new Gateway({ lanPort: oldLanPort, peerPort: originalAuthority.address.port, peerHostname: "::" });
  const ctx = await startHost({ dataDir: a.dir, port: 0 }, [gateway]);
  cleanups.push(ctx.stop);
  // Recreate a crash before B receives /finish, retaining only its encrypted journal.
  const restoredDir = mkdtempSync(join(tmpdir(), "cattt-pairing-recovery-"));
  cleanups.push(() => rmSync(restoredDir, { recursive: true, force: true }));
  cpSync(b.dir, restoredDir, { recursive: true });
  rmSync(join(restoredDir, "cattt.db-wal"), { force: true });
  rmSync(join(restoredDir, "cattt.db-shm"), { force: true });
  writeFileSync(join(restoredDir, "cattt.db"), pristine);
  const restored = new Database(join(restoredDir, "cattt.db"));
  restored.query("INSERT INTO host_meta (key, value) VALUES ('mac_pairing_recovery', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(saved.value);
  restored.close();
  const restarted = await launch(restoredDir, "乙");
  expect((await restarted.descriptor()).household_id).toBe(original.household_id);
  expect((await restarted.admin("/mac-pairing/resume", "POST")).status).toBe(200);
  expect((await restarted.admin("/mac-pairing/resume", "POST")).status).toBe(404);
  expect((await restarted.descriptor()).household_id).toBe(before.household_id);
  expect((await (await restarted.admin("/peers")).json()).peers).toHaveLength(1);
  expect(getHostMeta(ctx.store.db, "mac_pairing_completed")).toBeTruthy();
  const fresh = await fetch(`http://127.0.0.1:${gateway.port}/host/peer-identity`, {
    headers: { authorization: `Bearer ${a.token}` },
  }).then(r => r.json()) as PeerDescriptor;
  expect((await restarted.admin(`/peers/${fresh.host_id}/address`, "POST", fresh.address)).status).toBe(200);
  expect((await (await restarted.admin("/peers")).json()).peers[0].status).toBe("paired");
});
