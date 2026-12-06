import { expect, test } from "bun:test";
import { scenario } from "../eval/fixture";
import {
  beginLifeConnection,
  ingestLifeDocuments,
  lifeOverview,
  disconnectLife,
  publishLifeReminder,
  actOnLifeItem,
  setLifeCategories,
  lifeConnection,
  lifeNotificationCurrent,
} from "../src/life/store";
import { setProactive, updateTimezone } from "../src/household/attention";
import { explicitLifeDate, extractLifeCandidates } from "../src/life/extract";
import { ToolFactory } from "../src/tools";
const date = Date.parse("2026-12-07T10:00:00+08:00");
function setup() {
  const s = scenario();
  s.clock.time = Date.parse("2026-12-06T10:00:00+08:00");
  updateTimezone(s.db, s.clock.now(), "A", "Asia/Shanghai");
  setProactive(s.db, s.clock.now(), "A", true);
  const c = beginLifeConnection(s.db, s.clock, "A", {
    provider: "notion",
    consent: true,
    scope: { notionPages: ["0".repeat(32)] },
  });
  s.db.exec("UPDATE life_connections SET status='active' WHERE id=?", [c.id]);
  return { ...s, c: lifeConnection(s.db, "A", c.id) };
}
function doc(dueAt = date, version = "v1") {
  return {
    externalId: "page",
    title: "MAT202 作业",
    body: "提交日期: 2026-12-07 10:00",
    url: "https://notion.so/page",
    version,
    deleted: false,
    candidates: [
      {
        key: "mat202",
        title: "MAT202 作业",
        category: "course",
        dueAt,
        dateOnly: false,
        status: "open",
        evidence: "提交日期: 2026-12-07 10:00",
      },
    ],
  };
}
test("授权范围与本人隔离：连接不自动暴露给伴侣/群聊工具", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  expect(lifeOverview(db, "B").items).toHaveLength(0);
  expect(() => lifeConnection(db, "B", c.id)).toThrow();
  const kit = new ToolFactory(db, clock).build({
    role: "router",
    view: { scope: "group", viewerMemberId: "A" },
    run: {},
  });
  expect(kit.definitions.some((x) => x.function.name.includes("life_"))).toBe(
    false,
  );
  expect(() =>
    beginLifeConnection(db, clock, "A", {
      provider: "gmail",
      consent: true,
      scope: {},
    }),
  ).toThrow();
});
test("来源入库、到时发布、重复扫描只发一次；推送正文不在此处生成", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const item = lifeOverview(db, "A").items[0]!;
  expect(publishLifeReminder(db, clock, item.id, 1)?.memberId).toBe("A");
  expect(publishLifeReminder(db, clock, item.id, 1)).toBeUndefined();
  ingestLifeDocuments(db, clock, c, [doc()]);
  expect(
    db.query("SELECT * FROM scheduled_jobs WHERE kind='life_reminder'"),
  ).toHaveLength(0);
});
test("改期保留原消息并标记更正，旧修订无法发布", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  const msg = publishLifeReminder(db, clock, id, 1)!;
  ingestLifeDocuments(db, clock, c, [doc(date + 86400000, "v2")]);
  expect(
    db.queryOne("SELECT content FROM messages WHERE id=?", [msg.id])?.content,
  ).toContain("MAT202");
  expect(
    db.queryOne(
      "SELECT review_state FROM message_feedback WHERE message_id=?",
      [msg.id],
    )?.review_state,
  ).toBe("corrected");
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  expect(
    db.queryOne("SELECT run_at FROM scheduled_jobs WHERE id=?", [
      "life-item:" + id,
    ])?.run_at,
  ).toBe(date);
});
test("用户完成优先于旧同步和后续来源变化，其他成员不能操作", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  expect(() => actOnLifeItem(db, clock, "B", id, { action: "done" })).toThrow();
  actOnLifeItem(db, clock, "A", id, { action: "done" });
  ingestLifeDocuments(db, clock, c, [doc(date + 86400000, "v2")]);
  expect(lifeOverview(db, "A").items[0]!.status).toBe("done");
  expect(publishLifeReminder(db, clock, id, 2)).toBeUndefined();
});
test("断开清除导入资料、相关历史消息和作业；晚到同步不能复活", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  const msg = publishLifeReminder(db, clock, id, 1)!;
  disconnectLife(db, clock, "A", c.id);
  expect(ingestLifeDocuments(db, clock, c, [doc()])).toBe(false);
  expect(db.query("SELECT * FROM life_documents")).toHaveLength(0);
  expect(
    db.queryOne("SELECT content FROM messages WHERE id=?", [msg.id])?.content,
  ).toBe("");
  expect(lifeConnection(db, "A", c.id).credentials_json).toBeNull();
});
test("无日期、过期、不允许类别、关闭主动联系、源过期均不发", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  setLifeCategories(db, clock, "A", c.id, []);
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  setLifeCategories(db, clock, "A", c.id, ["course"]);
  setProactive(db, clock.now(), "A", false);
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  setProactive(db, clock.now(), "A", true);
  clock.time += 2 * 3600000;
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  ingestLifeDocuments(db, clock, c, [
    { ...doc(), candidates: [{ ...doc().candidates[0]!, dueAt: null }] },
  ]);
  expect(publishLifeReminder(db, clock, id, 2)).toBeUndefined();
});
test("稍后提醒必须在截止前；静默时段延迟到活跃窗口", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  expect(() =>
    actOnLifeItem(db, clock, "A", id, { action: "snooze", until: date + 1 }),
  ).toThrow();
  clock.time = Date.parse("2026-12-06T23:00:00+08:00");
  ingestLifeDocuments(db, clock, c, [doc()]);
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  expect(
    db.queryOne("SELECT run_at FROM scheduled_jobs WHERE id=?", [
      "life-item:" + id,
    ])?.run_at,
  ).toBe(Date.parse("2026-12-07T09:00:00+08:00"));
});
test("显式日期拒绝无年份、多个日期和不存在的日期，日期无时间不假装精确", () => {
  expect(explicitLifeDate("2026-02-30", "Asia/Shanghai")).toBeNull();
  expect(explicitLifeDate("12月7日", "Asia/Shanghai")).toBeNull();
  expect(
    explicitLifeDate("2026-12-07 到 2026-12-09", "Asia/Shanghai"),
  ).toBeNull();
  expect(explicitLifeDate("2026-12-07", "Asia/Shanghai")?.dateOnly).toBe(true);
  expect(explicitLifeDate("2026-12-07T10:00:00+08:00", "UTC")?.at).toBe(date);
});
test("模型引文必须存在于来源，时间必须在引文中；不调用工具", async () => {
  const candidates = await extractLifeCandidates(
    async (_messages, opts) => {
      expect(opts.tools).toBeUndefined();
      return {
        calls: [],
        text: JSON.stringify([
          {
            title: "编造",
            category: "course",
            status: "open",
            evidence: "不存在",
            dates: [{ quote: "2026-12-07", role: "deadline" }],
          },
          {
            title: "作业",
            category: "course",
            status: "open",
            evidence: "作业明天交",
            dates: [{ quote: "明天", role: "deadline" }],
          },
        ]),
      };
    },
    "作业明天交",
    "Asia/Shanghai",
    new AbortController().signal,
  );
  expect(candidates).toHaveLength(1);
  expect(candidates[0]!.dueAt).toBeNull();
});

test("同到期事项合并；改期保留原文并提供各事项正确内容", () => {
  const { db, clock, c } = setup();
  const second = {
    ...doc(),
    externalId: "other",
    candidates: [
      { ...doc().candidates[0]!, key: "sof108", title: "SOF108 作业" },
    ],
  };
  ingestLifeDocuments(db, clock, c, [doc(), second]);
  const first = lifeOverview(db, "A").items.find(
    (i) => i.title === "MAT202 作业",
  )!;
  const published = publishLifeReminder(db, clock, first.id, 1)!;
  expect(
    db.queryOne("SELECT content FROM messages WHERE id=?", [published.id])
      ?.content,
  ).toContain("SOF108");
  expect(
    db.query("SELECT * FROM scheduled_jobs WHERE kind='life_reminder'"),
  ).toHaveLength(0);
  ingestLifeDocuments(db, clock, c, [doc(date + 86400000, "v2")]);
  const content = db.queryOne("SELECT content FROM messages WHERE id=?", [
    published.id,
  ])?.content;
  expect(content).toContain("SOF108");
  expect(content).toContain("MAT202");
  const correction = db.queryOne<{ corrected_content: string }>(
    "SELECT corrected_content FROM message_feedback WHERE message_id=?",
    [published.id],
  )!.corrected_content;
  expect(correction).toContain("MAT202");
  expect(correction).toContain("SOF108");
  expect(lifeNotificationCurrent(db, clock, published.id, "A")).toBe(true);
  disconnectLife(db, clock, "A", c.id);
  expect(lifeNotificationCurrent(db, clock, published.id, "A")).toBe(false);
});
test("不同来源日期冲突有可见状态；本人选定后恢复调度", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [
    doc(),
    { ...doc(date + 86400000), externalId: "other" },
  ]);
  const items = lifeOverview(db, "A").items;
  expect(items.every((i) => i.status === "needs_review")).toBe(true);
  const first = items.find((i) => i.dueAt === date)!;
  expect(publishLifeReminder(db, clock, first.id, 1)).toBeUndefined();
  expect(() =>
    actOnLifeItem(db, clock, "B", first.id, { action: "use" }),
  ).toThrow();
  actOnLifeItem(db, clock, "A", first.id, { action: "use" });
  expect(
    lifeOverview(db, "A").items.find((i) => i.id === first.id)?.status,
  ).toBe("open");
  expect(publishLifeReminder(db, clock, first.id, 1)).toBeDefined();
});
test("明确稍后提醒不占自动开口名额；发送前完成或关闭类别会拦截推送", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  publishLifeReminder(db, clock, id, 1);
  actOnLifeItem(db, clock, "A", id, {
    action: "snooze",
    until: clock.now() + 3600000,
  });
  expect(publishLifeReminder(db, clock, id, 1)).toBeUndefined();
  clock.time += 3600000;
  ingestLifeDocuments(db, clock, c, [doc()]);
  const published = publishLifeReminder(db, clock, id, 1)!;
  expect(published.requested).toBe(true);
  expect(lifeNotificationCurrent(db, clock, published.id, "A")).toBe(true);
  setLifeCategories(db, clock, "A", c.id, []);
  expect(lifeNotificationCurrent(db, clock, published.id, "A")).toBe(false);
  setLifeCategories(db, clock, "A", c.id, ["course"]);
  actOnLifeItem(db, clock, "A", id, { action: "done" });
  expect(lifeNotificationCurrent(db, clock, published.id, "A")).toBe(false);
});

test("时间格式不完整或带未支持后缀不得退回日期；ISO 毫秒时区保留", () => {
  expect(explicitLifeDate("2026-12-07 10:99", "Asia/Shanghai")).toBeNull();
  expect(explicitLifeDate("2026-12-07 10:00 PM", "Asia/Shanghai")).toBeNull();
  expect(
    explicitLifeDate("2026-12-07T02:00:00.000Z", "Asia/Shanghai")?.at,
  ).toBe(date);
});

test("设置刷新保留本人稍后时间；日期冲突时拒绝稍后", () => {
  const { db, clock, c } = setup();
  ingestLifeDocuments(db, clock, c, [doc()]);
  const id = lifeOverview(db, "A").items[0]!.id;
  actOnLifeItem(db, clock, "A", id, {
    action: "snooze",
    until: clock.now() + 3600000,
  });
  setLifeCategories(db, clock, "A", c.id, ["course", "travel"]);
  const scheduled = db.queryOne<{ run_at: number; payload_json: string }>(
    "SELECT run_at,payload_json FROM scheduled_jobs WHERE id=?",
    ["life-item:" + id],
  )!;
  expect(scheduled.run_at).toBe(clock.now() + 3600000);
  expect(JSON.parse(scheduled.payload_json).requested).toBe(true);
  ingestLifeDocuments(db, clock, c, [
    { ...doc(date + 86400000), externalId: "conflict" },
  ]);
  expect(() =>
    actOnLifeItem(db, clock, "A", id, {
      action: "snooze",
      until: clock.now() + 3600000,
    }),
  ).toThrow();
});

async function extracted(evidence: string, dates: unknown[], extra: Record<string, unknown> = {}) {
  return extractLifeCandidates(async () => ({ calls: [], text: JSON.stringify([{
    title: "ABC101 补课", category: "course", status: "open", evidence, dates, ...extra,
  }]) }), evidence, "Asia/Shanghai", new AbortController().signal);
}
test("发布日期和审批邮件时间即使被模型错标也不能当截止；同段真正截止保留", async () => {
  const evidence = "2027-03-01 小组作业已发布，2027-03-08 18:00 截止。";
  const result = await extracted(evidence, [
    { quote: "2027-03-01", role: "deadline" },
    { quote: "2027-03-08 18:00", role: "deadline" },
  ]);
  expect(result[0]!.dueAt).toBe(Date.parse("2027-03-08T18:00:00+08:00"));
  const approval = "老师于 2027-03-01T15:30:00.000+08:00 发邮件确认批准，并请尽快提交申请。";
  expect((await extracted(approval, [{ quote: "2027-03-01T15:30:00.000+08:00", role: "event" }]))[0]!.dueAt).toBeNull();
  expect((await extracted("材料日期 2027-03-01", [{ quote: "2027-03-01", role: "reference" }]))[0]!.dueAt).toBeNull();
});
test("三次补课独立排期、排序不影响身份、重复同步与完成状态稳定", async () => {
  const quotes = ["2027-03-07T20:00:00.000+08:00", "2027-03-24T20:00:00.000+08:00", "2027-03-28T20:00:00.000+08:00"];
  const evidence = "ABC101 补课：" + quotes.join("、") + "，三次均在A1教室。";
  const dates = quotes.map(quote => ({ quote, role: "event" }));
  const first = await extracted(evidence, dates, { series: true });
  const second = await extracted(evidence, dates.toReversed(), { series: true });
  expect(first).toHaveLength(3);
  expect(new Set(first.map(c => c.key)).size).toBe(3);
  expect(first.map(c => c.key).sort()).toEqual(second.map(c => c.key).sort());
  const { db, clock, c } = setup();
  const source = { ...doc(), body: evidence, candidates: first };
  ingestLifeDocuments(db, clock, c, [source]);
  const before = lifeOverview(db, "A").items;
  expect(before.filter(i => i.nextReminderAt !== null)).toHaveLength(3);
  actOnLifeItem(db, clock, "A", before[0]!.id, { action: "done" });
  ingestLifeDocuments(db, clock, c, [{ ...source, candidates: second }]);
  const after = lifeOverview(db, "A").items;
  expect(after.map(i => i.id).sort()).toEqual(before.map(i => i.id).sort());
  expect(after.find(i => i.id === before[0]!.id)!.status).toBe("done");
});
test("开始结束区间只排开始；分开的日期时刻可拼接但不得补造时刻", async () => {
  const evidence = "ABC101 补课：2027-03-07（周日）14:00–16:00。";
  const result = await extracted(evidence, [{ quote: "2027-03-07", role: "event", timeQuote: "14:00" }]);
  expect(result).toHaveLength(1);
  expect(result[0]!.dueAt).toBe(Date.parse("2027-03-07T14:00:00+08:00"));
  expect(result[0]!.dateOnly).toBe(false);
  expect((await extracted(evidence, [{ quote: "2027-03-07", role: "event", timeQuote: "13:00" }]))[0]!.dueAt).toBeNull();
  expect((await extracted(evidence, [{ quote: "2027-03-07", role: "unknown" }]))[0]!.dueAt).toBeNull();
});
test("非多场日期冲突保持待核；无年份不推断；相同场次重复引用只生成一次", async () => {
  const evidence = "补课可能在2027-03-07或2027-03-08，也有旧通知写3月9日。";
  expect((await extracted(evidence, [{ quote: "2027-03-07", role: "event" }, { quote: "2027-03-08", role: "event" }]))[0]!.dueAt).toBeNull();
  expect((await extracted(evidence, [{ quote: "3月9日", role: "event" }]))[0]!.dueAt).toBeNull();
  const same = { quote: "2027-03-07", role: "event" };
  expect(await extracted(evidence, [same, same], { series: true })).toHaveLength(1);
});

test("ISO省略毫秒或重复提供时间仍须与原文一致；区间结束不可当开始", async () => {
  const evidence = "补课 2027-03-07T20:00:00.000+08:00 → 2027-03-07T22:00:00.000+08:00。";
  const result = await extracted(evidence, [{ quote: "2027-03-07T20:00:00+08:00", role: "event", timeQuote: "20:00" }]);
  expect(result[0]!.dueAt).toBe(Date.parse("2027-03-07T20:00:00+08:00"));
  expect((await extracted(evidence, [{ quote: "2027-03-07T22:00:00.000+08:00", role: "event" }]))[0]!.dueAt).toBe(result[0]!.dueAt);
  expect((await extracted(evidence, [{ quote: "2027-03-07T19:00:00+08:00", role: "event" }]))[0]!.dueAt).toBeNull();
});
test("明确三次补课原文日期列表可弥补模型遗漏场次，范围与改期不拆", async () => {
  const evidence = "ABC101 补课 · 2027-03-07T20:00:00.000+08:00、2027-03-24T20:00:00.000+08:00、2027-03-28T20:00:00.000+08:00，三次都在A1。";
  expect(await extracted(evidence, [{ quote: "2027-03-07T20:00:00.000+08:00", role: "event" }])).toHaveLength(3);
  const range = "两次补课原先2027-03-07改到2027-03-08。";
  expect(await extracted(range, [{ quote: "2027-03-08", role: "event" }])).toHaveLength(1);
});
