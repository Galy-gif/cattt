import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock/index.ts";
import { CalendarConnectorAdapter, parseIcsEvents } from "../src/connectors/apple-calendar.ts";
import { renderConnectorContext } from "../src/connectors/context.ts";
import { parseStructuredEmail } from "../src/connectors/email-structured.ts";
import { ConnectorService } from "../src/connectors/service.ts";
import { connectorTools } from "../src/connectors/tools.ts";
import { Gateway } from "../src/gateway/index.ts";
import { startConfiguredHost } from "../src/runtime/application.ts";
import { findGroupConversation } from "../src/store/bridge.ts";
import { businessRow } from "../src/store/business.ts";
import {
  computeCoupleAvailability,
  listOwnerRawItems,
  listVisibleConnectorSignals,
} from "../src/store/connectors.ts";
import { readMessages } from "../src/store/conversations.ts";
import { connectorAccounts, connectorConflicts, connectorRawItems, connectorSignals } from "../src/store/schema/connectors.ts";
import { tickets } from "../src/store/schema/tickets.ts";
import { issueTestDevice } from "./identity-fixture.ts";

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

test("ICS 与结构化邮件解析器严格遵守白名单与零私密工作邮件入库", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "X-WR-CALNAME:工作",
    "BEGIN:VEVENT",
    "UID:evt-1",
    "SUMMARY:Q4 裁员评审 - 保密项目X",
    "DTSTART:20261202T103000Z",
    "DTEND:20261202T120000Z",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-2",
    "SUMMARY:飞往上海出差",
    "DTSTART:20261203T010000Z",
    "DTEND:20261203T040000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = parseIcsEvents(ics, { calendar_names: ["工作"] });
  expect(events.length).toBe(2);
  expect(events[0]!.external_id).toBe("evt-1");
  expect(events[0]!.start_at).toBe(Date.UTC(2026, 11, 2, 10, 30, 0));

  const filteredOut = parseIcsEvents(ics, { calendar_names: ["生活"] });
  expect(filteredOut.length).toBe(0);

  const workSecret = parseStructuredEmail({
    message_id: "mail-secret-1",
    from: "boss@company.com",
    subject: "Q4 薪资调整与保密项目复盘",
    body_text: "内部绝密文件，不要转发",
    received_at: Date.UTC(2026, 11, 1, 8, 0, 0),
  }, { allowed_senders: ["company.com", "ctrip.com"], categories: ["travel", "bill"] });
  expect(workSecret).toBeNull();

  const travelMail = parseStructuredEmail({
    message_id: "mail-travel-1",
    from: "order@ctrip.com",
    subject: "机票预订确认：2026-12-08 飞往成都",
    body_text: "订单号 99887766，2026-12-08 09:30 出发，免费取消截止 2026-12-06 18:00，金额 ¥1280",
    received_at: Date.UTC(2026, 11, 1, 9, 0, 0),
  }, { allowed_senders: ["ctrip.com"], categories: ["travel", "bill"] });
  expect(travelMail).not.toBeNull();
  expect(travelMail!.item_kind).toBe("email_travel");
  expect(travelMail!.metadata.destination).toBe("成都");
  expect(travelMail!.metadata.refund_deadline_label).toBe("2026-12-06 18:00");
});

test("Phase 3：双宿主 mTLS 连接器 L1 零跨机、L2 脱敏同步、冲突进群提醒、受控日历写回与降级擦除", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "cattt-conn-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "cattt-conn-b-"));
  const clockA = new ManualClock("host-a", Date.UTC(2026, 10, 30, 6, 0, 0));
  const clockB = new ManualClock("host-b", Date.UTC(2026, 10, 30, 6, 0, 0));
  const writtenCalendarEvents: Array<{ title: string; startsAt: number; endsAt: number }> = [];

  const connectorServiceA = new ConnectorService(undefined, [
    new CalendarConnectorAdapter({
      kind: "apple_calendar",
      writeEvent: async (req) => {
        writtenCalendarEvents.push({ title: req.title, startsAt: req.startsAt, endsAt: req.endsAt });
        return { externalEventId: `ek-written-${writtenCalendarEvents.length}` };
      },
    }),
  ]);

  const mockModel = {
    MODEL_PROVIDER: "mock" as const,
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:11434/v1",
    OPENAI_COMPAT_THINKING_PARAM: "reasoning_effort" as const,
    MAOMAO_DEEPSEEK_BASE_URL: "https://api.deepseek.com",
    CHAT_THINKING: "disabled" as const,
    ROUTER_THINKING: "disabled" as const,
    WORKER_THINKING: "enabled" as const,
    EXTRACT_THINKING: "disabled" as const,
    MODEL_DAILY_CALL_LIMIT: 120,
    MODEL_DAILY_TOKEN_LIMIT: 2_000_000,
    MODEL_LOCAL_CONCURRENCY: 1,
    MODEL_CLOUD_CONCURRENCY: 0,
    MODEL_MOCK_CONCURRENCY: 0,
    MOCK_DELAY_MS: 1,
  };

  const gwA = new Gateway({ lanPort: 0, peerPort: 0, peerHostname: "127.0.0.1", tls: { ips: () => [], hostname: "Mac-A" } });
  const gwB = new Gateway({ lanPort: 0, peerPort: 0, peerHostname: "127.0.0.1", tls: { ips: () => [], hostname: "Mac-B" } });
  const hostA = await startConfiguredHost({
    dataDir: dirA, port: 0, clock: clockA, hostName: "Mac-A", model: mockModel, connectors: connectorServiceA,
  }, gwA, { pollIntervalMs: 50 });
  const hostB = await startConfiguredHost({
    dataDir: dirB, port: 0, clock: clockB, hostName: "Mac-B", model: mockModel,
  }, gwB, { pollIntervalMs: 50 });

  try {
    const adminA = readFileSync(join(dirA, "host-admin.token"), "utf8");
    const adminB = readFileSync(join(dirB, "host-admin.token"), "utf8");

    // 1. mTLS 配对双宿主与双成员
    const idA = (await http(gwA.port!, "/host/peer-identity", "GET", undefined, adminA)).body;
    const idB = (await http(gwB.port!, "/host/peer-identity", "GET", undefined, adminB)).body;
    expect((await http(gwA.port!, `/host/peers/${hostB.hostId}`, "PUT", {
      identity: idB, confirmed_fingerprint: idB.fingerprint, allow_join: true,
    }, adminA)).status).toBe(200);
    expect((await http(gwB.port!, "/host/peers/connect", "POST", {
      identity: idA, confirmed_fingerprint: idA.fingerprint, join_household: true,
    }, adminB)).status).toBe(200);

    const devA = issueTestDevice(hostA, "阿林");
    await waitFor(
      async () => (await http(gwB.port!, "/host/peers", "GET", undefined, adminB)).body.peers
        .find((p: any) => p.host_id === hostA.hostId)?.sync?.cursor?.seq ?? 0,
      (seq: number) => seq >= (hostA.store.raw.query("SELECT last_seq AS seq FROM replication_state WHERE source_host_id = ?").get(hostA.hostId) as { seq: number }).seq,
      "initial-sync",
    );

    const devB = issueTestDevice(hostB, "小周");
    await waitFor(
      async () => (await http(gwA.port!, "/v2/members", "GET", undefined, devA.token)).body.members,
      (list: any[]) => list.length === 2,
      "members-on-a",
    );
    await waitFor(
      async () => (await http(gwB.port!, "/v2/members", "GET", undefined, devB.token)).body.members,
      (list: any[]) => list.length === 2,
      "members-on-b",
    );

    const actorA = { householdId: hostA.householdId, memberId: devA.memberId, deviceId: devA.deviceId, hostId: hostA.hostId };

    // 2. 0 连接器门禁：默认空列表且上下文返回空串
    const initialList = await http(gwA.port!, "/v2/connectors", "GET", undefined, devA.token);
    expect(initialList.status).toBe(200);
    expect(initialList.body.accounts).toEqual([]);
    expect(initialList.body.catalog.some((c: any) => c.kind === "apple_calendar" && c.stage === "available")).toBe(true);
    expect(renderConnectorContext(hostA.store.db, {
      householdId: hostA.householdId,
      audienceMemberIds: [devA.memberId],
      memberNames: new Map([[devA.memberId, "阿林"], [devB.memberId, "小周"]]),
      nowMs: clockA.wallMs(),
    })).toBe("");

    // 3. 阿林开启系统日历（shared_redacted 模式），推入敏感工作会议 + 共同安排冲突检测
    const groupConv = findGroupConversation(hostA.store.db, hostA.householdId)!;
    const meetingStart = Date.UTC(2026, 10, 30, 10, 30, 0); // 18:30 CST
    const meetingEnd = Date.UTC(2026, 10, 30, 12, 0, 0);   // 20:00 CST

    const sent = await http(gwA.port!, `/v2/conversations/${groupConv.id}/messages`, "POST", {
      text: "今晚 19:00 一起吃晚饭",
      client_message_id: "seed-dinner-1",
      visibility: "shared",
    }, devA.token);
    expect(sent.status).toBe(201);
    const ticketBase = businessRow(hostA.clock, hostA.hostId);
    hostA.store.db.insert(tickets).values({
      ...ticketBase,
      householdId: hostA.householdId,
      conversationId: groupConv.id,
      forMemberId: devA.memberId,
      publisherHostId: hostA.hostId,
      publicationEpoch: 1,
      kind: "followup",
      mandateKind: "explicit",
      sourceMessageId: sent.body.message.id,
      sourceRevision: 1,
      goal: "一起吃晚饭",
      status: "open",
      stage: "scheduled",
      endedReason: null,
      dueAt: Date.UTC(2026, 10, 30, 11, 0, 0), // 19:00 CST
      timeZone: "Asia/Shanghai",
    }).run();

    const createdCal = await http(gwA.port!, "/v2/connectors", "POST", {
      kind: "apple_calendar",
      display_name: "阿林系统日历",
      scope_config: { calendar_names: ["工作", "生活"], source_mode: "eventkit_bridge" },
      visibility_mode: "shared_redacted",
    }, devA.token);
    expect(createdCal.status).toBe(201);
    const calId = createdCal.body.account.id as string;

    const ingestRes = await http(gwA.port!, `/v2/connectors/${calId}/ingest`, "POST", {
      items: [{
        external_id: "ek-meeting-secret-1",
        item_kind: "calendar_event",
        title: "Q4 裁员评审 - 保密项目X",
        body_text: "核心参会人：VP 与 HR",
        start_at: meetingStart,
        end_at: meetingEnd,
        metadata: { calendar_name: "工作" },
      }],
    }, devA.token);
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.body.stored_raw_count).toBe(1);
    expect(ingestRes.body.replicated_signal_count).toBe(1);
    expect(ingestRes.body.detected_conflicts.length).toBe(1);
    expect(ingestRes.body.detected_conflicts[0].conflict_summary).toContain("@小周");
    expect(ingestRes.body.detected_conflicts[0].conflict_summary).toContain("忙碌时段");
    expect(ingestRes.body.detected_conflicts[0].conflict_summary).toContain("一起吃晚饭");
    expect(ingestRes.body.detected_conflicts[0].conflict_summary).not.toContain("裁员");
    expect(ingestRes.body.detected_conflicts[0].conflict_summary).not.toContain("保密项目X");

    // 重复推入同一条事件不会重复发冲突通知
    const repeatIngest = await http(gwA.port!, `/v2/connectors/${calId}/ingest`, "POST", {
      items: [{
        external_id: "ek-meeting-secret-1",
        item_kind: "calendar_event",
        title: "Q4 裁员评审 - 保密项目X",
        body_text: "核心参会人：VP 与 HR",
        start_at: meetingStart,
        end_at: meetingEnd,
        metadata: { calendar_name: "工作" },
      }],
    }, devA.token);
    expect(repeatIngest.status).toBe(200);
    expect(repeatIngest.body.detected_conflicts.length).toBe(0);

    // 群聊中已自动收到唯一一条脱敏冲突提醒
    const groupMsgs = readMessages(hostA.store.db, actorA, groupConv.id, { limit: 20 });
    const conflictMsgs = groupMsgs.messages.filter((m) => m.author.kind === "cat" && m.text.includes("撞时间了"));
    expect(conflictMsgs.length).toBe(1);
    expect(conflictMsgs[0]!.text).not.toContain("裁员");

    // 4. 等待 mTLS 同步到 Host B，验证 L1 零跨机、L2 脱敏到达
    await waitFor(
      () => listVisibleConnectorSignals(hostB.store.db, {
        householdId: hostA.householdId,
        audienceMemberIds: [devB.memberId],
      }),
      (sigs) => sigs.length > 0,
      "signal-on-b",
    );

    // Host B 上 connector_accounts 和 L1 connector_raw_items 必须为 0！
    expect(hostB.store.db.select().from(connectorAccounts).all().length).toBe(0);
    expect(hostB.store.db.select().from(connectorRawItems).all().length).toBe(0);

    const signalsOnB = hostB.store.db.select().from(connectorSignals).all();
    expect(signalsOnB.length).toBe(1);
    expect(signalsOnB[0]!.redactedLabel).toBe("忙碌时段");
    expect(JSON.stringify(signalsOnB)).not.toContain("裁员");
    expect(JSON.stringify(signalsOnB)).not.toContain("保密项目X");

    // 上下文隔离验证：本人单聊可见 L1，伴侣单聊与群聊绝不可见 L1
    const names = new Map([[devA.memberId, "阿林"], [devB.memberId, "小周"]]);
    const ctxDirectA = renderConnectorContext(hostA.store.db, {
      householdId: hostA.householdId, audienceMemberIds: [devA.memberId], memberNames: names, nowMs: clockA.wallMs(),
    });
    expect(ctxDirectA).toContain("Q4 裁员评审 - 保密项目X");

    const ctxDirectB = renderConnectorContext(hostB.store.db, {
      householdId: hostA.householdId, audienceMemberIds: [devB.memberId], memberNames: names, nowMs: clockB.wallMs(),
    });
    expect(ctxDirectB).toContain("忙碌时段");
    expect(ctxDirectB).not.toContain("裁员");
    expect(ctxDirectB).not.toContain("保密项目X");

    const ctxGroup = renderConnectorContext(hostA.store.db, {
      householdId: hostA.householdId, audienceMemberIds: [devA.memberId, devB.memberId], memberNames: names, nowMs: clockA.wallMs(),
    });
    expect(ctxGroup).toContain("忙碌时段");
    expect(ctxGroup).not.toContain("裁员");

    // 工具受众隔离
    const directToolsA = connectorTools(hostA, { actor: actorA, conversationKind: "direct", audienceMemberIds: [devA.memberId] });
    expect(Object.keys(directToolsA)).toContain("query_my_calendar");
    expect(Object.keys(directToolsA)).toContain("lookup_my_orders");
    const groupTools = connectorTools(hostA, { actor: actorA, conversationKind: "group", audienceMemberIds: [devA.memberId, devB.memberId] });
    expect(Object.keys(groupTools)).toEqual(["check_couple_availability"]);

    // 双方忙闲交集计算
    const avail = computeCoupleAvailability(hostB.store.db, {
      householdId: hostA.householdId,
      audienceMemberIds: [devB.memberId],
      fromMs: Date.UTC(2026, 10, 30, 10, 0, 0),
      toMs: Date.UTC(2026, 10, 30, 13, 0, 0),
    });
    expect(avail.common_free_windows.length).toBe(2);
    expect(avail.common_free_windows[0]!.ends_at).toBe(meetingStart);
    expect(avail.common_free_windows[1]!.starts_at).toBe(meetingEnd);

    // 5. 受控日历写回闭环：创建待确认提案 → 确认前零写回 → 确认后执行写回并解决冲突
    const conflictId = ingestRes.body.detected_conflicts[0].id as string;
    const propRes = await http(gwA.port!, "/v2/connectors/write-proposals", "POST", {
      account_id: calId,
      action_kind: "calendar_reschedule",
      title: "一起吃晚饭（改期）",
      starts_at: Date.UTC(2026, 10, 30, 12, 30, 0),
      ends_at: Date.UTC(2026, 10, 30, 14, 0, 0),
      conflict_id: conflictId,
    }, devA.token);
    expect(propRes.status).toBe(201);
    expect(propRes.body.proposal.status).toBe("awaiting_confirmation");
    expect(writtenCalendarEvents.length).toBe(0);

    const confirmRes = await http(gwA.port!, `/v2/connectors/write-proposals/${propRes.body.proposal.id}/respond`, "POST", {
      action: "confirm",
    }, devA.token);
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.proposal.status).toBe("applied");
    expect(confirmRes.body.proposal.applied_external_id).toBe("ek-written-1");
    expect(writtenCalendarEvents.length).toBe(1);
    const conflictAfter = hostA.store.db.select().from(connectorConflicts).where(eq(connectorConflicts.id, conflictId)).get();
    expect(conflictAfter?.status).toBe("resolved");

    // 6. 降级为 private：立即擦除对端 Host B 的 L2 信号
    const downgradeRes = await http(gwA.port!, `/v2/connectors/${calId}`, "PATCH", {
      visibility_mode: "private",
    }, devA.token);
    expect(downgradeRes.status).toBe(200);
    expect(downgradeRes.body.scrubbed_signals).toBeGreaterThanOrEqual(1);

    await waitFor(
      () => listVisibleConnectorSignals(hostB.store.db, {
        householdId: hostA.householdId,
        audienceMemberIds: [devB.memberId],
      }),
      (remaining) => remaining.length === 0,
      "scrubbed-on-b",
    );
    expect(listOwnerRawItems(hostA.store.db, { householdId: hostA.householdId, ownerMemberId: devA.memberId }).length).toBeGreaterThanOrEqual(1);

    // 7. 结构化邮箱接入：过滤私密工作邮件，只提炼差旅 L3 共享事实并同步
    const createdEmail = await http(gwA.port!, "/v2/connectors", "POST", {
      kind: "email_imap",
      display_name: "出行与账单邮箱",
      scope_config: { allowed_senders: ["ctrip.com", "boss@company.com"], categories: ["travel", "bill"] },
      visibility_mode: "shared_facts",
    }, devA.token);
    expect(createdEmail.status).toBe(201);
    const emailIngest = await http(gwA.port!, `/v2/connectors/${createdEmail.body.account.id}/ingest`, "POST", {
      raw_emails: [
        {
          message_id: "m-work-1",
          from: "boss@company.com",
          subject: "绝密架构重组计划",
          body_text: "切勿泄露",
          received_at: clockA.wallMs(),
        },
        {
          message_id: "m-flight-1",
          from: "order@ctrip.com",
          subject: "机票预订确认：2026-12-08 飞往成都",
          body_text: "订单号 SECRET-9981，2026-12-08 09:30 出发，免费取消截止 2026-12-06 18:00",
          received_at: clockA.wallMs(),
        },
      ],
    }, devA.token);
    expect(emailIngest.status).toBe(200);
    expect(emailIngest.body.stored_raw_count).toBe(1);

    const syncedEmailSig = await waitFor(
      () => listVisibleConnectorSignals(hostB.store.db, {
        householdId: hostA.householdId,
        audienceMemberIds: [devB.memberId],
      }).find((s) => s.redactedLabel.includes("成都")),
      (found) => Boolean(found),
      "email-fact-on-b",
    );
    expect(syncedEmailSig!.redactedLabel).toContain("出行记录");
    expect(syncedEmailSig!.redactedLabel).toContain("成都");
    expect(JSON.stringify(syncedEmailSig)).not.toContain("SECRET-9981");
    expect(JSON.stringify(syncedEmailSig)).not.toContain("绝密架构重组");

    // 确认跨成员 token 无法操作他人宿主上的连接器
    const forbidden = await http(gwA.port!, `/v2/connectors/${calId}`, "PATCH", {
      visibility_mode: "shared_redacted",
    }, devB.token);
    expect(forbidden.status).toBe(401);
  } finally {
    await hostA.stop();
    await hostB.stop();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
}, 45_000);
