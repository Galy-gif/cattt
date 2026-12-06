import { base64url, encodedJson } from "../auth/jwt";
import type { Env } from "../env";
export async function notifyPublished(
  env: Env,
  recipients: string[],
  entityId: string,
  route?: {
    kind: "proactive" | "cat_diary" | "report" | "reminder";
    conversationId: string;
    preview?: string;
    stillValid?: () => boolean;
    deliveryId?: string;
    acceptedDevice?: (hash: string) => boolean;
    recordAcceptedDevice?: (hash: string) => void;
  },
) {
  const {
    APNS_PRIVATE_KEY: pem,
    APNS_TEAM_ID: iss,
    APNS_KEY_ID: kid,
    APNS_TOPIC: topic,
  } = env;
  if (!pem || !iss || !kid || !topic) return "unavailable" as const;
  let accepted = 0,
    retry = false;
  const alert =
    route &&
    (Array.from(route.preview?.trim() ?? "")
      .slice(0, 60)
      .join("") ||
      {
        reminder: "约定时间到了",
        cat_diary: "团子写好了今天的日记",
        report: "团子有新动态",
        proactive: "团子给你留了句话",
      }[route.kind]);
  const raw = Uint8Array.from(
    atob(pem.replace(/-----[^-]+-----|\s/g, "")),
    (c) => c.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    raw,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const body =
    encodedJson({ alg: "ES256", kid }) +
    "." +
    encodedJson({ iss, iat: Math.floor(Date.now() / 1000) });
  const jwt =
    body +
    "." +
    base64url(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(body),
        ),
      ),
    );
  for (const id of recipients) {
    const tokens = await env.DB.prepare(
      "SELECT apns_token,environment,updated_at FROM device_push_tokens WHERE user_id=?",
    )
      .bind(id)
      .all<{ apns_token: string; environment: string; updated_at: number }>();
    for (const t of tokens.results) {
      if (route?.stillValid && !route.stillValid()) return "cancelled" as const;
      const deviceHash = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              t.environment + ":" + t.apns_token + ":" + t.updated_at,
            ),
          ),
        ),
      )
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
      if (route?.acceptedDevice?.(deviceHash)) {
        accepted++;
        continue;
      }
      if (route?.stillValid && !route.stillValid()) return "cancelled" as const;
      const transport = env.APNS_TRANSPORT;
      const send = transport ? transport.fetch.bind(transport) : fetch;
      const response = await send(
        `https://api${t.environment === "sandbox" ? ".sandbox" : ""}.push.apple.com/3/device/${encodeURIComponent(t.apns_token)}`,
        {
          method: "POST",
          signal: AbortSignal.timeout(15000),
          redirect: "manual",
          headers: {
            authorization: "bearer " + jwt,
            "apns-topic": topic,
            "apns-push-type": alert ? "alert" : "background",
            "apns-priority": alert ? "10" : "5",
            ...(route?.deliveryId && {
              "apns-id": route.deliveryId,
              "apns-collapse-id": entityId,
            }),
          },
          body: JSON.stringify({
            aps: alert
              ? { alert: { title: "团子", body: alert } }
              : { "content-available": 1 },
            entityId,
            ...(route && {
              conversationId: route.conversationId,
              kind: route.kind,
            }),
          }),
        },
      ).catch(() => undefined); // 离线设备仍可通过增量同步读取结果。
      if (response?.ok) {
        accepted++;
        route?.recordAcceptedDevice?.(deviceHash);
      } else if (!response || response.status === 429 || response.status >= 500)
        retry = true;
      if (
        response?.status === 410 ||
        (response?.status === 400 &&
          (await response.json<{ reason?: string }>().catch(() => null))
            ?.reason === "BadDeviceToken")
      )
        await env.DB.prepare(
          "DELETE FROM device_push_tokens WHERE user_id=? AND apns_token=? AND environment=? AND updated_at=?",
        )
          .bind(id, t.apns_token, t.environment, t.updated_at)
          .run();
    }
  }
  return retry
    ? ("retry" as const)
    : accepted
      ? ("accepted" as const)
      : ("unavailable" as const);
}
