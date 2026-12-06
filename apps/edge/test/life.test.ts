import {
  SELF,
  env,
  applyD1Migrations,
  runInDurableObject,
  runDurableObjectAlarm,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, it, expect } from "vitest";
import { DoSqlDriver } from "../src/do/sql-driver";
import { publishLifeReminder, systemClock, updateTimezone } from "@cattt/core";
import { verifyConnectorState } from "../src/connectors/oauth";
import type { Env } from "../src/env";
declare global {
  namespace Cloudflare {
    interface Env extends EdgeBindings {
      MIGRATIONS: D1Migration[];
    }
  }
}
type EdgeBindings = Env;
beforeAll(() => applyD1Migrations(env.DB, env.MIGRATIONS));
function api(
  path: string,
  token: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  return SELF.fetch("https://cattt.test/api/" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "X-Timezone": "UTC",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function json(r: Promise<Response>): Promise<any> {
  const response = await r;
  expect(response.ok, await response.clone().text()).toBe(true);
  return response.json();
}
async function home() {
  const a = await json(
    api("auth/login", "", {
      email: crypto.randomUUID() + "@example.com",
      deviceId: "test",
      nickname: "测试",
    }),
  );
  const house = await json(api("households", a.accessToken, {}));
  const b = await json(
    api("auth/login", "", {
      email: crypto.randomUUID() + "@example.com",
      deviceId: "test-b",
      nickname: "另一位",
    }),
  );
  const invite = await json(api("households/invites", a.accessToken, {}));
  await json(api("households/join", b.accessToken, invite));
  return { a, b, stub: env.HOUSEHOLDS.getByName(house.householdId) };
}
async function authorize(
  a: any,
  provider = "notion",
  gmailQuery = "label:课程 newer_than:30d",
) {
  const start = await json(
    api("life/connect", a.accessToken, {
      provider,
      consent: true,
      scope:
        provider === "notion"
          ? { notionPages: ["0".repeat(32)] }
          : { gmailQuery },
    }),
  );
  const url = new URL(start.url),
    state = url.searchParams.get("state")!;
  expect(url.searchParams.get("redirect_uri")).toBe(
    "https://cattt.test/connectors/callback",
  );
  const callback = await SELF.fetch(
    "https://cattt.test/connectors/callback?state=" +
      encodeURIComponent(state) +
      "&code=test",
  );
  expect(callback.status, await callback.clone().text()).toBe(200);
  return { state, url };
}
it("DO成功或拒绝不读正文的请求时，返回前结束多段请求流", async () => {
  const { a, b, stub } = await home();
  await authorize(a);
  const { connections } = await json(api("life", a.accessToken));
  for (const [member, status] of [[b.userId, 403], [a.userId, 200]] as const) {
    await runInDurableObject(stub, async (instance) => {
      let chunks = 0;
      const request = new Request(
        `https://cattt.test/life/connections/${connections[0].id}/disconnect`,
        {
          method: "POST",
          headers: { "x-member": member },
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (chunks === 3) controller.close();
              else {
                chunks++;
                controller.enqueue(new TextEncoder().encode("ignored"));
              }
            },
          }),
        },
      );
      const response = await instance.fetch(request);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(
        status === 200 ? { ok: true } : { error: "forbidden" },
      );
      expect(chunks).toBe(3);
      expect(request.bodyUsed).toBe(true);
    });
  }
});
it("Notion OAuth一次使用、私密同步、完成反馈、断开与凭据不出库", async () => {
  const { a, b, stub } = await home();
  const { state } = await authorize(a);
  expect(
    (
      await SELF.fetch(
        "https://cattt.test/connectors/callback?state=" +
          encodeURIComponent(state) +
          "&code=test",
      )
    ).status,
  ).toBe(400);
  let overview = await json(api("life", a.accessToken));
  const id = overview.connections[0].id;
  overview = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(overview.connections[0].status).toBe("active");
  expect(overview.items[0].title).toContain("MAT202");
  expect(JSON.stringify(overview)).not.toContain("private-access-token");
  expect(JSON.stringify(overview)).not.toContain("private-refresh-token");
  expect((await json(api("life", b.accessToken))).items).toEqual([]);
  expect(
    (await api(`life/connections/${id}/sync`, b.accessToken, {})).status,
  ).toBe(403);
  expect(
    (
      await api(`life/items/${overview.items[0].id}/respond`, b.accessToken, {
        action: "done",
      })
    ).status,
  ).toBe(403);
  await json(
    api(`life/items/${overview.items[0].id}/respond`, a.accessToken, {
      action: "done",
    }),
  );
  overview = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(overview.items[0].status).toBe("done");
  await runInDurableObject(stub, (_instance, ctx) => {
    const db = new DoSqlDriver(ctx.storage);
    expect(
      db.queryOne<any>("SELECT credentials_json FROM life_connections")!
        .credentials_json,
    ).not.toContain("private-access-token");
  });
  const exported = await json(api("households/export", a.accessToken, {}));
  expect(JSON.stringify(exported)).not.toContain("private-access-token");
  await json(api(`life/connections/${id}/disconnect`, a.accessToken, {}));
  expect((await json(api("life", a.accessToken))).items).toEqual([]);
});
it("OAuth state防篡改且绑定家庭，未授权不能接入", async () => {
  const { a } = await home();
  expect((await api("life/connect", "", { provider: "notion" })).status).toBe(
    401,
  );
  expect(
    (
      await api("life/connect", a.accessToken, {
        provider: "notion",
        consent: true,
        scope: {},
      })
    ).status,
  ).toBe(400);
  const { state } = await authorize(a);
  expect(await verifyConnectorState(env, state + "x")).toBeNull();
  expect(
    (
      await SELF.fetch(
        "https://cattt.test/connectors/callback?state=invalid&code=test",
      )
    ).status,
  ).toBe(400);
});
it("真实workerd alarm发布本人提醒并通过增量同步可读，伴侣看不到", async () => {
  const { a, b, stub } = await home();
  await authorize(a);
  const overview = await json(api("life", a.accessToken));
  const id = overview.connections[0].id;
  await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  await runInDurableObject(stub, (_instance, ctx) => {
    const db = new DoSqlDriver(ctx.storage);
    const offset = new Date().getUTCHours() - 12,
      tz = offset ? "Etc/GMT" + (offset > 0 ? "+" : "") + offset : "UTC";
    updateTimezone(db, Date.now(), a.userId, tz);
    db.exec("UPDATE scheduled_jobs SET run_at=? WHERE kind='life_reminder'", [
      Date.now() - 1,
    ]);
    return ctx.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(stub);
  const own = await json(api("sync?after_seq=0", a.accessToken));
  const peer = await json(api("sync?after_seq=0", b.accessToken));
  expect(JSON.stringify(own)).toContain("MAT202");
  expect(JSON.stringify(peer)).not.toContain("MAT202");
});
it("Gmail只读离线授权、模型抽取与过大范围明确报错", async () => {
  const { a } = await home();
  const { url } = await authorize(a, "gmail");
  expect(url.searchParams.get("scope")).toBe(
    "https://www.googleapis.com/auth/gmail.readonly",
  );
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  await json(
    api(
      "byok",
      a.accessToken,
      {
        key: "test-private-key",
        provider: "custom",
        baseUrl: "https://model.example.com",
        smart: "smart",
        fast: "fast",
      },
      "PUT",
    ),
  );
  let state = await json(api("life", a.accessToken));
  const id = state.connections[0].id;
  state = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(state.connections[0].status).toBe("active");
  expect(state.items[0].title).toBe("MAT202 作业");
  await json(api(`life/connections/${id}/disconnect`, a.accessToken, {}));
  await authorize(a, "gmail", "too-large");
  state = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(state.connections[0].lastError).toBe("scope_too_large");
  expect(state.connections[0].status).toBe("error");
});

it("通知偏好按本人保存；消息反馈与隐藏经HTTP和同步投影生效", async () => {
  const { a, b, stub } = await home();
  await authorize(a);
  let overview = await json(api("life", a.accessToken));
  await json(
    api(
      `life/connections/${overview.connections[0].id}/sync`,
      a.accessToken,
      {},
    ),
  );
  const settings = await json(
    api(
      "settings",
      a.accessToken,
      {
        notifications: {
          startMinute: 0,
          endMinute: 0,
          dailyLimit: 3,
          minIntervalMinutes: 30,
        },
      },
      "PUT",
    ),
  );
  expect(settings.notifications.dailyLimit).toBe(3);
  expect(
    (await json(api("settings", b.accessToken))).notifications.dailyLimit,
  ).toBe(12);
  expect(
    (
      await api(
        "settings",
        a.accessToken,
        { notifications: { dailyLimit: -1 } },
        "PUT",
      )
    ).status,
  ).toBe(400);
  const message = await runInDurableObject(stub, (_actor, ctx) => {
    const db = new DoSqlDriver(ctx.storage);
    const item = db.queryOne<any>("SELECT * FROM life_items")!;
    db.exec("UPDATE scheduled_jobs SET run_at=? WHERE kind='life_reminder'", [
      Date.now() - 1,
    ]);
    db.exec("UPDATE notification_candidates SET not_before=?", [
      Date.now() - 1,
    ]);
    const published = publishLifeReminder(
      db,
      systemClock,
      item.id,
      item.revision,
    );
    return (
      published ??
      db.queryOne<any>(
        "SELECT m.id,m.conversation_id AS conversationId FROM messages m JOIN notification_candidates c ON c.message_id=m.id WHERE c.source_kind='life' ORDER BY m.created_at DESC LIMIT 1",
      )
    );
  });
  expect(message?.id).toBeTruthy();
  expect(
    (
      await api(`messages/${message.id}/feedback`, b.accessToken, {
        action: "hide",
      })
    ).status,
  ).toBe(403);
  await json(
    api(`messages/${message.id}/feedback`, a.accessToken, { action: "hide" }),
  );
  const messages = await json(
    api(`conversations/${message.conversationId}/messages`, a.accessToken),
  );
  expect(messages.find((m: any) => m.id === message.id)).toMatchObject({
    hidden: true,
    proactive: true,
  });
  await json(
    api(`messages/${message.id}/feedback`, a.accessToken, {
      action: "undo_hide",
    }),
  );
  const feedback = await json(
    api(`messages/${message.id}/feedback`, a.accessToken, {
      action: "incorrect",
    }),
  );
  expect(feedback.notice).toContain("将核查");
  const updated = await json(
    api(`conversations/${message.conversationId}/messages`, a.accessToken),
  );
  expect(updated.find((m: any) => m.id === message.id)).toMatchObject({
    hidden: false,
    review_state: "pending",
  });
  overview = await json(api("life", a.accessToken));
  expect(overview.items[0].status).toBe("needs_correction");
  const sync = await json(api("sync", a.accessToken));
  const projected = sync
    .filter((e: any) => e.entity_id === message.id)
    .map((e: any) => JSON.parse(e.payload_json));
  expect(projected.some((p: any) => p.review_state === "pending")).toBe(true);
});

it("抽取版本升级重算未改原文，随后复用缓存且保留本人完成状态", async () => {
  const { a, stub } = await home();
  await authorize(a, "gmail");
  await json(api("byok", a.accessToken, { provider: "deepseek", key: "test" }, "PUT"));
  let state = await json(api("life", a.accessToken));
  const id = state.connections[0].id;
  state = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(state.connections[0].status).toBe("active");
  const itemId = state.items[0].id;
  await json(api(`life/items/${itemId}/respond`, a.accessToken, { action: "done" }));
  await runInDurableObject(stub, (_instance, ctx) => {
    const db = new DoSqlDriver(ctx.storage);
    db.exec("UPDATE life_documents SET extraction_version=0");
    db.exec("UPDATE life_items SET due_at=1");
  });
  state = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(state.items).toHaveLength(1);
  expect(state.items[0].id).toBe(itemId);
  expect(state.items[0].dueAt).toBe(Date.parse("2026-12-20T18:00:00Z"));
  expect(state.items[0].status).toBe("done");
  await runInDurableObject(stub, (_instance, ctx) => {
    const db = new DoSqlDriver(ctx.storage);
    expect(db.queryOne<any>("SELECT extraction_version FROM life_documents")!.extraction_version).toBe(3);
    // Poison only the cached value: a repeat source must not invoke extraction again.
    db.exec("UPDATE life_items SET due_at=2");
    const row = db.queryOne<Record<string, unknown>>("SELECT * FROM life_items")!;
    for (let n=0;n<26;n++) {
      const old: Record<string, unknown> = { ...row, id: crypto.randomUUID(), source_key: "old-"+n, source_state: "unavailable" };
      const columns=Object.keys(old);
      db.exec("INSERT INTO life_items("+columns.join(",")+") VALUES("+columns.map(()=>"?").join(",")+")", columns.map(k=>old[k] as string | number | null));
    }

  });
  state = await json(api(`life/connections/${id}/sync`, a.accessToken, {}));
  expect(state.connections[0].status).toBe("active");
  expect(state.items.find((i: any) => i.id === itemId).dueAt).toBe(2);
  expect(state.items.find((i: any) => i.id === itemId).status).toBe("done");
});
