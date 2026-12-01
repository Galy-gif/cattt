import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { businessColumns } from "./columns.ts";
import { households, members } from "./identity.ts";

export type Visibility = "private" | "shared";
export type SharingTier = "raw" | "redacted" | "shared_fact";

/** 成员个人默认单聊可见性偏好，仅存于成员本人宿主，不跨机复制。 */
export const memberVisibilityPreferences = sqliteTable("member_visibility_preferences", {
  memberId: text("member_id").primaryKey().references(() => members.id),
  defaultDirectVisibility: text("default_direct_visibility", { enum: ["private", "shared"] }).notNull().default("private"),
  revision: integer("revision").notNull().default(1),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  check("member_visibility_preferences_mode", sql`${table.defaultDirectVisibility} IN ('private', 'shared')`),
  check("member_visibility_preferences_revision", sql`${table.revision} > 0`),
]);

/**
 * 可见性降级撤回墓碑（shared -> private）。
 * 仅在共享内容改为仅自己可见时写入复制日志，通知伴侣宿主就地擦除其副本正文与记忆，
 * 同时保留作者本机宿主上的私密原文。
 */
export const visibilityRevocations = sqliteTable("visibility_revocations", {
  ...businessColumns(),
  householdId: text("household_id").notNull().references(() => households.id),
  sourceMemberId: text("source_member_id").notNull().references(() => members.id),
  resourceKind: text("resource_kind", { enum: ["message", "memory", "diary"] }).notNull(),
  resourceId: text("resource_id").notNull(),
  revokedAt: integer("revoked_at").notNull(),
}, (table) => [
  uniqueIndex("visibility_revocations_resource").on(table.resourceKind, table.resourceId),
  index("visibility_revocations_household").on(table.householdId, table.sourceMemberId),
  check("visibility_revocations_kind", sql`${table.resourceKind} IN ('message', 'memory', 'diary')`),
]);
