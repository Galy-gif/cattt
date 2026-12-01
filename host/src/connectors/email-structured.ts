import type {
  ConnectorAccountRecord,
  ConnectorAdapter,
  ConnectorRawItemKind,
  EmailScopeConfig,
  RawConnectorItemInput,
} from "./types.ts";

export interface RawEmailMessage {
  message_id: string;
  from: string;
  subject: string;
  body_text: string;
  received_at: number;
}

const TRAVEL_PATTERN = /航班|机票|登机|高铁|动车|12306|铁路|酒店|预订确认|入住|退房|携程|去哪儿|飞猪|航旅纵横|booking\.com|airbnb|flight|hotel/iu;
const BILL_PATTERN = /账单|还款日|应还|水电|燃气|物业费|房租|话费|电费|信用卡|invoice|statement|bill due/iu;
const APPOINTMENT_PATTERN = /预约成功|预约确认|挂号|体检|门诊|牙科|美容|理发|到店|appointment|reservation/iu;
const DELIVERY_PATTERN = /快递|取件码|丰巢|菜鸟|已签收|派送中|物流|运单号|顺丰|京东物流/iu;

const ISO_DATE_PATTERN = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[\sT]+(\d{1,2}):(\d{2}))?/u;
const REFUND_DEADLINE_PATTERN = /(?:免费取消|退改|取消截止)[^0-9\n]{0,12}(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?)/u;
const AMOUNT_PATTERN = /(?:¥|￥|RMB|CNY|\$)\s?(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i;
const DESTINATION_PATTERN = /(?:飞往|前往|入住|目的地[:：]?)\s*([\u4e00-\u9fa5A-Za-z]{2,12})/u;

function parseDateMatch(match: RegExpExecArray | null): { ms: number; label: string } | null {
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] ? Number(match[4]) : 9;
  const minute = match[5] ? Number(match[5]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }
  // 默认按东八区（UTC+8）换算，避免依赖本机时区
  const ms = Date.UTC(year, month - 1, day, hour - 8, minute, 0);
  const label = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}${match[4] ? ` ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` : ""}`;
  return { ms, label };
}

function classifyEmailCategory(
  subject: string,
  body: string,
  from: string,
): { category: "travel" | "bill" | "appointment" | "delivery"; itemKind: ConnectorRawItemKind } | null {
  const haystack = `${from}\n${subject}\n${body}`;
  if (TRAVEL_PATTERN.test(haystack)) {
    return { category: "travel", itemKind: "email_travel" };
  }
  if (BILL_PATTERN.test(haystack)) {
    return { category: "bill", itemKind: "email_bill" };
  }
  if (APPOINTMENT_PATTERN.test(haystack)) {
    return { category: "appointment", itemKind: "email_appointment" };
  }
  if (DELIVERY_PATTERN.test(haystack)) {
    return { category: "delivery", itemKind: "email_delivery" };
  }
  return null;
}

/**
 * 白名单结构化邮件解析器。
 * 严格约束：
 * 1. 若配置了 allowed_senders / allowed_subjects，仅放行命中白名单的邮件；
 * 2. 仅提取差旅、账单、预约、快递四类结构化邮件，普通工作/私密往来邮件直接丢弃，不进入 L1；
 * 3. 全程本机确定性解析，不把原始邮件发送给外部云端模型。
 */
export function parseStructuredEmail(
  message: RawEmailMessage,
  scope: EmailScopeConfig = {},
): RawConnectorItemInput | null {
  const fromLower = message.from.toLowerCase();
  const subjectLower = message.subject.toLowerCase();

  if (scope.allowed_senders && scope.allowed_senders.length > 0) {
    const matchedSender = scope.allowed_senders.some((pattern) => fromLower.includes(pattern.toLowerCase()));
    if (!matchedSender) {
      return null;
    }
  }
  if (scope.allowed_subjects && scope.allowed_subjects.length > 0) {
    const matchedSubject = scope.allowed_subjects.some((pattern) => subjectLower.includes(pattern.toLowerCase()));
    if (!matchedSubject) {
      return null;
    }
  }

  const classified = classifyEmailCategory(message.subject, message.body_text, message.from);
  if (!classified) {
    return null;
  }
  if (scope.categories && scope.categories.length > 0 && !scope.categories.includes(classified.category)) {
    return null;
  }

  const combined = `${message.subject}\n${message.body_text}`;
  const mainDate = parseDateMatch(ISO_DATE_PATTERN.exec(combined));
  const refundRaw = REFUND_DEADLINE_PATTERN.exec(combined)?.[1];
  const refundDate = refundRaw ? parseDateMatch(ISO_DATE_PATTERN.exec(refundRaw)) : null;
  const amount = AMOUNT_PATTERN.exec(combined)?.[0];
  const destination = DESTINATION_PATTERN.exec(combined)?.[1];

  return {
    external_id: message.message_id,
    item_kind: classified.itemKind,
    title: message.subject.trim().slice(0, 400) || "(无主题)",
    body_text: message.body_text.trim().slice(0, 8000),
    start_at: mainDate?.ms ?? refundDate?.ms ?? message.received_at,
    end_at: null,
    metadata: {
      category: classified.category,
      sender: message.from.slice(0, 200),
      received_at: message.received_at,
      ...(mainDate ? { date_label: mainDate.label } : {}),
      ...(refundDate ? { refund_deadline_at: refundDate.ms, refund_deadline_label: refundDate.label } : {}),
      ...(amount ? { amount } : {}),
      ...(destination ? { destination } : {}),
    },
    deleted: false,
  };
}

export type EmailFetcher = (
  account: ConnectorAccountRecord,
  cursor: string | null,
  signal: AbortSignal,
) => Promise<{ messages: RawEmailMessage[]; nextCursor: string | null }>;

export class StructuredEmailAdapter implements ConnectorAdapter {
  constructor(
    readonly kind: "email_imap" | "email_oauth" = "email_imap",
    private readonly fetcher?: EmailFetcher,
  ) {}

  async sync(
    account: ConnectorAccountRecord,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<{ items: RawConnectorItemInput[]; nextCursor: string | null }> {
    if (!this.fetcher) {
      return { items: [], nextCursor: cursor };
    }
    const scope = account.scopeConfig as EmailScopeConfig;
    const { messages, nextCursor } = await this.fetcher(account, cursor, signal);
    const items: RawConnectorItemInput[] = [];
    for (const msg of messages) {
      const parsed = parseStructuredEmail(msg, scope);
      if (parsed) {
        items.push(parsed);
      }
    }
    return { items, nextCursor };
  }
}
