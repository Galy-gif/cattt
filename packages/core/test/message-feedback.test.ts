import { expect, test } from "bun:test";
import { scenario } from "../eval/fixture";
import {
  beginLifeConnection,
  lifeConnection,
  ingestLifeDocuments,
  lifeOverview,
  publishLifeReminder,
  correctLifeItem,
  actOnLifeItem,
} from "../src/life/store";
import { feedbackMessage } from "../src/notifications/feedback";
import {
  getNotificationPreferences,
  saveNotificationPreferences,
  preferredWindow,
} from "../src/notifications/preferences";
import { projectMessage } from "../src/notifications/message-state";
import { setProactive } from "../src/household/attention";
import {
  claimDeliveries,
  finishDelivery,
  offerNotification,
  attachNotification,
} from "../src/notifications/store";
import { notificationCurrent } from "../src/household/notification-control";
import { insertMessage } from "../src/storage/messages";
const start = Date.parse("2026-12-06T10:00:00+08:00");
function setup() {
  const s = scenario();
  s.clock.time = start;
  setProactive(s.db, start, "A", true);
  const c = beginLifeConnection(s.db, s.clock, "A", {
    provider: "notion",
    consent: true,
    scope: { notionPages: ["0".repeat(32)] },
  });
  s.db.exec("UPDATE life_connections SET status='active' WHERE id=?", [c.id]);
  const conn = lifeConnection(s.db, "A", c.id);
  const doc = (due = start + 86400000, version = "v1") => ({
    externalId: "page",
    title: "作业",
    body: "截止 " + new Date(due).toISOString(),
    url: "https://notion.so/page",
    version,
    candidates: [
      {
        key: "homework",
        title: "作业",
        category: "course",
        dueAt: due,
        dateOnly: false,
        status: "open",
        evidence: "截止 " + new Date(due).toISOString(),
      },
    ],
  });
  ingestLifeDocuments(s.db, s.clock, conn, [doc()]);
  const item = lifeOverview(s.db, "A").items[0]!;
  const message = publishLifeReminder(s.db, s.clock, item.id, 1)!;
  return { ...s, conn, doc, item, message };
}
test("一键报错即暂停；重复反馈幂等，旧版本同步不能恢复；权限按接收者隔离", () => {
  const { db, clock, item, message, conn, doc } = setup();
  expect(() =>
    feedbackMessage(db, clock, "B", message.id, "incorrect"),
  ).toThrow();
  expect(
    feedbackMessage(db, clock, "A", message.id, "incorrect").notice,
  ).toContain("将核查");
  feedbackMessage(db, clock, "A", message.id, "incorrect");
  expect(
    db.query("SELECT * FROM scheduled_jobs WHERE kind='message_review'"),
  ).toHaveLength(1);
  expect(
    db.queryOne("SELECT * FROM scheduled_jobs WHERE id=?", [
      "life-item:" + item.id,
    ]),
  ).toBeNull();
  ingestLifeDocuments(db, clock, conn, [doc()]);
  expect(lifeOverview(db, "A").items[0]!.status).toBe("needs_correction");
  expect(projectMessage(db, "A", { id: message.id }).review_state).toBe(
    "pending",
  );
  expect(
    claimDeliveries(db, clock, [], (c) => notificationCurrent(db, clock, c)),
  ).toHaveLength(0);
});
test("隐藏只影响自己，可撤销；不完成、不停止、不取消提醒", () => {
  const { db, clock, item, message } = setup();
  feedbackMessage(db, clock, "A", message.id, "hide");
  expect(projectMessage(db, "A", { id: message.id }).hidden).toBe(true);
  expect(projectMessage(db, "B", { id: message.id }).hidden).toBe(false);
  expect(lifeOverview(db, "A").items[0]!.status).toBe("open");
  expect(
    db.queryOne("SELECT status FROM notification_deliveries")?.status,
  ).toBe("pending");
  feedbackMessage(db, clock, "A", message.id, "undo_hide");
  expect(projectMessage(db, "A", { id: message.id }).hidden).toBe(false);
  feedbackMessage(db, clock, "A", message.id, "hide");
  clock.time += 16000;
  expect(() =>
    feedbackMessage(db, clock, "A", message.id, "undo_hide"),
  ).toThrow();
});
test("聊天纠错事务更新事实并重排；旧同步不能覆盖；没有额外更正推送", () => {
  const { db, clock, item, message, conn, doc } = setup();
  feedbackMessage(db, clock, "A", message.id, "incorrect");
  const result = correctLifeItem(db, clock, "A", item.id, {
    dueAt: start + 3 * 86400000,
  });
  expect(result).toMatchObject({
    factsUpdated: true,
    oldRemindersCancelled: true,
    nextReminderAt: start + 2 * 86400000,
  });
  expect(projectMessage(db, "A", { id: message.id }).review_state).toBe(
    "corrected",
  );
  ingestLifeDocuments(db, clock, conn, [doc(start + 86400000, "v2")]);
  expect(lifeOverview(db, "A").items[0]!.dueAt).toBe(start + 3 * 86400000);
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='correction'",
    ),
  ).toHaveLength(0);
  expect(() =>
    correctLifeItem(db, clock, "B", item.id, { title: "越权" }),
  ).toThrow();
});
test("修改失败整体回滚，不会只改事实却保留旧提醒", () => {
  const { db, clock, item } = setup();
  const exec = db.exec.bind(db);
  db.exec = ((sql: string, args?: any[]) => {
    if (sql.startsWith("INSERT INTO message_correction_audit"))
      throw new Error("disk failure");
    return exec(sql, args);
  }) as typeof db.exec;
  expect(() =>
    correctLifeItem(db, clock, "A", item.id, { dueAt: start + 3 * 86400000 }),
  ).toThrow("disk failure");
  db.exec = exec;
  expect(lifeOverview(db, "A").items[0]!.dueAt).toBe(start + 86400000);
  expect(
    db.queryOne("SELECT status FROM notification_candidates")?.status,
  ).toBe("published");
});
test("来源核查只有新证据和实际事实变化才解除暂停并给出更正", () => {
  const { db, clock, item, message, conn, doc } = setup();
  feedbackMessage(db, clock, "A", message.id, "incorrect");
  ingestLifeDocuments(db, clock, conn, [doc(start + 86400000, "v2")]);
  expect(projectMessage(db, "A", { id: message.id }).review_state).toBe(
    "pending",
  );
  ingestLifeDocuments(db, clock, conn, [doc(start + 3 * 86400000, "v3")]);
  expect(projectMessage(db, "A", { id: message.id }).review_state).toBe(
    "corrected",
  );
  expect(lifeOverview(db, "A").items[0]!.status).toBe("open");
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='correction'",
    ),
  ).toHaveLength(1);
  ingestLifeDocuments(db, clock, conn, [doc(start + 3 * 86400000, "v3")]);
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='correction'",
    ),
  ).toHaveLength(1);
});
test("停止提醒不算完成；稍后只改提醒时间，明确夜间约定保持原时刻", () => {
  const { db, clock, item, message } = setup();
  const until = Date.parse("2026-12-06T23:00:00+08:00");
  actOnLifeItem(db, clock, "A", item.id, { action: "snooze", until });
  expect(lifeOverview(db, "A").items[0]!.dueAt).toBe(start + 86400000);
  expect(lifeOverview(db, "A").items[0]!.nextReminderAt).toBe(until);
  feedbackMessage(db, clock, "A", message.id, "stop");
  expect(lifeOverview(db, "A").items[0]!.status).toBe("dismissed");
  expect(
    db.queryOne("SELECT * FROM scheduled_jobs WHERE id=?", [
      "life-item:" + item.id,
    ]),
  ).toBeNull();
});
test("可调跨午夜窗口按分钟判断；无效偏好被拒绝", () => {
  const { db } = setup();
  saveNotificationPreferences(db, "A", {
    startMinute: 22 * 60,
    endMinute: 7 * 60,
  });
  expect(
    preferredWindow(db, "A", Date.parse("2026-12-06T23:30:00+08:00")),
  ).toBe(Date.parse("2026-12-06T23:30:00+08:00"));
  expect(preferredWindow(db, "A", start)).toBe(
    Date.parse("2026-12-06T22:00:00+08:00"),
  );
  expect(() =>
    saveNotificationPreferences(db, "A", { dailyLimit: -1 }),
  ).toThrow();
  saveNotificationPreferences(db, "A", { startMinute: 0, endMinute: 0 });
  expect(preferredWindow(db, "A", start)).toBe(start);
});
test("主动额度与明确提醒分开；重试只占一次；超限不堆到明天", () => {
  const { db, clock, dm } = setup();
  db.exec("UPDATE notification_candidates SET status='cancelled'");
  db.exec("UPDATE notification_deliveries SET status='cancelled'");
  saveNotificationPreferences(db, "A", {
    dailyLimit: 1,
    minIntervalMinutes: 0,
  });
  function offer(category: "reminder" | "life", id: string) {
    const m = insertMessage(
      db,
      clock,
      { id: dm("A"), owner_member_id: "A" },
      null,
      id,
      "done",
      null,
      null,
    );
    const c = offerNotification(db, clock, {
      key: id,
      member: "A",
      conversation: dm("A"),
      sourceKind: "test",
      sourceId: id,
      version: "1",
      category,
      reason: "test",
      notBefore: clock.now(),
      expiresAt: clock.now() + 86400000,
      requiresProactive: false,
    })!;
    attachNotification(db, clock, c, m.id, { kind: "reminder" });
  }
  const claim = () => claimDeliveries(db, clock, [], () => true);
  offer("reminder", "explicit");
  let d = claim()[0]!;
  finishDelivery(db, clock, d.id, d.attempts, "accepted");
  offer("life", "automatic");
  d = claim()[0]!;
  expect(d).toBeDefined();
  finishDelivery(db, clock, d.id, d.attempts, "retry");
  clock.time += 31000;
  expect(claim()[0]!.id).toBe(d.id);
  offer("life", "overlimit");
  expect(claim()).toHaveLength(0);
  expect(
    db.queryOne(
      "SELECT status FROM notification_deliveries ORDER BY rowid DESC LIMIT 1",
    )?.status,
  ).toBe("in_app");
});
test("少一些只记录对应类别；明确提醒不受影响，系统通知关闭则不请求推送", () => {
  const { db, clock, message, item } = setup();
  feedbackMessage(db, clock, "A", message.id, "less");
  expect(
    db.queryOne("SELECT category FROM notification_category_preferences")
      ?.category,
  ).toBe("life:course");
  actOnLifeItem(db, clock, "A", item.id, {
    action: "snooze",
    until: clock.now() + 60000,
  });
  saveNotificationPreferences(db, "A", { pushEnabled: false });
  expect(getNotificationPreferences(db, "A").pushEnabled).toBe(false);
  expect(claimDeliveries(db, clock, [], () => true)).toHaveLength(0);
});

test("一批来源同时纠正合并消息的多个事项，只发送一条完整更正", () => {
  const { db, clock, conn, doc } = setup();
  const source = (key: string, due: number, version: string) => ({
    ...doc(due, version),
    externalId: key,
    candidates: doc(due, version).candidates.map((c) => ({
      ...c,
      key,
      title: key,
    })),
  });
  ingestLifeDocuments(db, clock, conn, [
    source("课程甲", start + 86400000, "v1"),
    source("课程乙", start + 86400000, "v1"),
  ]);
  const first = lifeOverview(db, "A").items.find((i) => i.title === "课程甲")!;
  const original = publishLifeReminder(db, clock, first.id, 1)!;
  expect(
    db.queryOne<{ content: string }>(
      "SELECT content FROM messages WHERE id=?",
      [original.id],
    )!.content,
  ).toContain("课程乙");
  ingestLifeDocuments(db, clock, conn, [
    source("课程甲", start + 3 * 86400000, "v2"),
    source("课程乙", start + 4 * 86400000, "v2"),
  ]);
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='correction' AND source_id=?",
      [original.id],
    ),
  ).toHaveLength(1);
  const correction = projectMessage(db, "A", {
    id: original.id,
  }).corrected_content!;
  expect(correction).toContain("课程甲");
  expect(correction).toContain("课程乙");
});

test("减少类别会重排已存在的普通提醒，明确约定的提醒保持原时间", () => {
  const { db, clock, conn, doc, message } = setup();
  const other = {
    ...doc(start + 3 * 86400000),
    externalId: "other",
    candidates: doc(start + 3 * 86400000).candidates.map((c) => ({
      ...c,
      key: "other",
    })),
  };
  ingestLifeDocuments(db, clock, conn, [other]);
  const item = lifeOverview(db, "A").items.find(
    (i) => i.dueAt === start + 3 * 86400000,
  )!;
  actOnLifeItem(db, clock, "A", item.id, {
    action: "snooze",
    until: start + 3600000,
  });
  feedbackMessage(db, clock, "A", message.id, "less");
  expect(
    lifeOverview(db, "A").items.find((i) => i.id === item.id)!.nextReminderAt,
  ).toBe(start + 3600000);
});

test("停止事项后来源改期只更新原消息状态，不另发更正通知", () => {
  const { db, clock, conn, doc, message } = setup();
  feedbackMessage(db, clock, "A", message.id, "stop");
  ingestLifeDocuments(db, clock, conn, [doc(start + 3 * 86400000, "v2")]);
  expect(
    db.query(
      "SELECT * FROM notification_candidates WHERE source_kind='correction'",
    ),
  ).toHaveLength(0);
  expect(lifeOverview(db, "A").items[0]!.status).toBe("dismissed");
});

test("聊天可纠正地点等安排，旧同步不覆盖，日期和提醒时间保持各自含义", () => {
  const { db, clock, item, message, conn, doc } = setup();
  correctLifeItem(db, clock, "A", item.id, {
    details: "地点改为图书馆三楼",
    dueAt: start + 3 * 86400000,
  });
  ingestLifeDocuments(db, clock, conn, [doc(start + 86400000, "v2")]);
  const updated = lifeOverview(db, "A").items[0]!;
  expect(updated.details).toBe("地点改为图书馆三楼");
  expect(updated.dueAt).toBe(start + 3 * 86400000);
  expect(
    projectMessage(db, "A", { id: message.id }).corrected_content,
  ).toContain("图书馆三楼");
});

test("更正通知本身再被报错时，同样暂停其原事项，不只标记新消息", () => {
  const { db, clock, conn, doc, item } = setup();
  ingestLifeDocuments(db, clock, conn, [doc(start + 3 * 86400000, "v2")]);
  const notice = db.queryOne<{ message_id: string }>(
    "SELECT message_id FROM notification_candidates WHERE source_kind='correction'",
  )!;
  feedbackMessage(db, clock, "A", notice.message_id, "incorrect");
  expect(lifeOverview(db, "A").items[0]!.status).toBe("needs_correction");
  expect(projectMessage(db, "A", { id: notice.message_id }).review_state).toBe(
    "pending",
  );
  correctLifeItem(db, clock, "A", item.id, { dueAt: start + 4 * 86400000 });
  expect(projectMessage(db, "A", { id: notice.message_id }).review_state).toBe(
    "corrected",
  );
  expect(
    db.queryOne(
      "SELECT status FROM notification_candidates WHERE message_id=?",
      [notice.message_id],
    )?.status,
  ).toBe("cancelled");
});
