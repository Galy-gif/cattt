import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { businessColumns } from "./columns.ts";
import { households, members } from "./identity.ts";

export const CONNECTOR_KINDS = [
  "apple_calendar",
  "google_calendar",
  "email_imap",
  "email_oauth",
  "notion",
  "feishu",
  "mcp_custom",
] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const CONNECTOR_VISIBILITY_MODES = ["private", "shared_redacted", "shared_facts"] as const;
export type ConnectorVisibilityMode = (typeof CONNECTOR_VISIBILITY_MODES)[number];

export const CONNECTOR_ACCOUNT_STATUSES = ["active", "paused", "error", "disconnected"] as const;
export type ConnectorAccountStatus = (typeof CONNECTOR_ACCOUNT_STATUSES)[number];

export const CONNECTOR_RAW_ITEM_KINDS = [
  "calendar_event",
  "email_travel",
  "email_bill",
  "email_appointment",
  "email_delivery",
  "note",
] as const;
export type ConnectorRawItemKind = (typeof CONNECTOR_RAW_ITEM_KINDS)[number];

export const CONNECTOR_SIGNAL_KINDS = ["busy_window", "travel", "deadline", "bill"] as const;
export type ConnectorSignalKind = (typeof CONNECTOR_SIGNAL_KINDS)[number];

export const CONNECTOR_CONFLICT_STATUSES = ["detected", "notified", "resolved", "dismissed"] as const;
export type ConnectorConflictStatus = (typeof CONNECTOR_CONFLICT_STATUSES)[number];

export const CONNECTOR_WRITE_ACTION_KINDS = ["calendar_upsert", "calendar_reschedule"] as const;
export type ConnectorWriteActionKind = (typeof CONNECTOR_WRITE_ACTION_KINDS)[number];

export const CONNECTOR_WRITE_STATUSES = ["awaiting_confirmation", "confirmed", "applied", "dismissed"] as const;
export type ConnectorWriteStatus = (typeof CONNECTOR_WRITE_STATUSES)[number];

export const MCP_TOOL_PROPOSAL_STATUSES = ["awaiting_confirmation", "confirmed", "applied", "failed", "dismissed"] as const;
export type McpToolProposalStatus = (typeof MCP_TOOL_PROPOSAL_STATUSES)[number];

/** 本机成员自选连接器账号表：永不进入跨机复制。 */
export const connectorAccounts = sqliteTable("connector_accounts", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: CONNECTOR_KINDS }).notNull(),
  displayName: text("display_name").notNull(),
  scopeConfigJson: text("scope_config_json").notNull().default("{}"),
  visibilityMode: text("visibility_mode", { enum: CONNECTOR_VISIBILITY_MODES }).notNull().default("private"),
  encryptedCredentials: text("encrypted_credentials"),
  syncCursor: text("sync_cursor"),
  status: text("status", { enum: CONNECTOR_ACCOUNT_STATUSES }).notNull().default("active"),
  lastError: text("last_error"),
  lastSyncedAt: integer("last_synced_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("connector_accounts_member").on(table.householdId, table.memberId, table.kind),
  check("connector_accounts_kind", sql`${table.kind} IN ('apple_calendar', 'google_calendar', 'email_imap', 'email_oauth', 'notion', 'feishu', 'mcp_custom')`),
  check("connector_accounts_visibility_mode", sql`${table.visibilityMode} IN ('private', 'shared_redacted', 'shared_facts')`),
  check("connector_accounts_status", sql`${table.status} IN ('active', 'paused', 'error', 'disconnected')`),
]);

/** L1 原始连接器条目表：永不进入跨机复制，永不暴露给伴侣与群聊上下文。 */
export const connectorRawItems = sqliteTable("connector_raw_items", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull().references(() => connectorAccounts.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  itemKind: text("item_kind", { enum: CONNECTOR_RAW_ITEM_KINDS }).notNull(),
  title: text("title").notNull(),
  bodyText: text("body_text").notNull().default(""),
  startAt: integer("start_at"),
  endAt: integer("end_at"),
  metadataJson: text("metadata_json").notNull().default("{}"),
  contentHash: text("content_hash").notNull(),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("connector_raw_items_account_external").on(table.accountId, table.externalId),
  index("connector_raw_items_member_time").on(table.memberId, table.deleted, table.startAt),
  check("connector_raw_items_kind", sql`${table.itemKind} IN ('calendar_event', 'email_travel', 'email_bill', 'email_appointment', 'email_delivery', 'note')`),
]);

/** L2 脱敏认知信号表：仅当 visibility = 'shared' 时进入跨机复制，不含原始会议标题或邮件正文。 */
export const connectorSignals = sqliteTable("connector_signals", {
  ...businessColumns(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  sourceAccountId: text("source_account_id").notNull(),
  sourceRawKey: text("source_raw_key").notNull(),
  signalKind: text("signal_kind", { enum: CONNECTOR_SIGNAL_KINDS }).notNull(),
  startsAt: integer("starts_at"),
  endsAt: integer("ends_at"),
  redactedLabel: text("redacted_label").notNull(),
  visibility: text("visibility", { enum: ["private", "shared"] }).notNull().default("private"),
}, (table) => [
  uniqueIndex("connector_signals_source_key").on(table.memberId, table.sourceAccountId, table.sourceRawKey),
  index("connector_signals_household_time").on(table.householdId, table.visibility, table.deletedAt, table.startsAt),
  check("connector_signals_kind", sql`${table.signalKind} IN ('busy_window', 'travel', 'deadline', 'bill')`),
  check("connector_signals_visibility", sql`${table.visibility} IN ('private', 'shared')`),
]);

/** 本机日程/行程冲突检测去重记录。 */
export const connectorConflicts = sqliteTable("connector_conflicts", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  signalId: text("signal_id").notNull(),
  conflictKey: text("conflict_key").notNull(),
  conflictSummary: text("conflict_summary").notNull(),
  targetConversationId: text("target_conversation_id").notNull(),
  targetTicketId: text("target_ticket_id"),
  status: text("status", { enum: CONNECTOR_CONFLICT_STATUSES }).notNull().default("detected"),
  publishedMessageId: text("published_message_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("connector_conflicts_household_key").on(table.householdId, table.conflictKey),
  index("connector_conflicts_member_status").on(table.memberId, table.status, table.updatedAt),
  check("connector_conflicts_status", sql`${table.status} IN ('detected', 'notified', 'resolved', 'dismissed')`),
]);

/** 受控写回提案（如经双方确认后的日历日程新建/改期），必须显式确认后才允许执行写回。 */
export const connectorWriteProposals = sqliteTable("connector_write_proposals", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull().references(() => connectorAccounts.id, { onDelete: "cascade" }),
  actionKind: text("action_kind", { enum: CONNECTOR_WRITE_ACTION_KINDS }).notNull(),
  title: text("title").notNull(),
  startsAt: integer("starts_at").notNull(),
  endsAt: integer("ends_at").notNull(),
  notes: text("notes").notNull().default(""),
  externalEventId: text("external_event_id"),
  conflictId: text("conflict_id"),
  status: text("status", { enum: CONNECTOR_WRITE_STATUSES }).notNull().default("awaiting_confirmation"),
  appliedExternalId: text("applied_external_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("connector_write_proposals_member_status").on(table.memberId, table.status, table.createdAt),
  check("connector_write_proposals_action", sql`${table.actionKind} IN ('calendar_upsert', 'calendar_reschedule')`),
  check("connector_write_proposals_status", sql`${table.status} IN ('awaiting_confirmation', 'confirmed', 'applied', 'dismissed')`),
]);

/** 外部 MCP / Notion / 飞书写操作待确认提案：任何外部写工具都必须经用户显式确认后才允许执行。 */
export const mcpToolProposals = sqliteTable("mcp_tool_proposals", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull().references(() => connectorAccounts.id, { onDelete: "cascade" }),
  toolName: text("tool_name").notNull(),
  argumentsJson: text("arguments_json").notNull().default("{}"),
  summary: text("summary").notNull(),
  status: text("status", { enum: MCP_TOOL_PROPOSAL_STATUSES }).notNull().default("awaiting_confirmation"),
  resultJson: text("result_json"),
  errorText: text("error_text"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("mcp_tool_proposals_member_status").on(table.memberId, table.status, table.createdAt),
  check("mcp_tool_proposals_status", sql`${table.status} IN ('awaiting_confirmation', 'confirmed', 'applied', 'failed', 'dismissed')`),
]);
