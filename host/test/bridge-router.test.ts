import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock/index.ts";
import { Gateway } from "../src/gateway/index.ts";
import { startConfiguredHost } from "../src/runtime/application.ts";
import { bridgeProposals } from "../src/store/schema/bridge.ts";

async function launch(dir: string, clock: ManualClock, name: string) {
  const gateway = new Gateway({ lanPort: 0, peerPort: 0, tls: { ips: () => [], hostname: name } });
  const host = await startConfiguredHost({
    dataDir: dir, port: 0, clock, hostName: name,
    model: {
      MODEL_PROVIDER: "mock",
      OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:11434/v1",
      OPENAI_COMPAT_THINKING_PARAM: "reasoning_effort",
      MAOMAO_DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      CHAT_THINKING: "disabled",
      ROUTER_THINKING: "disabled",
      WORKER_THINKING: "enabled",
      EXTRACT_THINKING: "disabled",
      MODEL_DAILY_CALL_LIMIT: 120,
      MODEL_DAILY_TOKEN_LIMIT: 2_000_000,
      MODEL_LOCAL_CONCURRENCY: 1,
      MODEL_CLOUD_CONCURRENCY: 0,
      MODEL_MOCK_CONCURRENCY: 0,
      MOCK_DELAY_MS: 1,
    },
  }, gateway, { pollIntervalMs: 40 });
  const adminToken = readFileSync(join(dir, "host-admin.token"), "utf8");
  return { host, gateway, adminToken };
}

async function http(port: number, path: string, method = "GET", body?: unknown, token?: string) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, label: string, timeoutMs = 3000): Promise<T> {
  const start = performance.now();
  while (true) {
    const value = await fn();
    if (predicate(value)) return value;
    if (performance.now() - start > timeoutMs) {
      throw new Error(`waitFor(${label}) timeout: ${JSON.stringify(value)}`);
    }
    await Bun.sleep(40);
  }
}

test("Phase 2：自主三路桥接路由（旅游进群 @伴侣、心情低落私发、私密不桥接、日限额与 72h 轻确认冷却）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cattt-bridge-"));
  const clock = new ManualClock("bridge-host", Date.UTC(2026, 10, 30, 10, 0, 0));
  const run = await launch(dir, clock, "Shared-Mac");
  try {
    const mA = (await http(run.gateway.port!, "/host/members", "POST", { display_name: "小林" }, run.adminToken)).body.member;
    const pA = (await http(run.gateway.port!, "/host/pairing-codes", "POST", { member_id: mA.id }, run.adminToken)).body;
    const a = (await http(run.gateway.port!, "/v2/pair", "POST", { code: pA.code, device_name: "小林手机" })).body;

    const inv = (await http(run.gateway.port!, "/v2/invites", "POST", { display_name: "小周" }, a.device_token)).body;
    const b = (await http(run.gateway.port!, "/v2/invites/accept", "POST", {
      code: inv.code, display_name: "小周", device_name: "小周手机",
    })).body;

    const convsA = (await http(run.gateway.port!, "/v2/conversations", "GET", undefined, a.device_token)).body.conversations;
    const directA = convsA.find((c: any) => c.kind === "direct")!;
    const group = convsA.find((c: any) => c.kind === "group")!;
    const convsB = (await http(run.gateway.port!, "/v2/conversations", "GET", undefined, b.device_token)).body.conversations;
    const directB = convsB.find((c: any) => c.kind === "direct")!;

    // 1. private 消息绝不触发任何桥接
    const privPlan = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-priv-1",
      text: "下个月想去京都旅游规划一下，但先别发出去。",
      visibility: "private",
    }, a.device_token);
    expect(privPlan.status).toBe(201);
    await Bun.sleep(150);
    expect(run.host.store.db.select().from(bridgeProposals)
      .where(eq(bridgeProposals.sourceMessageId, privPlan.body.message.id)).all()).toEqual([]);

    // 2. shared 旅游规划 → 自动发到「我们仨」群聊并 @小周
    clock.advance(5000);
    const sharedPlan = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-plan-1",
      text: "下个月我想去冲绳旅游，想住海边安静点的酒店。",
      visibility: "shared",
    }, a.device_token);
    expect(sharedPlan.status).toBe(201);

    const groupMsgs = await waitFor(
      async () => (await http(run.gateway.port!, `/v2/conversations/${group.id}/messages`, "GET", undefined, b.device_token)).body.messages,
      (list: any[]) => list.some((m) => m.author.kind === "cat" && m.text.includes("@小周") && m.text.includes("冲绳")),
      "group-plan",
    );
    expect(groupMsgs.filter((m: any) => m.text.includes("冲绳"))).toHaveLength(1);

    // 3. shared 心情低落 → 自动私发到伴侣小周单聊，不进群聊
    clock.advance(5000);
    const emo1 = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-emo-1",
      text: "今天评审被疯狂挑刺，我心情不好也很委屈。",
      visibility: "shared",
    }, a.device_token);
    expect(emo1.status).toBe(201);

    const bDirectMsgs = await waitFor(
      async () => (await http(run.gateway.port!, `/v2/conversations/${directB.id}/messages`, "GET", undefined, b.device_token)).body.messages,
      (list: any[]) => list.some((m) => m.author.kind === "cat" && m.text.includes("小林今天跟我提了一句")),
      "partner-direct-emo",
    );
    expect(bDirectMsgs.filter((m: any) => m.text.includes("小林今天跟我提了一句"))).toHaveLength(1);
    const groupAfterEmo = (await http(run.gateway.port!, `/v2/conversations/${group.id}/messages`, "GET", undefined, b.device_token)).body.messages;
    expect(groupAfterEmo.some((m: any) => m.text.includes("心情不好") || m.text.includes("评审"))).toBe(false);

    // 4. 同一天第二条自动情绪私聊 → 命中每人每天 1 条上限，静默 dropped（reason = daily_limit）
    clock.advance(5000);
    const emo2 = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-emo-2",
      text: "晚上还是很焦虑好累。",
      visibility: "shared",
    }, a.device_token);
    expect(emo2.status).toBe(201);
    const emo2Proposal = await waitFor(
      () => run.host.store.db.select().from(bridgeProposals)
        .where(eq(bridgeProposals.sourceMessageId, emo2.body.message.id)).get(),
      (row) => row !== undefined,
      "emo2-daily-limit",
    );
    expect(emo2Proposal?.state).toBe("dropped");
    expect(emo2Proposal?.reason).toBe("daily_limit");

    // 5. 次日（+25 小时）：模糊情绪触发偶发轻确认（light_ask）→ 确认后发出，且 72h 内冷却
    clock.advance(25 * 60 * 60 * 1000);
    const ambig1 = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-ambig-1",
      text: "今天压力好大有点崩溃，有点纠结该不该让小周知道。",
      visibility: "shared",
    }, a.device_token);
    expect(ambig1.status).toBe(201);

    const proposals = await waitFor(
      async () => (await http(run.gateway.port!, "/v2/bridge/proposals", "GET", undefined, a.device_token)).body.proposals,
      (list: any[]) => list.some((p) => p.source_message_id === ambig1.body.message.id && p.state === "awaiting_confirmation"),
      "ambig1-light-ask",
    );
    const targetProposal = proposals.find((p: any) => p.source_message_id === ambig1.body.message.id)!;
    expect(targetProposal.confirmation_mode).toBe("light_ask");
    expect(targetProposal.route).toBe("partner_direct");

    const confirmed = await http(run.gateway.port!, `/v2/bridge/proposals/${targetProposal.id}/respond`, "POST", {
      action: "confirm",
    }, a.device_token);
    expect(confirmed.status).toBe(200);
    await waitFor(
      async () => (await http(run.gateway.port!, `/v2/conversations/${directB.id}/messages`, "GET", undefined, b.device_token)).body.messages,
      (list: any[]) => list.filter((m) => m.author.kind === "cat" && m.text.includes("小林今天跟我提了一句")).length === 2,
      "ambig1-confirmed-dispatch",
    );

    // 再过 25 小时（仍在 72 小时轻确认冷却内）
    clock.advance(25 * 60 * 60 * 1000);
    const ambig2 = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-ambig-2",
      text: "今天又很委屈难过，还是很纠结该不该让他知道。",
      visibility: "shared",
    }, a.device_token);
    const ambig2Proposal = await waitFor(
      () => run.host.store.db.select().from(bridgeProposals)
        .where(eq(bridgeProposals.sourceMessageId, ambig2.body.message.id)).get(),
      (row) => row !== undefined,
      "ambig2-cooldown",
    );
    expect(ambig2Proposal?.state).toBe("dropped");
    expect(ambig2Proposal?.reason).toBe("light_ask_cooldown");

    // 6. 口头禁止“别告诉 TA”永远一票否决
    clock.advance(5000);
    const vetoed = await http(run.gateway.port!, `/v2/conversations/${directA.id}/messages`, "POST", {
      client_message_id: "b-veto-1",
      text: "别告诉小周，我想下周末去三亚旅游。",
      visibility: "shared",
    }, a.device_token);
    expect(vetoed.status).toBe(201);
    await Bun.sleep(150);
    expect(run.host.store.db.select().from(bridgeProposals)
      .where(and(eq(bridgeProposals.sourceMessageId, vetoed.body.message.id), eq(bridgeProposals.state, "dispatched"))).all()).toEqual([]);
  } finally {
    await run.host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
