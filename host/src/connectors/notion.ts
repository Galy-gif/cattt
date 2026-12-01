import { ConnectorError } from "../store/connectors.ts";
import type {
  ConnectorAccountRecord,
  ConnectorAdapter,
  NotionScopeConfig,
  RawConnectorItemInput,
} from "./types.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

function extractRichText(richText: unknown): string {
  if (!Array.isArray(richText)) {
    return "";
  }
  return richText
    .map((part) => (part && typeof part === "object" && "plain_text" in part && typeof part.plain_text === "string"
      ? part.plain_text
      : ""))
    .join("");
}

function extractPageTitle(page: Record<string, unknown>, fallbackId: string): string {
  const properties = page.properties;
  if (properties && typeof properties === "object") {
    for (const prop of Object.values(properties as Record<string, unknown>)) {
      if (prop && typeof prop === "object" && "type" in prop && (prop as { type?: unknown }).type === "title") {
        const title = extractRichText((prop as { title?: unknown }).title).trim();
        if (title) {
          return title.slice(0, 400);
        }
      }
    }
  }
  if (typeof page.title === "string" && page.title.trim()) {
    return page.title.trim().slice(0, 400);
  }
  return `Notion 页面 ${fallbackId.slice(0, 8)}`;
}

function extractBlocksText(results: unknown, maxChars: number): string {
  if (!Array.isArray(results)) {
    return "";
  }
  const chunks: string[] = [];
  let length = 0;
  for (const block of results) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const type = typeof (block as { type?: unknown }).type === "string"
      ? (block as { type: string }).type
      : "";
    const payload = type ? (block as Record<string, unknown>)[type] : undefined;
    const text = payload && typeof payload === "object"
      ? extractRichText((payload as { rich_text?: unknown }).rich_text).trim()
      : "";
    if (!text) {
      continue;
    }
    if (length + text.length > maxChars) {
      chunks.push(text.slice(0, Math.max(0, maxChars - length)));
      break;
    }
    chunks.push(text);
    length += text.length + 1;
  }
  return chunks.join("\n").slice(0, maxChars);
}

/**
 * Notion 白名单页/数据库适配器。
 * 硬约束：
 * - 严禁全库搜索（不调用 /v1/search）；必须显式配置 allowed_page_ids 或 allowed_database_ids；
 * - 单页文本截断在 max_chars_per_page（默认 4000，硬顶 8000）内，杜绝 Token 失控；
 * - 只有列入 shared_page_ids 的页面在 shared_facts 模式下才允许输出脱敏生活事实摘要。
 */
export class NotionConnectorAdapter implements ConnectorAdapter {
  readonly kind = "notion" as const;
  private readonly fetchFn: FetchLike;

  constructor(options: { fetchFn?: FetchLike } = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  async sync(
    account: ConnectorAccountRecord,
    _cursor: string | null,
    signal: AbortSignal,
  ): Promise<{ items: RawConnectorItemInput[]; nextCursor: string | null }> {
    const scope = account.scopeConfig as NotionScopeConfig;
    const pageIds = (scope.allowed_page_ids ?? []).map((id) => id.trim()).filter(Boolean);
    const dbIds = (scope.allowed_database_ids ?? []).map((id) => id.trim()).filter(Boolean);
    if (pageIds.length === 0 && dbIds.length === 0) {
      throw new ConnectorError("invalid_request", "Notion 连接必须配置至少一个白名单页面或数据库 ID");
    }
    const token = account.encryptedCredentials?.trim();
    if (!token) {
      throw new ConnectorError("invalid_request", "Notion 连接缺少访问令牌");
    }
    const baseUrl = (scope.api_base_url ?? DEFAULT_NOTION_API).replace(/\/+$/, "");
    const maxChars = Math.min(8000, Math.max(200, scope.max_chars_per_page ?? 4000));
    const sharedSet = new Set((scope.shared_page_ids ?? []).map((id) => id.trim()));
    const headers = {
      Authorization: `Bearer ${token}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    };

    const targetPageIds = new Set<string>(pageIds);
    for (const dbId of dbIds) {
      signal.throwIfAborted();
      const res = await this.fetchFn(`${baseUrl}/databases/${encodeURIComponent(dbId)}/query`, {
        method: "POST",
        headers,
        body: JSON.stringify({ page_size: 20 }),
        signal,
      });
      if (!res.ok) {
        throw new Error(`notion_db_query_failed:${res.status}`);
      }
      const data = await res.json() as { results?: Array<{ id?: string }> };
      for (const row of data.results ?? []) {
        if (typeof row.id === "string" && row.id.trim()) {
          targetPageIds.add(row.id.trim());
        }
      }
    }

    const items: RawConnectorItemInput[] = [];
    for (const pageId of targetPageIds) {
      signal.throwIfAborted();
      const [pageRes, blocksRes] = await Promise.all([
        this.fetchFn(`${baseUrl}/pages/${encodeURIComponent(pageId)}`, { method: "GET", headers, signal }),
        this.fetchFn(`${baseUrl}/blocks/${encodeURIComponent(pageId)}/children?page_size=50`, { method: "GET", headers, signal }),
      ]);
      if (!pageRes.ok) {
        throw new Error(`notion_page_fetch_failed:${pageRes.status}`);
      }
      const page = await pageRes.json() as Record<string, unknown>;
      const blocks = blocksRes.ok ? await blocksRes.json() as { results?: unknown } : { results: [] };
      const title = extractPageTitle(page, pageId);
      const bodyText = extractBlocksText(blocks.results, maxChars);
      const archived = page.archived === true;
      items.push({
        external_id: `notion:page:${pageId}`,
        item_kind: "note",
        title,
        body_text: bodyText,
        start_at: null,
        end_at: null,
        metadata: {
          source: "notion",
          page_id: pageId,
          shared_life: sharedSet.has(pageId),
        },
        deleted: archived,
      });
    }
    return { items, nextCursor: `notion:${items.length}` };
  }

  async executeTool(
    account: ConnectorAccountRecord,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (toolName !== "append_page_note") {
      throw new ConnectorError("invalid_request", `不支持的 Notion 写工具：${toolName}`);
    }
    const scope = account.scopeConfig as NotionScopeConfig;
    const pageId = typeof args.page_id === "string" ? args.page_id.trim() : "";
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const allowed = new Set(scope.allowed_page_ids ?? []);
    if (!pageId || !allowed.has(pageId) || !text) {
      throw new ConnectorError("forbidden", "仅允许向白名单内的 Notion 页面追加内容");
    }
    const token = account.encryptedCredentials?.trim();
    if (!token) {
      throw new ConnectorError("invalid_request", "Notion 连接缺少访问令牌");
    }
    const baseUrl = (scope.api_base_url ?? DEFAULT_NOTION_API).replace(/\/+$/, "");
    const res = await this.fetchFn(`${baseUrl}/blocks/${encodeURIComponent(pageId)}/children`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        children: [{
          object: "block",
          type: "paragraph",
          paragraph: { rich_text: [{ type: "text", text: { content: text.slice(0, 1800) } }] },
        }],
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`notion_append_failed:${res.status}`);
    }
    return { ok: true, page_id: pageId };
  }
}
