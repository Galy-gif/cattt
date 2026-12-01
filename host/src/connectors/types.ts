import { z } from "zod";
import {
  CONNECTOR_ACCOUNT_STATUSES,
  CONNECTOR_KINDS,
  CONNECTOR_RAW_ITEM_KINDS,
  CONNECTOR_SIGNAL_KINDS,
  CONNECTOR_VISIBILITY_MODES,
  CONNECTOR_WRITE_ACTION_KINDS,
  CONNECTOR_WRITE_STATUSES,
} from "../store/schema/connectors.ts";
import type {
  ConnectorAccountStatus,
  ConnectorKind,
  ConnectorRawItemKind,
  ConnectorSignalKind,
  ConnectorVisibilityMode,
  ConnectorWriteActionKind,
  ConnectorWriteStatus,
} from "../store/schema/connectors.ts";

export type {
  ConnectorAccountStatus,
  ConnectorKind,
  ConnectorRawItemKind,
  ConnectorSignalKind,
  ConnectorVisibilityMode,
  ConnectorWriteActionKind,
  ConnectorWriteStatus,
};

export const connectorKindSchema = z.enum(CONNECTOR_KINDS);
export const connectorVisibilityModeSchema = z.enum(CONNECTOR_VISIBILITY_MODES);
export const connectorAccountStatusSchema = z.enum(CONNECTOR_ACCOUNT_STATUSES);
export const connectorRawItemKindSchema = z.enum(CONNECTOR_RAW_ITEM_KINDS);
export const connectorSignalKindSchema = z.enum(CONNECTOR_SIGNAL_KINDS);
export const connectorWriteActionKindSchema = z.enum(CONNECTOR_WRITE_ACTION_KINDS);
export const connectorWriteStatusSchema = z.enum(CONNECTOR_WRITE_STATUSES);

export const calendarScopeSchema = z.object({
  calendar_names: z.array(z.string().min(1).max(120)).max(32).optional(),
  lookahead_days: z.number().int().min(1).max(90).optional(),
  source_mode: z.enum(["eventkit_bridge", "ics_url", "caldav"]).optional(),
  ics_url: z.string().url().max(1024).optional(),
  shared_calendar_names: z.array(z.string().min(1).max(120)).max(16).optional(),
}).strict();
export type CalendarScopeConfig = z.infer<typeof calendarScopeSchema>;

export const emailScopeSchema = z.object({
  allowed_senders: z.array(z.string().min(1).max(200)).max(64).optional(),
  allowed_subjects: z.array(z.string().min(1).max(120)).max(64).optional(),
  categories: z.array(z.enum(["travel", "bill", "appointment", "delivery"])).max(4).optional(),
  imap_host: z.string().min(1).max(255).optional(),
  imap_port: z.number().int().min(1).max(65535).optional(),
  mailbox: z.string().min(1).max(120).optional(),
}).strict();
export type EmailScopeConfig = z.infer<typeof emailScopeSchema>;

export const notionScopeSchema = z.object({
  allowed_page_ids: z.array(z.string().min(1).max(120)).max(32).optional(),
  allowed_database_ids: z.array(z.string().min(1).max(120)).max(16).optional(),
  shared_page_ids: z.array(z.string().min(1).max(120)).max(32).optional(),
  api_base_url: z.string().url().max(512).optional(),
  max_chars_per_page: z.number().int().min(200).max(8000).optional(),
}).strict();
export type NotionScopeConfig = z.infer<typeof notionScopeSchema>;

export const feishuScopeSchema = z.object({
  allowed_doc_tokens: z.array(z.string().min(1).max(120)).max(32).optional(),
  allowed_calendar_ids: z.array(z.string().min(1).max(120)).max(16).optional(),
  shared_doc_tokens: z.array(z.string().min(1).max(120)).max(32).optional(),
  api_base_url: z.string().url().max(512).optional(),
  max_chars_per_doc: z.number().int().min(200).max(8000).optional(),
}).strict();
export type FeishuScopeConfig = z.infer<typeof feishuScopeSchema>;

export const mcpScopeSchema = z.object({
  server_url: z.string().url().max(512).optional(),
  allowed_read_tools: z.array(z.string().min(1).max(120)).max(32).optional(),
  allowed_write_tools: z.array(z.string().min(1).max(120)).max(16).optional(),
  max_result_chars: z.number().int().min(200).max(4000).optional(),
}).strict();
export type McpScopeConfig = z.infer<typeof mcpScopeSchema>;

export const genericScopeSchema = z.record(z.string(), z.unknown());

export const rawConnectorItemInputSchema = z.object({
  external_id: z.string().min(1).max(255),
  item_kind: connectorRawItemKindSchema,
  title: z.string().min(1).max(400),
  body_text: z.string().max(8000).optional().default(""),
  start_at: z.number().int().nullable().optional().default(null),
  end_at: z.number().int().nullable().optional().default(null),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
  deleted: z.boolean().optional().default(false),
}).strict();
export type RawConnectorItemInput = z.infer<typeof rawConnectorItemInputSchema>;

export interface ConnectorAccountRecord {
  id: string;
  householdId: string;
  memberId: string;
  kind: ConnectorKind;
  displayName: string;
  scopeConfig: Record<string, unknown>;
  visibilityMode: ConnectorVisibilityMode;
  encryptedCredentials: string | null;
  syncCursor: string | null;
  status: ConnectorAccountStatus;
  lastError: string | null;
  lastSyncedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarWriteRequest {
  account: ConnectorAccountRecord;
  actionKind: ConnectorWriteActionKind;
  title: string;
  startsAt: number;
  endsAt: number;
  notes: string;
  externalEventId: string | null;
}

export interface CalendarWriteResult {
  externalEventId: string;
}

export interface ConnectorAdapter {
  readonly kind: ConnectorKind;
  /** 增量同步，只返回白名单过滤后的 L1 原始项，不直接外发消息或写记忆。 */
  sync(
    account: ConnectorAccountRecord,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<{
    items: RawConnectorItemInput[];
    nextCursor: string | null;
  }>;
  /** 可选受控日历写回：仅在用户明确确认 proposal 后由 ConnectorService 调用。 */
  writeCalendarEvent?(
    request: CalendarWriteRequest,
    signal: AbortSignal,
  ): Promise<CalendarWriteResult>;
  /** 可选外部工具调用（MCP / Notion / 飞书）：读白名单可直接调用，写工具必须先经 mcp_tool_proposals 确认。 */
  executeTool?(
    account: ConnectorAccountRecord,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
}

export interface ConnectorCatalogEntry {
  kind: ConnectorKind;
  title: string;
  description: string;
  stage: "available" | "coming_soon";
  default_visibility_mode: ConnectorVisibilityMode;
}

export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    kind: "apple_calendar",
    title: "系统日历",
    description: "通过 macOS / iOS 日历或 ICS 订阅读取白名单日历，自动检查冲突并只向伴侣同步脱敏忙闲时段。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "email_imap",
    title: "结构化邮箱（IMAP）",
    description: "只解析白名单发件人或机票、高铁、酒店、账单、预约邮件；原始邮件绝不离开本机。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "email_oauth",
    title: "结构化邮箱（OAuth）",
    description: "按白名单规则提取差旅、账单与预约邮件，支持仅自己或共享生活事实模式。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "google_calendar",
    title: "Google 日历",
    description: "订阅或连接 Google 日历，同样走 L1 本机原文与 L2 脱敏忙闲分层。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "notion",
    title: "Notion 白名单页",
    description: "只绑定指定的个人工作页或双人共享生活页，绝不整库扫描，避免 Token 失控。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "feishu",
    title: "飞书文档与日历",
    description: "可选绑定个人或已获批空间的指定飞书文档与日历，工作私密文档留在本地 L1。",
    stage: "available",
    default_visibility_mode: "private",
  },
  {
    kind: "mcp_custom",
    title: "自定义 MCP 工具",
    description: "按需挂载外部 MCP Server：读工具按白名单放行，写工具强制显式确认后执行。",
    stage: "available",
    default_visibility_mode: "private",
  },
] as const;

export function parseScopeConfig(kind: ConnectorKind, input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) {
    return {};
  }
  if (kind === "apple_calendar" || kind === "google_calendar") {
    return calendarScopeSchema.parse(input);
  }
  if (kind === "email_imap" || kind === "email_oauth") {
    return emailScopeSchema.parse(input);
  }
  if (kind === "notion") {
    return notionScopeSchema.parse(input);
  }
  if (kind === "feishu") {
    return feishuScopeSchema.parse(input);
  }
  if (kind === "mcp_custom") {
    return mcpScopeSchema.parse(input);
  }
  return genericScopeSchema.parse(input);
}
