import { test, expect } from "bun:test";
import { scenario } from "../eval/fixture";
import { setProactive, updateTimezone } from "../src/household/attention";
import {
  beginLifeConnection,
  lifeConnection,
  ingestLifeDocuments,
  lifeOverview,
  publishLifeReminder,
  actOnLifeItem,
  disconnectLife,
} from "../src/life/store";
import {
  claimDeliveries,
  finishDelivery,
  offerNotification,
  type NotificationDelivery,
} from "../src/notifications/store";
import {
  notificationCurrent,
  notificationDeliveryCurrent,
} from "../src/household/notification-control";
import {
  recordPartnerAction,
  claimTriage,
  applyTriage,
} from "../src/household/triage";
import { applyHouseholdMigrations } from "../src/storage/migrations";
const start = Date.parse("2026-12-06T10:00:00+08:00");
const source = (
  key = "math",
  due = start + 86400000,
  status = "open",
  version = "1",
) => ({
  externalId: key,
  title: key,
  body: "明确日期和正文",
  url: "https://notion.so/" + key,
  version,
  candidates: [
    {
      key,
      title: key,
      category: "course",
      dueAt: due,
      dateOnly: false,
      status,
      evidence: "明确日期和正文",
    },
  ],
});
function setup() {
  const s = scenario();
  s.clock.time = start;
  updateTimezone(s.db, start, "A", "Asia/Shanghai");
  setProactive(s.db, start, "A", true);
  const conn = beginLifeConnection(s.db, s.clock, "A", {
    provider: "notion",
    consent: true,
    scope: { notionPages: ["0".repeat(32)] },
  });
  s.db.exec("UPDATE life_connections SET status='active' WHERE id=?", [
    conn.id,
  ]);
  const c = lifeConnection(s.db, "A", conn.id);
  const ingest = (docs = [source()]) =>
    ingestLifeDocuments(s.db, s.clock, c, docs);
  const item = () => lifeOverview(s.db, "A").items[0]!;
  const claim = (foreground: string[] = []) =>
    claimDeliveries(s.db, s.clock, foreground, (c) =>
      notificationCurrent(s.db, s.clock, c),
    );
  return { ...s, c, ingest, item, claim };
}
test("消息候选独立存在；完成在发送前取消投递，重试不新建正文", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  expect(
    db.queryOne("SELECT status FROM notification_candidates")?.status,
  ).toBe("pending");
  const published = publishLifeReminder(db, clock, item().id, 1)!;
  const [d] = claim();
  expect(d).toBeDefined();
  finishDelivery(db, clock, d!.id, d!.attempts, "retry");
  const count = db.queryOne("SELECT count(*) n FROM messages")?.n;
  clock.time += 31000;
  const [retry] = claim();
  expect(retry?.id).toBe(d!.id);
  expect(db.queryOne("SELECT count(*) n FROM messages")?.n).toBe(count);
  actOnLifeItem(db, clock, "A", item().id, { action: "done" });
  expect(notificationDeliveryCurrent(db, clock, retry!)).toBe(false);
  expect(
    db.queryOne("SELECT status FROM notification_deliveries")?.status,
  ).toBe("cancelled");
  expect(published.id).toBeTruthy();
});
test("生活提醒不消耗陪伴额度，多个不同时间的重要事项仍可发布", () => {
  const { db, clock, ingest, item } = setup();
  db.exec("INSERT INTO attention_daily VALUES('A','2026-12-06',99,0)");
  ingest();
  expect(publishLifeReminder(db, clock, item().id, 1)).toBeDefined();
  ingest([source("second")]);
  const second = lifeOverview(db, "A").items.find((i) => i.title === "second")!;
  expect(publishLifeReminder(db, clock, second.id, 1)).toBeDefined();
  expect(db.queryOne("SELECT speaks FROM attention_daily")?.speaks).toBe(99);
});
test("来源移除只使来源不可用；重新出现不重复告知已通知事实", () => {
  const { db, clock, ingest, item } = setup();
  ingest();
  const id = item().id;
  publishLifeReminder(db, clock, id, 1);
  ingest([{ ...source(), version: "2", deleted: true } as any]);
  expect(
    db.queryOne("SELECT status,source_state FROM life_items"),
  ).toMatchObject({ status: "open", source_state: "unavailable" });
  ingest([{ ...source(), version: "3" }]);
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  expect(db.queryOne("SELECT revision FROM life_items")?.revision).toBe(1);
});
test("正文措辞变化不产生新的事实版本或重复候选", () => {
  const { db, clock, ingest, item } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  const v = source();
  v.body = "明确日期和正文，补充说明";
  v.candidates[0]!.evidence = "补充说明";
  v.version = "2";
  ingest([v]);
  expect(db.queryOne("SELECT revision FROM life_items")?.revision).toBe(1);
  expect(db.query("SELECT * FROM notification_candidates")).toHaveLength(1);
});
test("暂停跨事实版本保留；改期不擅自提前打扰", () => {
  const { db, clock, ingest, item } = setup();
  ingest();
  const id = item().id;
  actOnLifeItem(db, clock, "A", id, {
    action: "snooze",
    until: start + 3600000,
  });
  ingest([source("math", start + 12 * 3600000, "open", "2")]);
  expect(
    db.queryOne("SELECT run_at FROM scheduled_jobs WHERE id=?", [
      "life-item:" + id,
    ])?.run_at,
  ).toBe(start + 3600000);
  expect(publishLifeReminder(db, clock, id, 2)).toBeUndefined();
  clock.time += 3600000;
  ingest([source("math", start + 12 * 3600000, "open", "2")]);
  expect(publishLifeReminder(db, clock, id, 2)).toBeDefined();
});
test("知道了与完成分离；读过的消息不再系统推送", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  actOnLifeItem(db, clock, "A", item().id, { action: "acknowledge" });
  expect(item().status).toBe("open");
  expect(item().acknowledged).toBe(true);
  expect(claim()).toHaveLength(0);
  expect(
    db.queryOne("SELECT status FROM notification_deliveries")?.status,
  ).toBe("in_app");
});
test("相同来源事项合并身份，完成传播；不同成员无法复用候选去向", () => {
  const { db, clock, ingest, item, dm } = setup();
  ingest([source(), { ...source(), externalId: "copy" }]);
  const all = lifeOverview(db, "A").items;
  expect(new Set(all.map((i) => i.subjectId)).size).toBe(1);
  actOnLifeItem(db, clock, "A", item().id, { action: "done" });
  expect(lifeOverview(db, "A").items.every((i) => i.status === "done")).toBe(
    true,
  );
  expect(
    offerNotification(db, clock, {
      key: "leak",
      member: "B",
      conversation: dm("A"),
      sourceKind: "life",
      sourceId: item().id,
      version: "1",
      category: "life",
      reason: "x",
      notBefore: start,
      expiresAt: start + 1000,
      requiresProactive: false,
    }),
  ).toBeNull();
});
test("前台呈现不算已读，不再重复系统推送", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  expect(claim(["A"])).toHaveLength(0);
  expect(
    db.queryOne("SELECT status,read_at FROM notification_deliveries"),
  ).toMatchObject({ status: "in_app", read_at: null });
});
test("安静时段延迟；冷却期不追加正文；通知最终过期不补发", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  clock.time = Date.parse("2026-12-06T23:00:00+08:00");
  ingest();
  expect(claim()).toHaveLength(0);
  expect(
    db.queryOne("SELECT next_at FROM notification_deliveries")?.next_at,
  ).toBe(Date.parse("2026-12-07T09:00:00+08:00"));
  clock.time = start + 86400000 + 1;
  expect(claim()).toHaveLength(0);
  expect(
    db.queryOne("SELECT status FROM notification_deliveries")?.status,
  ).toBe("cancelled");
});
test("多次网络失败有界停止，租约防止并发重复认领", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  let d = claim()[0]!;
  expect(claim()).toHaveLength(0);
  for (let n = 1; n <= 5; n++) {
    finishDelivery(db, clock, d.id, d.attempts, "retry");
    const next = db.queryOne<NotificationDelivery>(
      "SELECT * FROM notification_deliveries",
    )!;
    if (n === 5) {
      expect(next.status).toBe("failed");
      break;
    }
    clock.time = next.next_at;
    ingest();
    d = claim()[0]!;
    expect(d.attempts).toBe(n + 1);
  }
  expect(db.queryOne("SELECT count(*) n FROM messages")?.n).toBe(1);
});
test("关闭连接会取消既有投递，模型 speak 先落候选且保留来源校验", () => {
  const { db, clock, ingest, item, c, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  disconnectLife(db, clock, "A", c.id);
  expect(claim()).toHaveLength(0);
  recordPartnerAction(db, clock, {
    memberId: "A",
    dedupeKey: "pet",
    payload: { type: "pet" },
  });
  const events = claimTriage(db, clock, "batch");
  applyTriage(db, clock, "batch", [
    {
      eventId: events[0]!.id,
      decision: "speak",
      reason: "有具体关心",
      draft: "今天还好吗？",
    },
  ]);
  expect(
    db.queryOne(
      "SELECT status,reason FROM notification_candidates WHERE source_kind='speak'",
    ),
  ).toMatchObject({ status: "published", reason: "有具体关心" });
});
test("迁移可重复执行并保留现有事项及候选", () => {
  const { db, ingest } = setup();
  ingest();
  applyHouseholdMigrations(db);
  applyHouseholdMigrations(db);
  expect(db.query("SELECT * FROM life_items")).toHaveLength(1);
  expect(db.query("SELECT * FROM notification_candidates")).toHaveLength(1);
});

test("托付回传进入统一候选，重放不重复；等待补充结束后停止旧提问推送", async () => {
  const { db, clock, dm, claim } = setup();
  const { createTicket, markTicketWaitingInput } =
    await import("../src/storage/tickets");
  const { submitWorkflowReport, publishTicketQuestion } =
    await import("../src/household/publication");
  const first = createTicket(db, clock, "A", {
    kind: "delegation",
    target: dm("A"),
    content: "查出行资料",
  });
  markTicketWaitingInput(db, first.runId, true, "你想哪天出发？", 1);
  const q = publishTicketQuestion(db, clock, first.runId, 1, "你想哪天出发？");
  expect(q).toBeDefined();
  expect(
    publishTicketQuestion(db, clock, first.runId, 1, "你想哪天出发？"),
  ).toBeUndefined();
  markTicketWaitingInput(db, first.runId, false);
  expect(claim()).toHaveLength(0);
  const message = submitWorkflowReport(db, clock, first.runId, {
    content: "资料整理好了",
  });
  expect(
    submitWorkflowReport(db, clock, first.runId, { content: "重复" }),
  ).toBe(message);
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='workflow'",
    ),
  ).toHaveLength(1);
  expect(claim()).toHaveLength(1);
});

test("明确约定的稍后提醒及短时重试不受普通主动时段限制", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  const at = Date.parse("2026-12-06T21:59:40+08:00");
  actOnLifeItem(db, clock, "A", item().id, { action: "snooze", until: at });
  clock.time = at;
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  const d = claim()[0]!;
  expect(d).toBeDefined();
  finishDelivery(db, clock, d.id, d.attempts, "retry");
  clock.time += 31000;
  expect(claim()).toHaveLength(1);
});

test("合并提醒中知道一件不等于全部已读，完成只撤掉待发消息的对应部分", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest([source(), source("other")]);
  const first = item();
  const published = publishLifeReminder(db, clock, first.id, 1)!;
  actOnLifeItem(db, clock, "A", first.id, { action: "acknowledge" });
  expect(
    db.queryOne("SELECT read_at FROM notification_deliveries")?.read_at,
  ).toBeNull();
  actOnLifeItem(db, clock, "A", first.id, { action: "done" });
  const message = db.queryOne<{ content: string }>(
    "SELECT content FROM messages WHERE id=?",
    [published.id],
  )!;
  expect(message.content).not.toContain(first.title + " —");
  expect(claim()).toHaveLength(1);
});

test("旧部署的稍后计划迁移为候选时保持原时间", async () => {
  const { db, clock, ingest, item } = setup();
  ingest();
  const i = item();
  db.exec("DELETE FROM notification_candidates");
  db.exec("UPDATE scheduled_jobs SET run_at=?,payload_json=? WHERE id=?", [
    start + 3600000,
    JSON.stringify({
      itemId: i.id,
      memberId: "A",
      revision: 1,
      requested: true,
    }),
    "life-item:" + i.id,
  ]);
  const { migrateLifeNotificationPlans } = await import("../src/life/store");
  migrateLifeNotificationPlans(db, clock);
  migrateLifeNotificationPlans(db, clock);
  expect(db.query("SELECT * FROM notification_candidates")).toHaveLength(1);
  expect(
    db.queryOne("SELECT not_before FROM notification_candidates")?.not_before,
  ).toBe(start + 3600000);
});

test("进程中断后的租约恢复有次数上限，旧轮次不能继续发给另一设备", () => {
  const { db, clock, ingest, item, claim } = setup();
  ingest();
  publishLifeReminder(db, clock, item().id, 1);
  const first = claim()[0]!;
  expect(notificationDeliveryCurrent(db, clock, first)).toBe(true);
  clock.time += 60001;
  const second = claim()[0]!;
  expect(second.attempts).toBe(2);
  expect(notificationDeliveryCurrent(db, clock, first)).toBe(false);
  expect(notificationDeliveryCurrent(db, clock, second)).toBe(true);
  for (let n = 3; n <= 5; n++) {
    clock.time += 60001;
    expect(claim()[0]?.attempts).toBe(n);
  }
  clock.time += 60001;
  expect(claim()).toHaveLength(0);
  expect(
    db.queryOne("SELECT status FROM notification_deliveries")?.status,
  ).toBe("failed");
});
