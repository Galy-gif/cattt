import { Hono, z } from "../../host/src/entitlements/cloud-kit.ts";
import type { ApnsRelayPayload, ApnsRelayResult } from "./types.ts";

const apnsPayloadSchema = z.strictObject({
  household_id: z.string().min(1).max(120),
  device_token: z.string().min(1).max(512),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(500),
  conversation_id: z.string().max(120).optional(),
  message_id: z.string().max(120).optional(),
  category: z.enum(["bridge", "conflict", "proactive", "followup"]).optional(),
});

export type ApnsSender = (payload: ApnsRelayPayload) => Promise<ApnsRelayResult>;

/**
 * 统一 APNs 推送中继：解决档位 2 / 3 在无 Mac 在线时，团子主动发消息、桥接转告与日程冲突提醒直达双端 iPhone。
 */
export class ApnsRelayService {
  readonly history: Array<{ payload: ApnsRelayPayload; result: ApnsRelayResult }> = [];

  constructor(private readonly sender: ApnsSender) {}

  async send(payload: ApnsRelayPayload): Promise<ApnsRelayResult> {
    const result = await this.sender(payload);
    this.history.push({ payload, result });
    return result;
  }

  app(relaySecret: string): Hono {
    const router = new Hono();
    router.post("/apns/dispatch", async (c) => {
      if (c.req.header("authorization") !== `Bearer ${relaySecret}`) {
        return c.json({ error: { code: "unauthorized" } }, 401);
      }
      const raw = await c.req.json().catch(() => null);
      const parsed = apnsPayloadSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const result = await this.send(parsed.data);
      return c.json(result, result.delivered ? 200 : 502);
    });
    return router;
  }
}
