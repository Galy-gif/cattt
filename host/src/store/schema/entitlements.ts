import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { households, members } from "./identity.ts";

export const DEPLOYMENT_TIERS = ["local_free", "cloud_byok", "cloud_managed"] as const;
export type DeploymentTier = (typeof DEPLOYMENT_TIERS)[number];

export const ENTITLEMENT_STATUSES = ["active", "grace_period", "quota_exhausted", "suspended"] as const;
export type EntitlementStatus = (typeof ENTITLEMENT_STATUSES)[number];

export const BYOK_PROVIDERS = ["deepseek", "openai-compatible"] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

/** 家庭部署档位与配额状态表（支撑本地免费版 / 云端 BYOK 版 / 全打包订阅版三档统一运行）。 */
export const householdEntitlements = sqliteTable("household_entitlements", {
  householdId: text("household_id").primaryKey().references(() => households.id, { onDelete: "cascade" }),
  tier: text("tier", { enum: DEPLOYMENT_TIERS }).notNull().default("local_free"),
  status: text("status", { enum: ENTITLEMENT_STATUSES }).notNull().default("active"),
  monthlyTokenLimit: integer("monthly_token_limit"),
  monthlyTokensUsed: integer("monthly_tokens_used").notNull().default(0),
  dailyTokenLimit: integer("daily_token_limit"),
  billingPeriodStart: integer("billing_period_start").notNull(),
  billingPeriodEnd: integer("billing_period_end").notNull(),
  cloudEndpoint: text("cloud_endpoint"),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  check("household_entitlements_tier", sql`${table.tier} IN ('local_free', 'cloud_byok', 'cloud_managed')`),
  check("household_entitlements_status", sql`${table.status} IN ('active', 'grace_period', 'quota_exhausted', 'suspended')`),
  check("household_entitlements_usage", sql`${table.monthlyTokensUsed} >= 0`),
]);

/** 档位 2（云端 BYOK）信封加密密钥表：AES-256-GCM 密文落盘，永不进入跨机复制或日志。 */
export const memberByokSecrets = sqliteTable("member_byok_secrets", {
  id: text("id").primaryKey(),
  householdId: text("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: BYOK_PROVIDERS }).notNull(),
  label: text("label").notNull(),
  keyVersion: integer("key_version").notNull().default(1),
  ivHex: text("iv_hex").notNull(),
  authTagHex: text("auth_tag_hex").notNull(),
  ciphertextHex: text("ciphertext_hex").notNull(),
  maskedHint: text("masked_hint").notNull(),
  baseUrl: text("base_url"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("member_byok_secrets_member_provider").on(table.memberId, table.provider),
  index("member_byok_secrets_household").on(table.householdId, table.memberId),
  check("member_byok_secrets_provider", sql`${table.provider} IN ('deepseek', 'openai-compatible')`),
]);
