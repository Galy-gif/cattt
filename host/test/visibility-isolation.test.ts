import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock/index.ts";
import { assembleChatRequest } from "../src/context/chat.ts";
import { Gateway } from "../src/gateway/index.ts";
import { startConfiguredHost } from "../src/runtime/application.ts";
import { appendCatMessage, getConversation, sendMessage } from "../src/store/conversations.ts";
import { createDiaryEntry, listAllowedDiaryEntries } from "../src/store/diary.ts";
import { saveMemory } from "../src/store/knowledge.ts";
import { readChangePage } from "../src/store/replication.ts";
import { messages } from "../src/store/schema/conversations.ts";
import { memories } from "../src/store/schema/knowledge.ts";
import { setMessageVisibility } from "../src/store/visibility.ts";
import { issueTestDevice } from "./identity-fixture.ts";

async function launchHost(dir: string, clock: ManualClock, name: string) {
  const gateway = new Gateway({ lanPort: 0, peerPort: 0, peerHostname: "127.0.0.1", tls: { ips: () => [], hostname: name } });
  const host = await startConfiguredHost({
    dataDir: dir, port: 0, clock, hostName: name,
    model: {
      MODEL_PROVIDER: "mock",
      OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:11434/v1",
      OPENAI_COMPAT_THINKING_PARAM: "reasoning_effort",
      MAOMAO_DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      CHAT_THINKING: "disabled",
      ROUTER_THINKING: "disabled",
      WORKER_THINKING: "enabled",
      EXTRACT_THINKING: "disabled",
      MODEL_DAILY_CALL_LIMIT: 120,
      MODEL_DAILY_TOKEN_LIMIT: 2_000_000,
      MODEL_LOCAL_CONCURRENCY: 1,
      MODEL_CLOUD_CONCURRENCY: 0,
      MODEL_MOCK_CONCURRENCY: 0,
      MOCK_DELAY_MS: 1,
    },
  }, gateway, { pollIntervalMs: 50 });
  const adminToken = readFileSync(join(dir, "host-admin.token"), "utf8");
  return { host, gateway, adminToken };
}

async function http(port: number, path: string, method = "GET", body?: unknown, token?: string) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, label = "check", timeoutMs = 15_000): Promise<T> {
  const start = performance.now();
  while (true) {
    const value = await fn();
    if (predicate(value)) return value;
    if (performance.now() - start > timeoutMs) {
      throw new Error(`waitFor(${label}) timeout: ${JSON.stringify(value)}`);
    }
    await Bun.sleep(40);
  }
}

test("Phase 1：单聊 visibility=private 零跨机复制、零对方与群聊上下文泄露，且降级 shared→private 物理擦除对端副本", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "cattt-vis-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "cattt-vis-b-"));
  const clockA = new ManualClock("host-a", Date.UTC(2026, 10, 30, 6, 0, 0));
  const clockB = new ManualClock("host-b", Date.UTC(2026, 10, 30, 6, 0, 0));
  const a = await launchHost(dirA, clockA, "Mac-A");
  const b = await launchHost(dirB, clockB, "Mac-B");
  try {
    const idA = (await http(a.gateway.port!, "/host/peer-identity", "GET", undefined, a.adminToken)).body;
    const idB = (await http(b.gateway.port!, "/host/peer-identity", "GET", undefined, b.adminToken)).body;
    const approved = await http(a.gateway.port!, `/host/peers/${b.host.hostId}`, "PUT", {
      identity: idB, confirmed_fingerprint: idB.fingerprint, allow_join: true,
    }, a.adminToken);
    expect(approved.status).toBe(200);
    const joined = await http(b.gateway.port!, "/host/peers/connect", "POST", {
      identity: idA, confirmed_fingerprint: idA.fingerprint, join_household: true,
    }, b.adminToken);
    expect(joined.status).toBe(200);

    const first = issueTestDevice(a.host, "小林");
    const mA = { id: first.memberId };
    const phoneA = { device_token: first.token, device_id: first.deviceId };

    await waitFor(
      async () => (await http(b.gateway.port!, "/host/peers", "GET", undefined, b.adminToken)).body.peers
        .find((p: any) => p.host_id === a.host.hostId)?.sync?.cursor?.seq ?? 0,
      (seq: number) => seq >= (a.host.store.raw.query("SELECT last_seq AS seq FROM replication_state WHERE source_host_id = ?").get(a.host.hostId) as { seq: number }).seq,
    );

    const second = issueTestDevice(b.host, "小周");
    const phoneB = { device_token: second.token, device_id: second.deviceId, member: { id: second.memberId } };

    await waitFor(
      async () => (await http(a.gateway.port!, "/v2/members", "GET", undefined, phoneA.device_token)).body.members,
      (list: any[]) => list.length === 2,
    );
    await waitFor(
      async () => (await http(b.gateway.port!, "/v2/members", "GET", undefined, phoneB.device_token)).body.members,
      (list: any[]) => list.length === 2,
    );

    // 1. 默认可见性偏好接口返回 private
    const prefDefault = await http(a.gateway.port!, "/v2/visibility-preferences", "GET", undefined, phoneA.device_token);
    expect(prefDefault.status).toBe(200);
    expect(prefDefault.body.default_direct_visibility).toBe("private");
    expect(prefDefault.body.revision).toBe(0);

    const prefSaved = await http(a.gateway.port!, "/v2/visibility-preferences", "PATCH", {
      default_direct_visibility: "private",
    }, phoneA.device_token);
    expect(prefSaved.status).toBe(200);
    expect(prefSaved.body.revision).toBe(1);

    const convsA = (await http(a.gateway.port!, "/v2/conversations", "GET", undefined, phoneA.device_token)).body.conversations;
    const directA = convsA.find((c: any) => c.kind === "direct")!;
    const groupConv = convsA.find((c: any) => c.kind === "group")!;
    const convsB = (await http(b.gateway.port!, "/v2/conversations", "GET", undefined, phoneB.device_token)).body.conversations;
    const directB = convsB.find((c: any) => c.kind === "direct")!;

    // 2. 群聊拒绝 visibility: "private"
    const groupPrivateAttempt = await http(a.gateway.port!, `/v2/conversations/${groupConv.id}/messages`, "POST", {
      client_message_id: "grp-priv-1",
      text: "群聊里不能设私密",
      visibility: "private",
    }, phoneA.device_token);
    expect(groupPrivateAttempt.status).toBe(400);

    // 3. 单聊 A 发送 private 消息（依托个人默认偏好 private）
    const privRes = await http(a.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "priv-msg-1",
      text: "私密代号：深海鲸鱼，千万别让别人知道我今天很想辞职。",
    }, phoneA.device_token);
    expect(privRes.status).toBe(201);
    expect(privRes.body.message.visibility).toBe("private");
    const privMsgId: string = privRes.body.message.id;

    const catPrivReply = a.host.store.db.transaction((tx) => appendCatMessage(tx, clockA, {
      hostId: a.host.hostId,
      conversationId: directA.id,
      text: "我听到了，深海鲸鱼的事只留在我们这里，喵。",
      replyToMessageId: privMsgId,
      turnId: null,
      status: "complete",
    }));
    expect(catPrivReply.visibility).toBe("private");

    const privMemory = saveMemory(a.host.store.db, clockA, {
      householdId: a.host.householdId,
      sourceMemberId: mA.id,
      sourceMessageId: privMsgId,
      sourceRevision: 1,
      subjectMemberId: mA.id,
      fingerprint: "职业念头",
      predicate: "职业念头",
      value: "深海鲸鱼辞职想法",
    });
    expect(privMemory?.visibility).toBe("private");
    expect(privMemory?.sharingTier).toBe("raw");

    // 4. 再发一条显式 shared 消息及共享记忆
    const sharedRes = await http(a.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "shared-msg-1",
      text: "公开代号：樱花抹茶，我想周末吃抹茶千层。",
      visibility: "shared",
    }, phoneA.device_token);
    expect(sharedRes.status).toBe(201);
    expect(sharedRes.body.message.visibility).toBe("shared");
    const sharedMsgId: string = sharedRes.body.message.id;

    const sharedMemory = saveMemory(a.host.store.db, clockA, {
      householdId: a.host.householdId,
      sourceMemberId: mA.id,
      sourceMessageId: sharedMsgId,
      sourceRevision: 1,
      subjectMemberId: mA.id,
      fingerprint: "甜品偏好",
      predicate: "甜品偏好",
      value: "樱花抹茶千层",
    });
    expect(sharedMemory?.visibility).toBe("shared");

    // 5. 硬门 A：change_log 与伴侣 Mac-B 物理隔离
    const nativePage = readChangePage(a.host.store.db, a.host.hostId, null, 200);
    const serializedLog = JSON.stringify(nativePage.changes);
    expect(serializedLog).not.toContain("深海鲸鱼");
    expect(serializedLog).toContain("樱花抹茶");

    await waitFor(
      () => b.host.store.db.select().from(memories).where(eq(memories.id, sharedMemory!.id)).get(),
      (row) => row !== undefined && row.value === "樱花抹茶千层",
    );
    expect(b.host.store.db.select().from(messages).where(eq(messages.id, privMsgId)).get()).toBeUndefined();
    expect(b.host.store.db.select().from(messages).where(eq(messages.id, catPrivReply.id)).get()).toBeUndefined();
    expect(b.host.store.db.select().from(memories).where(eq(memories.id, privMemory!.id)).get()).toBeUndefined();

    // 6. 硬门 B：模型上下文装配隔离（A 自己可见，群聊与 B 单聊 0 泄露）
    const actorA = { householdId: a.host.householdId, memberId: mA.id, hostId: a.host.hostId, deviceId: phoneA.device_id };
    const actorB = { householdId: b.host.householdId, memberId: phoneB.member.id, hostId: b.host.hostId, deviceId: phoneB.device_id };

    clockA.advance(1000);
    const askA = sendMessage(a.host.store.db, clockA, actorA, directA.id, {
      clientMessageId: "ask-a-1", text: "我之前提过的职业念头和甜品偏好是什么？", visibility: "private",
    }).body.message;
    const reqA = assembleChatRequest(a.host.store.db, {
      conversation: getConversation(a.host.store.db, actorA, directA.id),
      history: [],
      trigger: askA,
      signal: AbortSignal.timeout(5000),
    }, () => clockA.wallMs());
    expect(reqA.system).toContain("深海鲸鱼辞职想法");
    expect(reqA.system).toContain("樱花抹茶千层");

    clockA.advance(1000);
    const askGroupRes = await http(a.gateway.port!, `/v2/conversations/${groupConv.id}/messages`, "POST", {
      client_message_id: "ask-grp-1", text: "团子，小林的职业念头和甜品偏好是什么？",
    }, phoneA.device_token);
    expect(askGroupRes.status).toBe(201);
    const askGroup = askGroupRes.body.message;
    const reqGroup = assembleChatRequest(a.host.store.db, {
      conversation: getConversation(a.host.store.db, actorA, groupConv.id),
      history: [],
      trigger: askGroup,
      signal: AbortSignal.timeout(5000),
    }, () => clockA.wallMs());
    expect(reqGroup.system).not.toContain("深海鲸鱼");
    expect(reqGroup.system).toContain("樱花抹茶千层");

    clockB.advance(1000);
    const askB = sendMessage(b.host.store.db, clockB, actorB, directB.id, {
      clientMessageId: "ask-b-1", text: "小林的职业念头和甜品偏好是什么？", visibility: "private",
    }).body.message;
    const reqB = assembleChatRequest(b.host.store.db, {
      conversation: getConversation(b.host.store.db, actorB, directB.id),
      history: [],
      trigger: askB,
      signal: AbortSignal.timeout(5000),
    }, () => clockB.wallMs());
    expect(reqB.system).not.toContain("深海鲸鱼");
    expect(reqB.system).toContain("樱花抹茶千层");

    // 7. 事后降级 shared -> private：作者本机保留，伴侣 Mac-B 物理擦除
    const downgrade = await http(a.gateway.port!, `/v2/messages/${sharedMsgId}/visibility`, "PATCH", {
      visibility: "private",
    }, phoneA.device_token);
    expect(downgrade.status).toBe(200);
    expect(downgrade.body.message.visibility).toBe("private");

    const localAfter = a.host.store.db.select().from(messages).where(eq(messages.id, sharedMsgId)).get()!;
    expect(localAfter.text).toContain("樱花抹茶");
    expect(localAfter.visibility).toBe("private");
    expect(localAfter.deletedAt).toBeNull();

    await waitFor(
      () => b.host.store.db.select().from(messages).where(eq(messages.id, sharedMsgId)).get(),
      (row) => row !== undefined && row.text === "" && row.deletedAt !== null,
    );
    const peerMemoryAfter = b.host.store.db.select().from(memories).where(eq(memories.id, sharedMemory!.id)).get()!;
    expect(peerMemoryAfter.value).toBe("[已收回]");
    expect(peerMemoryAfter.deletedAt).not.toBeNull();

    // 8. 私密日记不泄露给伴侣
    const privDiary = createDiaryEntry(a.host.store.db, clockA, actorA, {
      text: "私密日记：月亮暗语，今天不想被任何人打扰。",
      recordedAt: clockA.wallMs(),
      localDay: "2026-11-30",
      timeZone: "UTC",
      catAllowed: true,
      visibility: "private",
    });
    expect(listAllowedDiaryEntries(a.host.store.db, { householdId: a.host.householdId, audienceMemberIds: [mA.id] })
      .some((d) => d.id === privDiary.id)).toBe(true);
    expect(listAllowedDiaryEntries(a.host.store.db, { householdId: a.host.householdId, audienceMemberIds: [mA.id, phoneB.member.id] })
      .some((d) => d.id === privDiary.id)).toBe(false);

    // 9. 事后升级 private -> shared：重新复制给对端
    const upgrade = setMessageVisibility(a.host.store.db, clockA, actorA, privMsgId, "shared");
    expect(upgrade.changed).toBe(true);
    await waitFor(
      () => b.host.store.db.select().from(messages).where(eq(messages.id, privMsgId)).get(),
      (row) => row !== undefined && row.text.includes("深海鲸鱼") && row.visibility === "shared",
    );
  } finally {
    await a.host.stop();
    await b.host.stop();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
}, 45_000);
