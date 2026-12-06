import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { notifyPublished } from "../src/push/apns";
import type { Env } from "../src/env";

it("投递部分成功后只重试未接受设备，稳定标识不变；发送前撤回可阻断", async () => {
  const calls: Request[] = [];
  let failSecond = true;
  const tokens = ["a", "b"].map((v) => ({
    apns_token: v.repeat(64),
    environment: "sandbox",
    updated_at: 1,
  }));
  const bindings = {
    APNS_PRIVATE_KEY: env.APNS_PRIVATE_KEY,
    APNS_TEAM_ID: env.APNS_TEAM_ID,
    APNS_KEY_ID: env.APNS_KEY_ID,
    APNS_TOPIC: env.APNS_TOPIC,
    DB: {
      prepare: () => ({
        bind: () => ({ all: async () => ({ results: tokens }) }),
      }),
    },
    APNS_TRANSPORT: {
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        calls.push(request);
        if (request.url.endsWith("b".repeat(64)) && failSecond)
          return new Response("{}", { status: 503 });
        return new Response(null, { status: 200 });
      },
    },
  } as unknown as Env;
  const accepted = new Set<string>();
  let valid = true;
  const route = {
    kind: "proactive" as const,
    conversationId: "private",
    deliveryId: "01900000-0000-7000-8000-000000000001",
    preview: "有件事需要你看一下",
    stillValid: () => valid,
    acceptedDevice: (hash: string) => accepted.has(hash),
    recordAcceptedDevice: (hash: string) => {
      accepted.add(hash);
    },
  };
  expect(await notifyPublished(bindings, ["member"], "message", route)).toBe(
    "retry",
  );
  expect(accepted.size).toBe(1);
  failSecond = false;
  expect(await notifyPublished(bindings, ["member"], "message", route)).toBe(
    "accepted",
  );
  expect(calls).toHaveLength(3);
  expect(accepted.size).toBe(2);
  expect(
    calls.every(
      (r) =>
        r.headers.get("apns-id") === route.deliveryId &&
        r.headers.get("apns-collapse-id") === "message",
    ),
  ).toBe(true);
  valid = false;
  expect(await notifyPublished(bindings, ["member"], "message", route)).toBe(
    "cancelled",
  );
  expect(calls).toHaveLength(3);
});
