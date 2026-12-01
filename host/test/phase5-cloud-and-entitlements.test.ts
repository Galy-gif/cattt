import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApnsRelayService, CloudControlPlane, createCloudServer, ManagedModelGateway } from "../../cloud/src/index.ts";
import { decryptByokSecret, encryptByokSecret } from "../src/entitlements/crypto.ts";
import { Gateway } from "../src/gateway/index.ts";
import { modelConfigFromEnv } from "../src/llm/config.ts";
import { startConfiguredHost } from "../src/runtime/application.ts";
import { ModelBudgetExceeded } from "../src/runtime/model.ts";
import { decryptMemberByokKey } from "../src/store/entitlements.ts";
import { listMembers } from "../src/store/identity.ts";
import { memberByokSecrets } from "../src/store/schema/entitlements.ts";
import { modelCalls } from "../src/store/schema/model-calls.ts";
import { issueTestDevice } from "./identity-fixture.ts";

test("Phase 5：BYOK 信封加密防篡改与零明文落盘", () => {
  const master = "kms-master-secret-key-at-least-32-chars-0123456789";
  const secret = "sk-live-secret-deepseek-99887766aabb";
  const enc = encryptByokSecret(master, "household-1", secret);
  expect(enc.maskedHint).toBe("sk-***aabb");
  expect(enc.ciphertextHex).not.toContain("deepseek");
  expect(decryptByokSecret(master, "household-1", enc)).toBe(secret);

  // 跨家庭 AAD 解密必须失败
  expect(() => decryptByokSecret(master, "household-2", enc)).toThrow();
  // 密文或 tag 篡改必须失败
  expect(() => decryptByokSecret(master, "household-1", { ...enc, ciphertextHex: "00" + enc.ciphertextHex.slice(2) })).toThrow();
});

test("Phase 5：云端控制面单家庭 Pod 隔离、休眠唤醒、档位 3 配额计量降级、APNs 中继与一键备份迁回本地", async () => {
  const cloudRoot = mkdtempSync(join(tmpdir(), "cattt-cloud-"));
  const localExportDir = mkdtempSync(join(tmpdir(), "cattt-local-restore-"));
  const kmsMasterKey = "cloud-kms-master-key-for-phase5-integration-test-001";
  const adminToken = "cloud-admin-secret-token";
  const apnsSecret = "cloud-apns-secret-token";

  let upstreamCalls = 0;
  const managedGateway = new ManagedModelGateway(async () => {
    upstreamCalls += 1;
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "喵，收到了。" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 30 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });

  const apnsRelay = new ApnsRelayService(async (payload) => ({
    delivered: true,
    provider_id: `apns-mock-${payload.device_token}`,
  }));

  // 先启动托管网关与云端控制面 HTTP 服务
  let controlPlane!: CloudControlPlane;
  let server!: ReturnType<typeof Bun.serve>;
  const tempPlane = new CloudControlPlane({
    rootDataDir: cloudRoot,
    kmsMasterKey,
    controlAdminToken: adminToken,
    managedGateway,
    apnsRelay,
  });
  const app = createCloudServer({
    controlPlane: tempPlane,
    managedGateway,
    apnsRelay,
    apnsRelaySecret: apnsSecret,
  });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => app.fetch(req) });
  const cloudBase = `http://127.0.0.1:${server.port}`;

  // 用真实网关 URL 重建控制面并共享同一个路由服务
  controlPlane = new CloudControlPlane({
    rootDataDir: cloudRoot,
    kmsMasterKey,
    controlAdminToken: adminToken,
    managedGatewayUrl: `${cloudBase}/v1`,
    managedGateway,
    apnsRelay,
  });
  const liveApp = createCloudServer({
    controlPlane,
    managedGateway,
    apnsRelay,
    apnsRelaySecret: apnsSecret,
  });
  server.reload({ fetch: (req) => liveApp.fetch(req) });

  try {
    // 1. 分配两户物理隔离的单家庭 Pod：H1（档位 3 cloud_managed，60 token 限额）、H2（档位 2 cloud_byok）
    const h1 = await controlPlane.provisionHousehold({
      name: "阿林与小周的云端家",
      tier: "cloud_managed",
      monthlyTokenLimit: 60,
      cloudEndpoint: `${cloudBase}/h/pending`,
    });
    const h2 = await controlPlane.provisionHousehold({
      name: "另一户 BYOK 家",
      tier: "cloud_byok",
    });
    expect(h1.id).not.toBe(h2.id);
    expect(h1.dataDir).not.toBe(h2.dataDir);

    const pod1 = controlPlane.getRunningPod(h1.id)!;
    const pod2 = controlPlane.getRunningPod(h2.id)!;
    const dev1 = issueTestDevice(pod1.host, "阿林");
    const dev2 = issueTestDevice(pod2.host, "小王");

    // 2. 通过公网反代 /h/:id/v2/entitlements 验证两户各自档位与配额
    const ent1 = await fetch(`${cloudBase}/h/${h1.id}/v2/entitlements`, {
      headers: { Authorization: `Bearer ${dev1.token}` },
    }).then((r) => r.json() as Promise<any>);
    expect(ent1.tier).toBe("cloud_managed");
    expect(ent1.monthly_token_limit).toBe(60);
    expect(ent1.remaining_tokens).toBe(60);

    // H2（BYOK）保存加密 API Key，验证密文落盘、只返回脱敏提示、内存中正确解密
    const putByok = await fetch(`${cloudBase}/h/${h2.id}/v2/byok-keys`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${dev2.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "deepseek", label: "我的 DeepSeek", api_key: "sk-byok-real-key-8899" }),
    });
    expect(putByok.status).toBe(200);
    const byokBody = await putByok.json() as any;
    expect(byokBody.key.masked_hint).toBe("sk-***8899");
    expect(JSON.stringify(byokBody)).not.toContain("sk-byok-real-key-8899");

    const dbSecrets = pod2.host.store.db.select().from(memberByokSecrets).all();
    expect(dbSecrets.length).toBe(1);
    expect(JSON.stringify(dbSecrets)).not.toContain("sk-byok-real-key-8899");
    const decrypted = decryptMemberByokKey(pod2.host.store.db, pod2.host.householdId, dev2.memberId, "deepseek", kmsMasterKey);
    expect(decrypted?.apiKey).toBe("sk-byok-real-key-8899");

    // 3. 档位 3 真实走 HostModelRuntime(provider="managed") → ManagedModelGateway → 计量对账 → 配额耗尽平滑拒绝
    const client = pod1.host.models.text("chat");
    let replyText = "";
    for await (const evt of client.stream({
      system: "你是团子",
      messages: [{ role: "user", content: "在吗" }],
      maxOutputTokens: 64,
    })) {
      if (evt.type === "text-delta") {
        replyText += evt.delta;
      }
    }
    expect(replyText).toBe("喵，收到了。");
    expect(upstreamCalls).toBe(1);

    // 账本三方核对一致：model_calls、household_entitlements、ManagedModelGateway ledger 均为 60 tokens
    const calls = pod1.host.store.db.select().from(modelCalls).all();
    expect(calls.length).toBe(1);
    expect((calls[0]!.inputTokens ?? 0) + (calls[0]!.outputTokens ?? 0)).toBe(60);

    const entAfter = await fetch(`${cloudBase}/h/${h1.id}/v2/entitlements`, {
      headers: { Authorization: `Bearer ${dev1.token}` },
    }).then((r) => r.json() as Promise<any>);
    expect(entAfter.monthly_tokens_used).toBe(60);
    expect(entAfter.remaining_tokens).toBe(0);
    expect(entAfter.status).toBe("quota_exhausted");

    const gwQuota = managedGateway.getQuota(pod1.host.householdId)!;
    expect(gwQuota.monthlyTokensUsed).toBe(60);
    expect(gwQuota.status).toBe("quota_exhausted");

    // 配额耗尽后，再次调用平滑抛出 ModelBudgetExceeded，且上游不再被请求
    let budgetError: unknown;
    try {
      for await (const _evt of client.stream({
        system: "你是团子",
        messages: [{ role: "user", content: "再来一句" }],
        maxOutputTokens: 64,
      })) {}
    } catch (error) {
      budgetError = error;
    }
    expect(budgetError).toBeInstanceOf(ModelBudgetExceeded);
    expect(upstreamCalls).toBe(1);

    // 4. 休眠后公网请求自动冷启动唤醒
    await controlPlane.sleepHousehold(h1.id);
    expect(controlPlane.getHousehold(h1.id)!.state).toBe("sleeping");
    const wokeHealth = await fetch(`${cloudBase}/h/${h1.id}/v2/healthz`);
    expect(wokeHealth.status).toBe(200);
    expect(controlPlane.getHousehold(h1.id)!.state).toBe("running");

    // 5. 统一 APNs 推送中继（无 Mac 在线场景）
    const apnsRes = await fetch(`${cloudBase}/apns/dispatch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apnsSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        household_id: h1.id,
        device_token: "iphone-token-001",
        title: "团子",
        body: "今晚 19:00 晚饭和日程撞时间了",
        category: "conflict",
      }),
    });
    expect(apnsRes.status).toBe(200);
    expect(apnsRelay.history.length).toBe(1);
    expect(apnsRelay.history[0]!.payload.category).toBe("conflict");

    // 6. 云端一键备份导出并迁回本地免费版（验证成员与全部数据零丢失）
    const exported = await controlPlane.exportBackup(h1.id);
    controlPlane.importBackupToDirectory(exported.backupPath, localExportDir);
    const localGw = new Gateway({ lanPort: 0, tls: { ips: () => [], hostname: "local-mac" } });
    const localHost = await startConfiguredHost({
      dataDir: localExportDir,
      port: 0,
      model: modelConfigFromEnv({ MODEL_PROVIDER: "echo" }),
    }, localGw, { pollIntervalMs: 100 });
    try {
      const restoredMembers = listMembers(localHost.store.db, localHost.householdId);
      expect(restoredMembers.some((m) => m.displayName === "阿林")).toBe(true);
    } finally {
      await localHost.stop();
    }
  } finally {
    await controlPlane.stopAll();
    server.stop(true);
    rmSync(cloudRoot, { recursive: true, force: true });
    rmSync(localExportDir, { recursive: true, force: true });
  }
}, 45_000);
