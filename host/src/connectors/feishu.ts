import { ConnectorError } from "../store/connectors.ts";
import type { FetchLike } from "./notion.ts";
import type {
  ConnectorAccountRecord,
  ConnectorAdapter,
  FeishuScopeConfig,
  RawConnectorItemInput,
} from "./types.ts";

const DEFAULT_FEISHU_API = "https://open.feishu.cn/open-apis";

function parseFeishuTimestamp(value: unknown): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const ts = (value as { timestamp?: unknown }).timestamp;
  if (typeof ts === "string" && /^\d+$/.test(ts)) {
    return Number(ts) * 1000;
  }
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts > 1e12 ? Math.trunc(ts) : Math.trunc(ts * 1000);
  }
  return null;
}

/**
 * 飞书可选插件适配器（白名单文档 + 白名单日历）。
 * 硬约束：
 * - 不做企业云盘全量遍历，只同步白名单 allowed_doc_tokens 与 allowed_calendar_ids；
 * - 飞书日历事件映射为 calendar_event，天然复用 L1 原文隔离 → L2 脱敏忙闲 → 冲突检测闭环；
 * - 飞书工作文档默认留在 L1 个人私有层，只有显式列入 shared_doc_tokens 且为 shared_facts 模式才摘要共享。
 */
export class FeishuConnectorAdapter implements ConnectorAdapter {
  readonly kind = "feishu" as const;
  private readonly fetchFn: FetchLike;

  constructor(options: { fetchFn?: FetchLike } = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  async sync(
    account: ConnectorAccountRecord,
    _cursor: string | null,
    signal: AbortSignal,
  ): Promise<{ items: RawConnectorItemInput[]; nextCursor: string | null }> {
    const scope = account.scopeConfig as FeishuScopeConfig;
    const docTokens = (scope.allowed_doc_tokens ?? []).map((t) => t.trim()).filter(Boolean);
    const calendarIds = (scope.allowed_calendar_ids ?? []).map((c) => c.trim()).filter(Boolean);
    if (docTokens.length === 0 && calendarIds.length === 0) {
      throw new ConnectorError("invalid_request", "飞书连接必须配置至少一个白名单文档 token 或日历 ID");
    }
    const token = account.encryptedCredentials?.trim();
    if (!token) {
      throw new ConnectorError("invalid_request", "飞书连接缺少访问令牌");
    }
    const baseUrl = (scope.api_base_url ?? DEFAULT_FEISHU_API).replace(/\/+$/, "");
    const maxChars = Math.min(8000, Math.max(200, scope.max_chars_per_doc ?? 4000));
    const sharedDocs = new Set((scope.shared_doc_tokens ?? []).map((t) => t.trim()));
    const headers = { Authorization: `Bearer ${token}` };

    const items: RawConnectorItemInput[] = [];

    for (const docToken of docTokens) {
      signal.throwIfAborted();
      const res = await this.fetchFn(
        `${baseUrl}/docx/v1/documents/${encodeURIComponent(docToken)}/raw_content`,
        { method: "GET", headers, signal },
      );
      if (!res.ok) {
        throw new Error(`feishu_doc_fetch_failed:${res.status}`);
      }
      const body = await res.json() as { code?: number; data?: { content?: string; title?: string } };
      if (body.code !== undefined && body.code !== 0) {
        throw new Error(`feishu_doc_api_error:${body.code}`);
      }
      const content = (body.data?.content ?? "").trim().slice(0, maxChars);
      const firstLine = content.split(/\r?\n/)[0]?.trim() || `飞书文档 ${docToken.slice(0, 8)}`;
      const title = (body.data?.title?.trim() || firstLine).slice(0, 400);
      items.push({
        external_id: `feishu:doc:${docToken}`,
        item_kind: "note",
        title,
        body_text: content,
        start_at: null,
        end_at: null,
        metadata: {
          source: "feishu",
          doc_token: docToken,
          shared_life: sharedDocs.has(docToken),
        },
        deleted: false,
      });
    }

    for (const calendarId of calendarIds) {
      signal.throwIfAborted();
      const res = await this.fetchFn(
        `${baseUrl}/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events?page_size=50`,
        { method: "GET", headers, signal },
      );
      if (!res.ok) {
        throw new Error(`feishu_calendar_fetch_failed:${res.status}`);
      }
      const body = await res.json() as {
        code?: number;
        data?: {
          items?: Array<{
            event_id?: string;
            summary?: string;
            description?: string;
            status?: string;
            start_time?: unknown;
            end_time?: unknown;
          }>;
        };
      };
      if (body.code !== undefined && body.code !== 0) {
        throw new Error(`feishu_calendar_api_error:${body.code}`);
      }
      for (const evt of body.data?.items ?? []) {
        const eventId = evt.event_id?.trim();
        const summary = evt.summary?.trim();
        if (!eventId || !summary) {
          continue;
        }
        items.push({
          external_id: `feishu:cal:${calendarId}:${eventId}`,
          item_kind: "calendar_event",
          title: summary.slice(0, 400),
          body_text: (evt.description ?? "").trim().slice(0, 4000),
          start_at: parseFeishuTimestamp(evt.start_time),
          end_at: parseFeishuTimestamp(evt.end_time),
          metadata: { source: "feishu", calendar_id: calendarId },
          deleted: evt.status === "cancelled",
        });
      }
    }

    return { items, nextCursor: `feishu:${items.length}` };
  }
}
