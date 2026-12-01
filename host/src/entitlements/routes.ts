import { Hono } from "hono";
import { z } from "zod";
import { requireActor } from "../identity/middleware.ts";
import type { IdentityEnv } from "../identity/middleware.ts";
import type { HostContext } from "../runtime/index.ts";
import {
  deleteMemberByokSecret,
  listMemberByokSecrets,
  readHouseholdEntitlement,
  saveMemberByokSecret,
  setHouseholdEntitlement,
} from "../store/entitlements.ts";
import type { EntitlementView, MaskedByokKey } from "../store/entitlements.ts";
import { BYOK_PROVIDERS, DEPLOYMENT_TIERS, ENTITLEMENT_STATUSES } from "../store/schema/entitlements.ts";
import { resolveByokMasterKey } from "./crypto.ts";

const putByokBody = z.strictObject({
  provider: z.enum(BYOK_PROVIDERS),
  label: z.string().trim().min(1).max(80).optional(),
  api_key: z.string().trim().min(4).max(512),
  base_url: z.string().url().max(512).nullable().optional(),
});

export const adminSetEntitlementBody = z.strictObject({
  tier: z.enum(DEPLOYMENT_TIERS),
  status: z.enum(ENTITLEMENT_STATUSES).optional(),
  monthly_token_limit: z.number().int().positive().nullable().optional(),
  monthly_tokens_used: z.number().int().nonnegative().optional(),
  daily_token_limit: z.number().int().positive().nullable().optional(),
  billing_period_start: z.number().int().nonnegative().optional(),
  billing_period_end: z.number().int().nonnegative().optional(),
  cloud_endpoint: z.string().url().max(512).nullable().optional(),
});

export function entitlementDto(view: EntitlementView, byokKeys?: MaskedByokKey[]) {
  return {
    household_id: view.householdId,
    tier: view.tier,
    status: view.status,
    monthly_token_limit: view.monthlyTokenLimit,
    monthly_tokens_used: view.monthlyTokensUsed,
    remaining_tokens: view.remainingTokens,
    daily_token_limit: view.dailyTokenLimit,
    billing_period_start: view.billingPeriodStart,
    billing_period_end: view.billingPeriodEnd,
    cloud_endpoint: view.cloudEndpoint,
    updated_at: view.updatedAt,
    ...(byokKeys !== undefined
      ? {
        byok_keys: byokKeys.map((k) => ({
          id: k.id,
          provider: k.provider,
          label: k.label,
          masked_hint: k.maskedHint,
          base_url: k.baseUrl,
          updated_at: k.updatedAt,
        })),
      }
      : {}),
  };
}

export function entitlementRoutes(ctx: HostContext): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();
  const auth = requireActor(ctx);

  app.get("/entitlements", auth, (c) => {
    const actor = c.get("actor");
    const view = readHouseholdEntitlement(ctx.store.db, ctx.clock, actor.householdId);
    const keys = listMemberByokSecrets(ctx.store.db, actor);
    return c.json(entitlementDto(view, keys));
  });

  app.put("/byok-keys", auth, async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = putByokBody.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const masterKey = resolveByokMasterKey(ctx.config.dataDir, ctx.config.byokMasterKey);
    const saved = saveMemberByokSecret(ctx.store.db, ctx.clock, c.get("actor"), masterKey, {
      provider: parsed.data.provider,
      label: parsed.data.label ?? parsed.data.provider,
      apiKey: parsed.data.api_key,
      baseUrl: parsed.data.base_url,
    });
    return c.json({
      key: {
        id: saved.id,
        provider: saved.provider,
        label: saved.label,
        masked_hint: saved.maskedHint,
        base_url: saved.baseUrl,
        updated_at: saved.updatedAt,
      },
    });
  });

  app.delete("/byok-keys/:provider", auth, (c) => {
    const parsed = z.enum(BYOK_PROVIDERS).safeParse(c.req.param("provider"));
    if (!parsed.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const deleted = deleteMemberByokSecret(ctx.store.db, c.get("actor"), parsed.data);
    if (!deleted) {
      return c.json({ error: { code: "not_found" } }, 404);
    }
    return c.json({ deleted: true });
  });

  return app;
}

export function applyAdminEntitlement(
  ctx: HostContext,
  raw: unknown,
): { ok: true; view: EntitlementView } | { ok: false } {
  const parsed = adminSetEntitlementBody.safeParse(raw);
  if (!parsed.success) {
    return { ok: false };
  }
  const view = setHouseholdEntitlement(ctx.store.db, ctx.clock, ctx.householdId, {
    tier: parsed.data.tier,
    status: parsed.data.status,
    monthlyTokenLimit: parsed.data.monthly_token_limit,
    monthlyTokensUsed: parsed.data.monthly_tokens_used,
    dailyTokenLimit: parsed.data.daily_token_limit,
    billingPeriodStart: parsed.data.billing_period_start,
    billingPeriodEnd: parsed.data.billing_period_end,
    cloudEndpoint: parsed.data.cloud_endpoint,
  });
  return { ok: true, view };
}
