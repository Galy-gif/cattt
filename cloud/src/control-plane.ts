import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, z } from "../../host/src/entitlements/cloud-kit.ts";
import { createBackup } from "../../host/src/backup/index.ts";
import type { Clock } from "../../host/src/clock/index.ts";
import { Gateway } from "../../host/src/gateway/index.ts";
import { modelConfigFromEnv } from "../../host/src/llm/config.ts";
import { startConfiguredHost } from "../../host/src/runtime/application.ts";
import type { HostContext } from "../../host/src/runtime/index.ts";
import { setHouseholdEntitlement } from "../../host/src/store/entitlements.ts";
import type { ApnsRelayService } from "./apns-relay.ts";
import type { ManagedModelGateway } from "./managed-gateway.ts";
import type { CloudHouseholdRecord, DeploymentTier } from "./types.ts";

interface RunningPod {
  host: HostContext & { stop(): Promise<void> };
  gateway: Gateway;
  adminToken: string;
}

export interface CloudControlPlaneOptions {
  rootDataDir: string;
  kmsMasterKey: string;
  controlAdminToken: string;
  managedGatewayUrl?: string;
  managedGateway?: ManagedModelGateway;
  apnsRelay?: ApnsRelayService;
  clockFactory?: (householdId: string) => Clock | undefined;
}

const provisionBody = z.strictObject({
  name: z.string().trim().min(1).max(120),
  tier: z.enum(["local_free", "cloud_byok", "cloud_managed"]),
  monthly_token_limit: z.number().int().positive().nullable().optional(),
  cloud_endpoint: z.string().url().max(512).nullable().optional(),
});

/**
 * Cattt Cloud Control Plane（单家庭单实例编排器）。
 * 架构原则：
 * - 每个家庭独占独立数据目录与独立 Bun + SQLite WAL 实例（物理级数据隔离，100% 复用 host/ 代码）；
 * - 支持按需休眠（sleep）与请求触发冷启动唤醒（wake < 1s）；
 * - 支持一键导出标准 SQLite 备份回迁本地 Mac，数据主权可进可退。
 */
export class CloudControlPlane {
  private readonly records = new Map<string, CloudHouseholdRecord>();
  private readonly running = new Map<string, RunningPod>();

  constructor(private readonly options: CloudControlPlaneOptions) {
    mkdirSync(options.rootDataDir, { recursive: true });
  }

  listHouseholds(): CloudHouseholdRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  getHousehold(id: string): CloudHouseholdRecord | undefined {
    const rec = this.records.get(id);
    return rec ? { ...rec } : undefined;
  }

  getRunningPod(id: string): RunningPod | undefined {
    return this.running.get(id);
  }

  async provisionHousehold(input: {
    name: string;
    tier: DeploymentTier;
    monthlyTokenLimit?: number | null;
    cloudEndpoint?: string | null;
  }): Promise<CloudHouseholdRecord> {
    const id = randomUUID();
    const dataDir = join(this.options.rootDataDir, id);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const monthlyLimit = input.tier === "cloud_managed"
      ? (input.monthlyTokenLimit ?? 5_000_000)
      : null;
    const gatewayToken = input.tier === "cloud_managed"
      ? `cmg_${randomBytes(24).toString("hex")}`
      : null;

    const record: CloudHouseholdRecord = {
      id,
      name: input.name,
      tier: input.tier,
      status: "active",
      dataDir,
      state: "sleeping",
      port: null,
      monthlyTokenLimit: monthlyLimit,
      monthlyTokensUsed: 0,
      gatewayToken,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(id, record);
    await this.wakeHousehold(id, input.cloudEndpoint ?? null);
    return this.getHousehold(id)!;
  }

  async wakeHousehold(id: string, cloudEndpoint: string | null = null): Promise<RunningPod> {
    const existing = this.running.get(id);
    if (existing) {
      return existing;
    }
    const record = this.records.get(id);
    if (!record) {
      throw new Error(`household_not_found:${id}`);
    }

    const env: Record<string, string | undefined> = record.tier === "cloud_managed" && this.options.managedGatewayUrl && record.gatewayToken
      ? {
        MODEL_PROVIDER: "managed",
        MANAGED_GATEWAY_URL: this.options.managedGatewayUrl,
        MANAGED_GATEWAY_TOKEN: record.gatewayToken,
        MANAGED_MODEL: "cattt-managed-chat",
        MODEL_CLOUD_CONCURRENCY: "2",
      }
      : { MODEL_PROVIDER: "echo" };

    const gateway = new Gateway({ lanPort: 0, tls: { ips: () => [], hostname: `pod-${id.slice(0, 8)}` } });
    const host = await startConfiguredHost({
      dataDir: record.dataDir,
      port: 0,
      householdName: record.name,
      hostName: `cloud-pod-${id.slice(0, 8)}`,
      clock: this.options.clockFactory?.(id),
      byokMasterKey: this.options.kmsMasterKey,
      model: modelConfigFromEnv(env),
      ...(this.options.apnsRelay
        ? {
          publicationPush: async (intent) => {
            const res = await this.options.apnsRelay!.send({
              household_id: id,
              device_token: intent.memberId,
              title: "团子",
              body: intent.reason === "followup_due" ? "约好的时间到了" : "团子有新的回复",
              conversation_id: intent.conversationId,
              message_id: intent.destination.route === "chat" ? intent.destination.messageId : intent.destination.letterId,
              category: "followup",
            });
            return res.delivered ? "sent" : "dropped";
          },
        }
        : {}),
    }, gateway, { pollIntervalMs: 100 });

    setHouseholdEntitlement(host.store.db, host.clock, host.householdId, {
      tier: record.tier,
      status: record.status,
      monthlyTokenLimit: record.monthlyTokenLimit,
      cloudEndpoint,
    });

    if (record.tier === "cloud_managed" && this.options.managedGateway && record.gatewayToken && record.monthlyTokenLimit !== null) {
      this.options.managedGateway.registerHousehold({
        householdId: host.householdId,
        gatewayToken: record.gatewayToken,
        monthlyTokenLimit: record.monthlyTokenLimit,
        monthlyTokensUsed: record.monthlyTokensUsed,
        status: record.status,
      });
    }

    const adminToken = readFileSync(join(record.dataDir, "host-admin.token"), "utf8").trim();
    const pod: RunningPod = { host, gateway, adminToken };
    this.running.set(id, pod);
    record.state = "running";
    record.port = gateway.port ?? null;
    record.updatedAt = Date.now();
    return pod;
  }

  async sleepHousehold(id: string): Promise<void> {
    const pod = this.running.get(id);
    if (!pod) {
      return;
    }
    await pod.host.stop();
    this.running.delete(id);
    const record = this.records.get(id);
    if (record) {
      record.state = "sleeping";
      record.port = null;
      record.updatedAt = Date.now();
    }
  }

  /** 一键导出单家庭完整 SQLite 备份，供用户随时迁移回本地 Mac（数据主权可进可退）。 */
  async exportBackup(id: string, targetDir?: string): Promise<{ backupId: string; backupPath: string }> {
    const pod = await this.wakeHousehold(id);
    const created = createBackup(pod.host.config.dataDir, pod.host.store, "manual", pod.host.clock);
    const sourcePath = join(pod.host.config.dataDir, "backups", created.id);
    if (targetDir) {
      mkdirSync(targetDir, { recursive: true });
      cpSync(sourcePath, targetDir, { recursive: true });
      return { backupId: created.id, backupPath: targetDir };
    }
    return { backupId: created.id, backupPath: sourcePath };
  }

  /** 将云端导出备份导入到本地或新家庭目录（验证零数据丢失）。 */
  importBackupToDirectory(backupPath: string, targetDataDir: string): void {
    const dbSource = join(backupPath, "cattt.db");
    if (!existsSync(dbSource)) {
      throw new Error(`backup_missing_db:${backupPath}`);
    }
    mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
    cpSync(backupPath, targetDataDir, { recursive: true });
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.running.keys()]) {
      await this.sleepHousehold(id);
    }
  }

  app(): Hono {
    const app = new Hono();

    app.use("/cloud/*", async (c, next) => {
      if (c.req.header("authorization") !== `Bearer ${this.options.controlAdminToken}`) {
        return c.json({ error: { code: "unauthorized" } }, 401);
      }
      await next();
    });

    app.get("/cloud/households", (c) => c.json({ households: this.listHouseholds() }));

    app.post("/cloud/households", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = provisionBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const created = await this.provisionHousehold({
        name: parsed.data.name,
        tier: parsed.data.tier,
        monthlyTokenLimit: parsed.data.monthly_token_limit,
        cloudEndpoint: parsed.data.cloud_endpoint,
      });
      return c.json({ household: created }, 201);
    });

    app.post("/cloud/households/:id/sleep", async (c) => {
      const id = c.req.param("id");
      if (!this.records.has(id)) {
        return c.json({ error: { code: "not_found" } }, 404);
      }
      await this.sleepHousehold(id);
      return c.json({ household: this.getHousehold(id) });
    });

    app.post("/cloud/households/:id/backup", async (c) => {
      const id = c.req.param("id");
      if (!this.records.has(id)) {
        return c.json({ error: { code: "not_found" } }, 404);
      }
      const exported = await this.exportBackup(id);
      return c.json({ backup_id: exported.backupId, backup_path: exported.backupPath });
    });

    // 公网客户端经 /h/:householdId/v2/* 路由到对应家庭的专属 Pod，若休眠则自动冷启动唤醒
    app.all("/h/:householdId/v2/*", async (c) => {
      const id = c.req.param("householdId");
      if (!this.records.has(id)) {
        return c.json({ error: { code: "not_found" } }, 404);
      }
      const pod = await this.wakeHousehold(id);
      const original = new URL(c.req.url);
      const prefix = `/h/${id}`;
      const forwardedPath = original.pathname.slice(prefix.length) + original.search;
      const targetUrl = `http://127.0.0.1:${pod.gateway.port}${forwardedPath}`;
      const headers = new Headers(c.req.raw.headers);
      headers.delete("host");
      const init: RequestInit = {
        method: c.req.method,
        headers,
        ...(c.req.method !== "GET" && c.req.method !== "HEAD" ? { body: c.req.raw.body } : {}),
      };
      return fetch(targetUrl, init);
    });

    return app;
  }
}
