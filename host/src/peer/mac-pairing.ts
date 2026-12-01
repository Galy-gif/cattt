import { client, ready, server } from "@serenity-kit/opaque";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:https";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { CODE_MAX_FAILURES, generateCode, normalizeCode } from "../store/codes.ts";
import { isPeerAddress, peerDescriptor, type PeerDescriptor } from "./protocol.ts";

const ttl = 10 * 60_000;
const handshakeTtl = 60_000;
const keyStretching = "memory-constrained";
const wire = z.string().min(1).max(1024).regex(/^[A-Za-z0-9+/_=-]+$/);
const sealed = z.string().min(38).max(26_000).regex(/^[A-Za-z0-9_-]+$/);
const begin = z.strictObject({ login: wire, request: z.uuid().optional() });
const challenge = z.strictObject({ offer: z.uuid(), attempt: z.uuid(), login: wire });
const finish = z.strictObject({ attempt: z.uuid(), login: wire, descriptor: sealed });
const addressInput = z.strictObject({
  host: z.string().refine(isPeerAddress), port: z.number().int().min(1).max(65535),
});
const candidateInput = z.strictObject({ id: z.string().max(128), addresses: z.array(addressInput).min(1).max(16) });
const normalizedCode = (code: string) => normalizeCode(code.replace(/\s/g, ""));
const connectInput = z.union([
  z.strictObject({ code: z.string().max(64).refine((s) => !!normalizedCode(s)), candidates: z.array(candidateInput).min(1).max(8) }),
  addressInput.extend({ code: z.string().max(64).refine((s) => !!normalizedCode(s)) }),
]);
type Address = z.infer<typeof addressInput>;
type Recovery = {
  expires: number; address: Address; sessionKey: string;
  payload: z.infer<typeof finish>; remote?: PeerDescriptor;
};
type Completed = { input: z.infer<typeof finish>; descriptor: string; expires: number; hostId: string };

// Node's HTTPS API accepts scoped IPv6 addresses without encoding them into a URL.
function post(address: Address, path: string, payload: unknown): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: address.host, port: address.port, path: `/mac-pairing/${path}`,
      method: "POST", rejectUnauthorized: false, agent: false,
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(2500),
    }, (incoming) => {
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 32_768) incoming.destroy(new Error("配对响应过大"));
        else chunks.push(chunk);
      });
      incoming.on("error", reject);
      incoming.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode! })));
    });
    outgoing.on("error", reject);
    outgoing.end(JSON.stringify(payload));
  });
}

type Attempt = { state: string; expires: number; address: string; request?: string; login: string; response: string };
type Offer = {
  id: string; expires: number; setup: string; record: string; remaining: number;
  attempts: Map<string, Attempt>;
  completed?: Completed;
};

const error = (code: string, status: number) => Response.json({ error: { code } }, { status });
const invalidCode = () => error("mac_pairing_code_invalid", 401);
const identifiers = (offer: string) => ({ client: "cattt-mac-join-v1", server: `cattt-mac-offer-v1:${offer}` });

function descriptorKey(key: string, attempt: string, from: "joining" | "creating") {
  return new Uint8Array(hkdfSync("sha256", Buffer.from(key, "base64"), attempt, `cattt-mac-descriptor-v1:${from}`, 32));
}

function encrypt(key: string, attempt: string, from: "joining" | "creating", descriptor: PeerDescriptor) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", descriptorKey(key, attempt, from), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(descriptor), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

function decrypt(key: string, attempt: string, from: "joining" | "creating", descriptor: string) {
  const body = Buffer.from(descriptor, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", descriptorKey(key, attempt, from), body.subarray(0, 12));
  decipher.setAuthTag(body.subarray(12, 28));
  const text = Buffer.concat([decipher.update(body.subarray(28)), decipher.final()]).toString("utf8");
  return peerDescriptor.parse(JSON.parse(text));
}

export function macPairing(options: {
  now(): number;
  lanPort(): number | undefined;
  lanHosts(): string[];
  descriptor(): PeerDescriptor;
  canIssue(): boolean;
  prepareJoin(): void;
  validateJoin(remote: PeerDescriptor): Response | undefined;
  connect(remote: PeerDescriptor): Promise<Response>;
  readRecovery(): Recovery | undefined;
  saveRecovery(value: Recovery | undefined): void;
  completed(): Completed | undefined;
  complete(remote: PeerDescriptor, value: Completed): Response;
  isApproved(hostId: string): boolean;
}) {
  const admin = new Hono();
  const lan = new Hono<{ Bindings: { address?: string } }>();
  let offer: Offer | undefined;
  let connecting = false;
  const activeOffer = () => {
    if (offer && offer.expires <= options.now()) offer = undefined;
    return offer;
  };

  admin.post("/offer", async () => {
    const port = options.lanPort();
    if (!port || !options.canIssue()) return error("mac_pairing_unavailable", 409);
    await ready;
    const { code } = generateCode(() => false);
    const password = normalizeCode(code)!;
    const id = randomUUID();
    const setup = server.createSetup();
    const { registrationRequest, clientRegistrationState } = client.startRegistration({ password });
    const { registrationResponse } = server.createRegistrationResponse({
      serverSetup: setup, userIdentifier: id, registrationRequest,
    });
    const { registrationRecord: record } = client.finishRegistration({
      password, registrationResponse, clientRegistrationState, identifiers: identifiers(id), keyStretching,
    });
    const expires = options.now() + ttl;
    offer = { id, expires, setup, record, remaining: CODE_MAX_FAILURES, attempts: new Map() };
    const hosts = options.lanHosts().filter(isPeerAddress);
    return Response.json({ code, port, offer: id, expires_at: expires, hosts: hosts.slice(0, 8) });
  });

  admin.delete("/offer/:id", (c) => {
    if (offer?.id === c.req.param("id")) offer = undefined;
    return c.json({ ok: true });
  });

  lan.use("/mac-pairing/*", bodyLimit({ maxSize: 28 * 1024, onError: () => error("payload_too_large", 413) }));
  lan.post("/mac-pairing/start", async (c) => {
    const input = begin.safeParse(await c.req.json().catch(() => null));
    const current = activeOffer();
    const address = c.env.address;
    if (!input.success || !address || !isPeerAddress(address)) return error("invalid_request", 400);
    if (!current || current.completed) return invalidCode();
    for (const [id, attempt] of current.attempts) {
      if (attempt.expires <= options.now()) current.attempts.delete(id);
      else if (input.data.request && attempt.request === input.data.request && attempt.login === input.data.login) {
        return c.json({ offer: current.id, attempt: id, login: attempt.response });
      }
    }
    if (current.remaining <= 0) return invalidCode();
    current.remaining--;
    try {
      const { loginResponse, serverLoginState } = server.startLogin({
        serverSetup: current.setup, registrationRecord: current.record, userIdentifier: current.id,
        startLoginRequest: input.data.login, identifiers: identifiers(current.id),
      });
      const attempt = randomUUID();
      current.attempts.set(attempt, { state: serverLoginState, expires: options.now() + handshakeTtl, address, request: input.data.request, login: input.data.login, response: loginResponse });
      return c.json({ offer: current.id, attempt, login: loginResponse });
    } catch {
      return invalidCode();
    }
  });

  lan.post("/mac-pairing/finish", async (c) => {
    const input = finish.safeParse(await c.req.json().catch(() => null));
    const current = activeOffer();
    const address = c.env.address;
    if (!input.success || !address) return invalidCode();
    const data = input.data;
    const completed = current?.completed ?? options.completed();
    if (completed) {
      if (completed.expires > options.now() && options.isApproved(completed.hostId) &&
          completed.input.attempt === data.attempt && completed.input.login === data.login &&
          completed.input.descriptor === data.descriptor) {
        return c.json({ descriptor: completed.descriptor });
      }
      return invalidCode();
    }
    if (!current) return invalidCode();
    const pending = current.attempts.get(data.attempt);
    if (!pending || pending.expires <= options.now()) return invalidCode();
    current.attempts.delete(data.attempt);
    try {
      const { sessionKey } = server.finishLogin({
        serverLoginState: pending.state, finishLoginRequest: data.login, identifiers: identifiers(current.id),
      });
      const remote = decrypt(sessionKey, data.attempt, "joining", data.descriptor);
      const local = options.descriptor();
      if (local.protocol_version !== remote.protocol_version) return error("peer_protocol_unsupported", 409);
      if (!options.canIssue()) return error("mac_pairing_unavailable", 409);
      const descriptor = encrypt(sessionKey, data.attempt, "creating", local);
      const completion = { input: data, descriptor, expires: options.now() + ttl, hostId: remote.host_id };
      const approved = options.complete({ ...remote, address: { ...remote.address, host: address } }, completion);
      if (!approved.ok) return approved;
      current.attempts.clear();
      current.completed = completion;
      return c.json({ descriptor });
    } catch {
      return invalidCode();
    }
  });

  async function resume(): Promise<Response> {
    const saved = options.readRecovery();
    if (!saved || saved.expires <= options.now()) {
      options.saveRecovery(undefined);
      return error("mac_pairing_no_recovery", 404);
    }
    try {
      if (!saved.remote) {
        const finished = await post(saved.address, "finish", saved.payload);
        if (finished.status === 401 || finished.status === 409) {
          options.saveRecovery(undefined);
          return finished.status === 401 ? invalidCode() : error("peer_protocol_unsupported", 409);
        }
        if (!finished.ok) return error("mac_pairing_recovery_pending", 503);
        const envelope = z.strictObject({ descriptor: sealed }).parse(await finished.json());
        saved.remote = decrypt(saved.sessionKey, saved.payload.attempt, "creating", envelope.descriptor);
        saved.remote.address.host = saved.address.host;
        const invalid = options.validateJoin(saved.remote);
        if (invalid) return invalid;
        options.saveRecovery(saved);
      }
      const invalid = options.validateJoin(saved.remote);
      if (invalid) { options.saveRecovery(undefined); return invalid; }
      const result = await options.connect(saved.remote);
      if (result.ok) options.saveRecovery(undefined);
      return result;
    } catch { return error("mac_pairing_recovery_pending", 503); }
  }
  admin.get("/recovery", (c) => {
    const saved = options.readRecovery();
    return c.json({ pending: !!saved && saved.expires > options.now() });
  });
  admin.post("/resume", async () => {
    if (connecting) return error("mac_pairing_busy", 409);
    connecting = true;
    try { return await resume(); } finally { connecting = false; }
  });
  admin.post("/connect", bodyLimit({ maxSize: 16_384 }), async (c) => {
    const parsed = connectInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return error("invalid_request", 400);
    if (connecting) return error("mac_pairing_busy", 409);
    const saved = options.readRecovery();
    if (saved && saved.expires > options.now()) return error("mac_pairing_recovery_pending", 409);
    options.prepareJoin();
    connecting = true;
    try {
      const password = normalizedCode(parsed.data.code)!;
      const candidates = "candidates" in parsed.data ? parsed.data.candidates
        : [{ id: "manual", addresses: [{ host: parsed.data.host, port: parsed.data.port }] }];
      await ready;
      const matches: Recovery[] = [];
      const deadline = options.now() + 25_000;
      let failure = error("mac_pairing_unreachable", 502);
      for (const candidate of candidates) {
        const { startLoginRequest, clientLoginState } = client.startLogin({ password });
        const requestId = randomUUID();
        for (const address of candidate.addresses) {
          if (options.now() >= deadline) return error("mac_pairing_unreachable", 502);
          try {
            const started = await post(address, "start", { login: startLoginRequest, request: requestId });
            if (!started.ok) {
              failure = (started.status === 400 || started.status === 404) ? error("peer_protocol_unsupported", 409)
                : started.status === 401 ? invalidCode() : error("mac_pairing_unreachable", 502);
              break;
            }
            const response = challenge.parse(await started.json());
            if (candidate.id !== "manual" && response.offer !== candidate.id) continue;
            let login: ReturnType<typeof client.finishLogin>;
            try {
              login = client.finishLogin({ clientLoginState, loginResponse: response.login, password,
                identifiers: identifiers(response.offer), keyStretching });
            } catch { login = undefined; }
            if (!login) { failure = invalidCode(); break; }
            matches.push({ expires: options.now() + ttl, address, sessionKey: login.sessionKey,
              payload: { attempt: response.attempt, login: login.finishLoginRequest,
                descriptor: encrypt(login.sessionKey, response.attempt, "joining", options.descriptor()) } });
            break;
          } catch { /* Try another address of this same session using the same login request. */ }
        }
      }
      if (matches.length > 1) return error("mac_pairing_ambiguous", 409);
      if (matches.length === 0) return failure;
      // Persist the authenticated attempt before granting trust on the remote host.
      // The owner encrypts this journal with its local private key before writing SQLite.
      options.saveRecovery(matches[0]);
      return await resume();
    } finally { connecting = false; }
  });
  return { admin, lan, cancel: () => { offer = undefined; } };
}
