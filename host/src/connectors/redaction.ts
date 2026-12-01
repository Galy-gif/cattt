import { createHash } from "node:crypto";
import type {
  ConnectorSignalKind,
  ConnectorVisibilityMode,
  RawConnectorItemInput,
} from "./types.ts";

export interface DerivedRedactedSignal {
  signalKind: ConnectorSignalKind;
  startsAt: number | null;
  endsAt: number | null;
  redactedLabel: string;
}

export interface DerivedSharedLifeFact {
  summary: string;
  subjectKind: "joint" | "member";
}

const TRAVEL_HINT = /航班|机票|登机|高铁|动车|火车|车次|出差|酒店|入住|退房|flight|airline|hotel|check-?in/iu;
const DEADLINE_HINT = /退改|取消截止|免费取消|截单|截止|deadline|refund/iu;
const PRIVATE_WORK_HINT = /裁员|保密|薪资|绩效|面试|1on1|1:1|评审|客户|项目|周会|站会|复盘|晋升|汇报|合同|法务|nda|confidential/iu;
const JOINT_LIFE_HINT = /双人|两人|一起|共同|家政|水电|燃气|房租|物业|酒店|机票|高铁|航班|约会|晚饭|晚餐|体检|旅行|旅游/iu;

/** 确定性匿名键：用于跨机同步 L2 信号去重，不暴露原始 external_id。 */
export function rawSignalKey(accountId: string, externalId: string): string {
  return createHash("sha256").update(`${accountId}\0${externalId}`).digest("hex").slice(0, 32);
}

/** 确定性内容哈希，用于跳过无变化的同步条目。 */
export function rawContentHash(item: RawConnectorItemInput): string {
  return createHash("sha256").update(JSON.stringify({
    item_kind: item.item_kind,
    title: item.title,
    body_text: item.body_text,
    start_at: item.start_at,
    end_at: item.end_at,
    metadata: item.metadata,
    deleted: item.deleted,
  })).digest("hex");
}

/**
 * 确定性 L1 → L2 脱敏转换器。
 * 严格约束：返回值绝对不包含原始会议标题、客户名、邮件正文或发件人隐私，只输出固定脱敏标签与时间窗。
 */
export function redactItemToSignal(item: RawConnectorItemInput): DerivedRedactedSignal | null {
  if (item.deleted) {
    return null;
  }
  const combined = `${item.title}\n${item.body_text}`;
  switch (item.item_kind) {
    case "calendar_event": {
      if (item.start_at === null && item.end_at === null) {
        return null;
      }
      const isTravel = TRAVEL_HINT.test(combined);
      return {
        signalKind: isTravel ? "travel" : "busy_window",
        startsAt: item.start_at,
        endsAt: item.end_at ?? (item.start_at !== null ? item.start_at + 60 * 60 * 1000 : null),
        redactedLabel: isTravel ? "外出行程" : "忙碌时段",
      };
    }
    case "email_travel": {
      const hasDeadline = DEADLINE_HINT.test(combined) || typeof item.metadata.refund_deadline_at === "number";
      const start = typeof item.metadata.refund_deadline_at === "number" && item.start_at === null
        ? item.metadata.refund_deadline_at
        : item.start_at;
      return {
        signalKind: hasDeadline && start !== null && item.end_at === null ? "deadline" : "travel",
        startsAt: start,
        endsAt: item.end_at,
        redactedLabel: hasDeadline && item.end_at === null ? "退改截止提醒" : "出行安排",
      };
    }
    case "email_bill":
      return {
        signalKind: "bill",
        startsAt: item.start_at,
        endsAt: item.end_at,
        redactedLabel: "账单到期提醒",
      };
    case "email_appointment":
      return {
        signalKind: "busy_window",
        startsAt: item.start_at,
        endsAt: item.end_at ?? (item.start_at !== null ? item.start_at + 60 * 60 * 1000 : null),
        redactedLabel: "预约安排",
      };
    case "email_delivery":
      return null;
    case "note":
      if (item.metadata.shared_life === true) {
        return {
          signalKind: "deadline",
          startsAt: item.start_at,
          endsAt: item.end_at,
          redactedLabel: "共享生活笔记",
        };
      }
      return null;
  }
}

/**
 * 确定性 L3 共享生活事实提取（仅在 visibilityMode === "shared_facts" 时运行）。
 * 工作私密会议/邮件一律拦截，不自动提升为 L3 共享事实。
 */
export function deriveSharedLifeFact(
  item: RawConnectorItemInput,
  visibilityMode: ConnectorVisibilityMode,
  scopeConfig: Record<string, unknown>,
): DerivedSharedLifeFact | null {
  if (visibilityMode !== "shared_facts" || item.deleted) {
    return null;
  }
  const combined = `${item.title}\n${item.body_text}`;
  if (PRIVATE_WORK_HINT.test(combined)) {
    return null;
  }
  if (item.item_kind === "email_travel") {
    const city = typeof item.metadata.destination === "string" ? item.metadata.destination.trim().slice(0, 40) : "";
    const deadline = typeof item.metadata.refund_deadline_label === "string"
      ? item.metadata.refund_deadline_label.trim().slice(0, 40)
      : "";
    const dateLabel = typeof item.metadata.date_label === "string"
      ? item.metadata.date_label.trim().slice(0, 32)
      : "";
    const parts = ["出行记录"];
    if (dateLabel) { parts.push(dateLabel); }
    if (city) { parts.push(city); }
    if (deadline) { parts.push(`退改截止 ${deadline}`); }
    if (parts.length === 1) {
      parts.push(item.title.replace(/\s+/g, " ").trim().slice(0, 60));
    }
    return { summary: parts.join(" · "), subjectKind: "joint" };
  }
  if (item.item_kind === "email_bill" && JOINT_LIFE_HINT.test(combined)) {
    const label = item.title.replace(/\s+/g, " ").trim().slice(0, 60);
    return { summary: `共同账单提醒：${label}`, subjectKind: "joint" };
  }
  if (item.item_kind === "calendar_event") {
    const sharedCalendars = Array.isArray(scopeConfig.shared_calendar_names)
      ? scopeConfig.shared_calendar_names.filter((name): name is string => typeof name === "string")
      : [];
    const calendarName = typeof item.metadata.calendar_name === "string" ? item.metadata.calendar_name : "";
    const explicitlyShared = item.metadata.shared_life === true
      || (calendarName.length > 0 && sharedCalendars.includes(calendarName));
    if (!explicitlyShared) {
      return null;
    }
    return {
      summary: `共享日程：${item.title.replace(/\s+/g, " ").trim().slice(0, 80)}`,
      subjectKind: "joint",
    };
  }
  if (item.item_kind === "note" && item.metadata.shared_life === true) {
    const title = item.title.replace(/\s+/g, " ").trim().slice(0, 80);
    return {
      summary: `共享笔记：${title}`,
      subjectKind: "joint",
    };
  }
  return null;
}

/** 格式化时间段用于脱敏冲突提醒与上下文（不调用 new Date / Date.now）。 */
export function formatTimeWindow(startsAt: number | null, endsAt: number | null, timeZone = "Asia/Shanghai"): string {
  if (startsAt === null) {
    return "待定时间";
  }
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const startLabel = formatter.format(startsAt);
  if (endsAt === null || endsAt <= startsAt) {
    return startLabel;
  }
  const timeOnly = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const sameDay = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(startsAt) === new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(endsAt);
  return sameDay ? `${startLabel}-${timeOnly.format(endsAt)}` : `${startLabel} 至 ${formatter.format(endsAt)}`;
}
