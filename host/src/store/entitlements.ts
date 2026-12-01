import { and, asc, eq } from "drizzle-orm";
import type { Clock } from "../clock/index.ts";
import { decryptByokSecret, encryptByokSecret } from "../entitlements/crypto.ts";
import type { Actor } from "../identity/index.ts";
import { uuidv7 } from "../ids/index.ts";
import type { StoreDb } from "./index.ts";
import {
  householdEntitlements,
  memberByokSecrets,
} from "./schema/entitlements.ts";
import type {
  ByokProvider,
  DeploymentTier,
  EntitlementStatus,
} from "./schema/entitlements.ts";

type Reader = Pick<StoreDb, "select">;
type Writer = Pick<StoreDb, "transaction">;

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface EntitlementView {
  householdId: string;
  tier: DeploymentTier;
  status: EntitlementStatus;
  monthlyTokenLimit: number | null;
  monthlyTokensUsed: number;
  remainingTokens: number | null;
  dailyTokenLimit: number | null;
  billingPeriodStart: number;
  billingPeriodEnd: number;
  cloudEndpoint: string | null;
  updatedAt: number;
}

export interface MaskedByokKey {
  id: string;
  provider: ByokProvider;
  label: string;
  maskedHint: string;
  baseUrl: string | null;
  updatedAt: number;
}

function toView(row: typeof householdEntitlements.$inferSelect): EntitlementView {
  const remaining = row.monthlyTokenLimit === null
    ? null
    : Math.max(0, row.monthlyTokenLimit - row.monthlyTokensUsed);
  return {
    householdId: row.householdId,
    tier: row.tier,
    status: row.status,
    monthlyTokenLimit: row.monthlyTokenLimit,
    monthlyTokensUsed: row.monthlyTokensUsed,
    remainingTokens: remaining,
    dailyTokenLimit: row.dailyTokenLimit,
    billingPeriodStart: row.billingPeriodStart,
    billingPeriodEnd: row.billingPeriodEnd,
    cloudEndpoint: row.cloudEndpoint,
    updatedAt: row.updatedAt,
  };
}

/** 读取家庭三档权限与配额；默认 local_free（本地免费版，无月度平台配额限制）。 */
export function readHouseholdEntitlement(
  db: Reader,
  clock: Clock,
  householdId: string,
): EntitlementView {
  const row = db.select().from(householdEntitlements)
    .where(eq(householdEntitlements.householdId, householdId)).get();
  if (row) {
    return toView(row);
  }
  const now = clock.wallMs();
  return {
    householdId,
    tier: "local_free",
    status: "active",
    monthlyTokenLimit: null,
    monthlyTokensUsed: 0,
    remainingTokens: null,
    dailyTokenLimit: null,
    billingPeriodStart: now,
    billingPeriodEnd: now + THIRTY_DAYS_MS,
    cloudEndpoint: null,
    updatedAt: 0,
  };
}

export function setHouseholdEntitlement(
  db: Writer,
  clock: Clock,
  householdId: string,
  patch: {
    tier: DeploymentTier;
    status?: EntitlementStatus;
    monthlyTokenLimit?: number | null;
    monthlyTokensUsed?: number;
    dailyTokenLimit?: number | null;
    billingPeriodStart?: number;
    billingPeriodEnd?: number;
    cloudEndpoint?: string | null;
  },
): EntitlementView {
  return db.transaction((tx) => {
    const existing = tx.select().from(householdEntitlements)
      .where(eq(householdEntitlements.householdId, householdId)).get();
    const now = clock.wallMs();
    const monthlyLimit = patch.monthlyTokenLimit !== undefined
      ? patch.monthlyTokenLimit
      : (existing?.monthlyTokenLimit ?? null);
    const monthlyUsed = patch.monthlyTokensUsed !== undefined
      ? Math.max(0, patch.monthlyTokensUsed)
      : (existing?.monthlyTokensUsed ?? 0);
    const derivedStatus: EntitlementStatus = patch.status
      ?? (monthlyLimit !== null && monthlyUsed >= monthlyLimit ? "quota_exhausted" : "active");

    const row: typeof householdEntitlements.$inferInsert = {
      householdId,
      tier: patch.tier,
      status: derivedStatus,
      monthlyTokenLimit: monthlyLimit,
      monthlyTokensUsed: monthlyUsed,
      dailyTokenLimit: patch.dailyTokenLimit !== undefined ? patch.dailyTokenLimit : (existing?.dailyTokenLimit ?? null),
      billingPeriodStart: patch.billingPeriodStart ?? existing?.billingPeriodStart ?? now,
      billingPeriodEnd: patch.billingPeriodEnd ?? existing?.billingPeriodEnd ?? (now + THIRTY_DAYS_MS),
      cloudEndpoint: patch.cloudEndpoint !== undefined ? patch.cloudEndpoint : (existing?.cloudEndpoint ?? null),
      updatedAt: now,
    };

    tx.insert(householdEntitlements).values(row).onConflictDoUpdate({
      target: householdEntitlements.householdId,
      set: {
        tier: row.tier,
        status: row.status,
        monthlyTokenLimit: row.monthlyTokenLimit,
        monthlyTokensUsed: row.monthlyTokensUsed,
        dailyTokenLimit: row.dailyTokenLimit,
        billingPeriodStart: row.billingPeriodStart,
        billingPeriodEnd: row.billingPeriodEnd,
        cloudEndpoint: row.cloudEndpoint,
        updatedAt: row.updatedAt,
      },
    }).run();
    return toView(tx.select().from(householdEntitlements)
      .where(eq(householdEntitlements.householdId, householdId)).get()!);
  }, { behavior: "immediate" });
}

/** 档位 3（cloud_managed）调用前配额检查：配额耗尽或账户暂停时平滑拒绝，不超额扣费。 */
export function isManagedQuotaAvailable(
  db: Reader,
  clock: Clock,
  householdId: string,
): boolean {
  const view = readHouseholdEntitlement(db, clock, householdId);
  if (view.status === "suspended" || view.status === "quota_exhausted") {
    return false;
  }
  if (view.monthlyTokenLimit !== null && view.monthlyTokensUsed >= view.monthlyTokenLimit) {
    return false;
  }
  return true;
}

/** 档位 3 结算真实 Token 消耗，与 model_calls 账本同步对账，触顶后自动置 quota_exhausted。 */
export function recordManagedTokenUsage(
  db: Writer,
  clock: Clock,
  householdId: string,
  tokens: number,
): EntitlementView | null {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  return db.transaction((tx) => {
    const existing = tx.select().from(householdEntitlements)
      .where(eq(householdEntitlements.householdId, householdId)).get();
    if (!existing) {
      return null;
    }
    const nextUsed = existing.monthlyTokensUsed + Math.trunc(tokens);
    const exhausted = existing.monthlyTokenLimit !== null && nextUsed >= existing.monthlyTokenLimit;
    const nextStatus: EntitlementStatus = existing.status === "suspended"
      ? "suspended"
      : (exhausted ? "quota_exhausted" : existing.status);
    tx.update(householdEntitlements).set({
      monthlyTokensUsed: nextUsed,
      status: nextStatus,
      updatedAt: clock.wallMs(),
    }).where(eq(householdEntitlements.householdId, householdId)).run();
    return toView(tx.select().from(householdEntitlements)
      .where(eq(householdEntitlements.householdId, householdId)).get()!);
  }, { behavior: "immediate" });
}

export function saveMemberByokSecret(
  db: Writer,
  clock: Clock,
  actor: Actor,
  masterKey: string,
  input: {
    provider: ByokProvider;
    label: string;
    apiKey: string;
    baseUrl?: string | null;
  },
): MaskedByokKey {
  const encrypted = encryptByokSecret(masterKey, actor.householdId, input.apiKey.trim());
  return db.transaction((tx) => {
    const existing = tx.select().from(memberByokSecrets).where(and(
      eq(memberByokSecrets.memberId, actor.memberId),
      eq(memberByokSecrets.provider, input.provider),
    )).get();
    const now = clock.wallMs();
    const id = existing?.id ?? uuidv7(clock);
    tx.insert(memberByokSecrets).values({
      id,
      householdId: actor.householdId,
      memberId: actor.memberId,
      provider: input.provider,
      label: input.label.trim().slice(0, 80) || input.provider,
      keyVersion: (existing?.keyVersion ?? 0) + 1,
      ivHex: encrypted.ivHex,
      authTagHex: encrypted.authTagHex,
      ciphertextHex: encrypted.ciphertextHex,
      maskedHint: encrypted.maskedHint,
      baseUrl: input.baseUrl?.trim() || null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [memberByokSecrets.memberId, memberByokSecrets.provider],
      set: {
        label: input.label.trim().slice(0, 80) || input.provider,
        keyVersion: (existing?.keyVersion ?? 0) + 1,
        ivHex: encrypted.ivHex,
        authTagHex: encrypted.authTagHex,
        ciphertextHex: encrypted.ciphertextHex,
        maskedHint: encrypted.maskedHint,
        baseUrl: input.baseUrl?.trim() || null,
        updatedAt: now,
      },
    }).run();
    const saved = tx.select().from(memberByokSecrets).where(eq(memberByokSecrets.id, id)).get()!;
    return {
      id: saved.id,
      provider: saved.provider,
      label: saved.label,
      maskedHint: saved.maskedHint,
      baseUrl: saved.baseUrl,
      updatedAt: saved.updatedAt,
    };
  }, { behavior: "immediate" });
}

export function listMemberByokSecrets(db: Reader, actor: Actor): MaskedByokKey[] {
  return db.select().from(memberByokSecrets).where(and(
    eq(memberByokSecrets.householdId, actor.householdId),
    eq(memberByokSecrets.memberId, actor.memberId),
  )).orderBy(asc(memberByokSecrets.provider)).all().map((row) => ({
    id: row.id,
    provider: row.provider,
    label: row.label,
    maskedHint: row.maskedHint,
    baseUrl: row.baseUrl,
    updatedAt: row.updatedAt,
  }));
}

export function decryptMemberByokKey(
  db: Reader,
  householdId: string,
  memberId: string,
  provider: ByokProvider,
  masterKey: string,
): { apiKey: string; baseUrl: string | null } | null {
  const row = db.select().from(memberByokSecrets).where(and(
    eq(memberByokSecrets.householdId, householdId),
    eq(memberByokSecrets.memberId, memberId),
    eq(memberByokSecrets.provider, provider),
  )).get();
  if (!row) {
    return null;
  }
  return {
    apiKey: decryptByokSecret(masterKey, householdId, row),
    baseUrl: row.baseUrl,
  };
}

export function deleteMemberByokSecret(db: Writer, actor: Actor, provider: ByokProvider): boolean {
  return db.transaction((tx) => {
    const existing = tx.select({ id: memberByokSecrets.id }).from(memberByokSecrets).where(and(
      eq(memberByokSecrets.householdId, actor.householdId),
      eq(memberByokSecrets.memberId, actor.memberId),
      eq(memberByokSecrets.provider, provider),
    )).get();
    if (!existing) {
      return false;
    }
    tx.delete(memberByokSecrets).where(eq(memberByokSecrets.id, existing.id)).run();
    return true;
  }, { behavior: "immediate" });
}
