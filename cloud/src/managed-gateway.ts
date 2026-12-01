import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "../../host/src/entitlements/cloud-kit.ts";
import type { ManagedHouseholdQuota } from "./types.ts";

export type UpstreamChatHandler = (
  request: Request,
  meta: { householdId: string; model: string },
) => Promise<Response>;

export interface ManagedGatewayLedgerEntry {
  householdId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  recordedAt: number;
}

function tokenEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * 档位 3（cloud_managed）统一模型路由与计量网关。
 * 职责：
 * - 验证单家庭配额令牌，拦截已耗尽/暂停账户（HTTP 429 quota_exhausted）；
 * - 将请求代理到平台池化模型供应商（支持 SSE 流式与非流式 JSON）；
 * - 实时计量 Token 消耗并写回台账，供家庭 Pod 的 model_calls 与 household_entitlements 对账。
 */
export class ManagedModelGateway {
  private readonly quotas = new Map<string, ManagedHouseholdQuota>();
  private readonly ledger: ManagedGatewayLedgerEntry[] = [];

  constructor(
    private readonly upstream: UpstreamChatHandler,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  registerHousehold(quota: ManagedHouseholdQuota): void {
    this.quotas.set(quota.householdId, { ...quota });
  }

  getQuota(householdId: string): ManagedHouseholdQuota | undefined {
    const q = this.quotas.get(householdId);
    return q ? { ...q } : undefined;
  }

  getLedger(householdId?: string): ManagedGatewayLedgerEntry[] {
    return householdId
      ? this.ledger.filter((entry) => entry.householdId === householdId)
      : [...this.ledger];
  }

  private findByToken(bearer: string): ManagedHouseholdQuota | undefined {
    for (const quota of this.quotas.values()) {
      if (tokenEquals(quota.gatewayToken, bearer)) {
        return quota;
      }
    }
    return undefined;
  }

  private recordUsage(quota: ManagedHouseholdQuota, model: string, inputTokens: number, outputTokens: number): void {
    const total = Math.max(0, Math.trunc(inputTokens)) + Math.max(0, Math.trunc(outputTokens));
    if (total <= 0) {
      return;
    }
    quota.monthlyTokensUsed += total;
    if (quota.monthlyTokensUsed >= quota.monthlyTokenLimit) {
      quota.status = "quota_exhausted";
    }
    this.ledger.push({
      householdId: quota.householdId,
      model,
      inputTokens: Math.max(0, Math.trunc(inputTokens)),
      outputTokens: Math.max(0, Math.trunc(outputTokens)),
      totalTokens: total,
      recordedAt: this.nowMs(),
    });
  }

  app(): Hono {
    const router = new Hono();

    router.post("/v1/chat/completions", async (c) => {
      const auth = c.req.header("authorization") ?? "";
      const match = /^Bearer\s+([^\s]+)$/i.exec(auth);
      const quota = match?.[1] ? this.findByToken(match[1]) : undefined;
      if (!quota) {
        return c.json({ error: { code: "unauthorized" } }, 401);
      }
      if (quota.status === "suspended") {
        return c.json({ error: { code: "subscription_suspended" } }, 403);
      }
      if (quota.status === "quota_exhausted" || quota.monthlyTokensUsed >= quota.monthlyTokenLimit) {
        quota.status = "quota_exhausted";
        return c.json({
          error: { code: "quota_exhausted", message: "本月托管模型额度已用完，请升级或切回自有 Key。" },
        }, 429);
      }

      const bodyText = await c.req.text();
      let model = "cattt-managed-chat";
      let isStream = false;
      try {
        const parsed = JSON.parse(bodyText) as { model?: string; stream?: boolean };
        if (typeof parsed.model === "string" && parsed.model.trim()) {
          model = parsed.model.trim();
        }
        isStream = parsed.stream === true;
      } catch {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }

      const forwarded = new Request(c.req.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bodyText,
      });
      const upstreamRes = await this.upstream(forwarded, { householdId: quota.householdId, model });
      if (!upstreamRes.ok) {
        return upstreamRes;
      }

      if (isStream && upstreamRes.body) {
        const text = await upstreamRes.text();
        let inputTokens = 0;
        let outputTokens = 0;
        for (const line of text.split(/\r?\n/)) {
          if (!line.startsWith("data:")) {
            continue;
          }
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") {
            continue;
          }
          try {
            const chunk = JSON.parse(data) as {
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            if (chunk.usage) {
              inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
              outputTokens = chunk.usage.completion_tokens ?? outputTokens;
            }
          } catch {}
        }
        this.recordUsage(quota, model, inputTokens, outputTokens);
        return new Response(text, {
          status: upstreamRes.status,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }

      const rawJson = await upstreamRes.text();
      try {
        const parsed = JSON.parse(rawJson) as {
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        if (parsed.usage) {
          this.recordUsage(quota, model, parsed.usage.prompt_tokens ?? 0, parsed.usage.completion_tokens ?? 0);
        }
      } catch {}
      return new Response(rawJson, {
        status: upstreamRes.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    });

    return router;
  }
}
