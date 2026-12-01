import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { messages } from "./conversations.ts";
import { households, hosts, members } from "./identity.ts";

export type BridgeRoute = "group" | "partner_direct" | "silent";
export type BridgeCategory =
  | "shared_plan"
  | "schedule_conflict"
  | "emotional_care"
  | "interest_spark"
  | "status_heads_up";
export type BridgeConfirmationMode = "none" | "light_ask";
export type BridgeProposalState = "pending" | "awaiting_confirmation" | "dispatched" | "dropped" | "expired";

/** 团子自主三路桥接提案（仅存于来源成员宿主，驱动群聊 @对方 / 私发对方单聊 / 偶发轻确认）。 */
export const bridgeProposals = sqliteTable("bridge_proposals", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id),
  sourceMemberId: text("source_member_id").notNull().references(() => members.id),
  sourceMessageId: text("source_message_id").notNull().references(() => messages.id),
  sourceRevision: integer("source_revision").notNull(),
  targetMemberId: text("target_member_id").notNull().references(() => members.id),
  targetHostId: text("target_host_id").notNull().references(() => hosts.id),
  route: text("route", { enum: ["group", "partner_direct", "silent"] }).notNull(),
  category: text("category", {
    enum: ["shared_plan", "schedule_conflict", "emotional_care", "interest_spark", "status_heads_up"],
  }).notNull(),
  confirmationMode: text("confirmation_mode", { enum: ["none", "light_ask"] }).notNull().default("none"),
  state: text("state", {
    enum: ["pending", "awaiting_confirmation", "dispatched", "dropped", "expired"],
  }).notNull(),
  draftSummary: text("draft_summary").notNull(),
  reason: text("reason").notNull(),
  targetTicketId: text("target_ticket_id"),
  publishedMessageId: text("published_message_id"),
  sourceDay: text("source_day").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  expiresAt: integer("expires_at"),
  resolvedAt: integer("resolved_at"),
}, (table) => [
  uniqueIndex("bridge_proposals_source").on(table.sourceMessageId, table.sourceRevision),
  index("bridge_proposals_state").on(table.householdId, table.sourceMemberId, table.state),
  index("bridge_proposals_quota").on(table.sourceMemberId, table.sourceDay, table.route, table.state),
  index("bridge_proposals_cooldown").on(table.sourceMemberId, table.confirmationMode, table.createdAt),
  check("bridge_proposals_route", sql`${table.route} IN ('group', 'partner_direct', 'silent')`),
  check("bridge_proposals_category", sql`${table.category} IN ('shared_plan', 'schedule_conflict', 'emotional_care', 'interest_spark', 'status_heads_up')`),
  check("bridge_proposals_confirmation", sql`${table.confirmationMode} IN ('none', 'light_ask')`),
  check("bridge_proposals_state", sql`${table.state} IN ('pending', 'awaiting_confirmation', 'dispatched', 'dropped', 'expired')`),
]);

/** 跨宿主私聊桥接投递收据，仅在目标成员宿主存在，保证同一提案最多发布一条伴侣单聊消息。 */
export const bridgeDirectDeliveries = sqliteTable("bridge_direct_deliveries", {
  proposalId: text("proposal_id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id),
  sourceMemberId: text("source_member_id").notNull().references(() => members.id),
  sourceMessageId: text("source_message_id").notNull(),
  sourceRevision: integer("source_revision").notNull(),
  targetMemberId: text("target_member_id").notNull().references(() => members.id),
  targetHostId: text("target_host_id").notNull().references(() => hosts.id),
  text: text("text").notNull(),
  state: text("state", { enum: ["pending", "published", "dropped"] }).notNull(),
  reason: text("reason"),
  messageId: text("message_id").references(() => messages.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("bridge_direct_deliveries_due").on(table.targetHostId, table.state),
  check("bridge_direct_deliveries_state", sql`${table.state} IN ('pending', 'published', 'dropped')`),
]);
