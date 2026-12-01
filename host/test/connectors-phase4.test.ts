import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock/index.ts";
import { FeishuConnectorAdapter } from "../src/connectors/feishu.ts";
import { McpCustomConnectorAdapter } from "../src/connectors/mcp.ts";
import { NotionConnectorAdapter } from "../src/connectors/notion.ts";
import { ConnectorService } from "../src/connectors/service.ts";
import { connectorTools } from "../src/connectors/tools.ts";
import { Gateway } from "../src/gateway/index.ts";
import { modelConfigFromEnv } from "../src/llm/config.ts";
import { startConfiguredHost } from "../src/runtime/application.ts";
import { listOwnerRawItems, listVisibleConnectorSignals } from "../src/store/connectors.ts";
import { issueTestDevice } from "./identity-fixture.ts";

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

test("Phase 4：Notion 白名单页、飞书可选插件与 MCP 读白名单/写显式确认门禁", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cattt-phase4-"));
  const clock = new ManualClock("host-p4", Date.UTC(2026, 11, 1, 2, 0, 0));

  const notionRequestedUrls: string[] = [];
  const notionAdapter = new NotionConnectorAdapter({
    fetchFn: async (url, init) => {
      notionRequestedUrls.push(`${init.method ?? "GET"} ${url}`);
      if (url.endsWith("/pages/page-work-1")) {
        return Response.json({
          id: "page-work-1",
          archived: false,
          properties: { Name: { type: "title", title: [{ plain_text: "Q4 保密战略路线图" }] } },
        });
      }
      if (url.includes("/blocks/page-work-1/children")) {
        return Response.json({
          results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "绝密内容".repeat(500) }] } }],
        });
      }
      if (url.endsWith("/pages/page-shared-trip")) {
        return Response.json({
          id: "page-shared-trip",
          archived: false,
          properties: { Name: { type: "title", title: [{ plain_text: "元旦成都旅行清单" }] } },
        });
      }
      if (url.includes("/blocks/page-shared-trip/children")) {
        if (init.method === "PATCH") {
          return Response.json({ ok: true });
        }
        return Response.json({
          results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "第一天宽窄巷子，第二天熊猫基地" }] } }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const feishuAdapter = new FeishuConnectorAdapter({
    fetchFn: async (url) => {
      if (url.includes("/docx/v1/documents/doc_work_01/raw_content")) {
        return Response.json({
          code: 0,
          data: { title: "年度晋升答辩稿", content: "仅本人可见的晋升材料" },
        });
      }
      if (url.includes("/calendar/v4/calendars/cal_feishu_01/events")) {
        return Response.json({
          code: 0,
          data: {
            items: [{
              event_id: "fs-evt-1",
              summary: "飞书秘密客户评审会",
              description: "内部会议",
              status: "confirmed",
              start_time: { timestamp: String(Math.floor(Date.UTC(2026, 11, 1, 10, 0, 0) / 1000)) },
              end_time: { timestamp: String(Math.floor(Date.UTC(2026, 11, 1, 11, 30, 0) / 1000)) },
            }],
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const mcpCalls: Array<{ method: string; name?: string; arguments?: unknown }> = [];
  const mcpAdapter = new McpCustomConnectorAdapter({
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string; params: Record<string, any> };
      mcpCalls.push({ method: req.method, name: req.params?.name, arguments: req.params?.arguments });
      if (req.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            tools: [
              { name: "search_issues", description: "Search issues" },
              { name: "create_issue", description: "Create an issue" },
              { name: "drop_database", description: "Dangerous unlisted tool" },
            ],
          },
        });
      }
      if (req.method === "tools/call" && req.params.name === "search_issues") {
        if (req.params.arguments?.trigger_error) {
          return Response.json({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "upstream timeout" } });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { items: [{ id: "ISS-1", title: "修复同步重试" }], padding: "x".repeat(1200) },
        });
      }
      if (req.method === "tools/call" && req.params.name === "create_issue") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { created: true, issue_id: "ISS-99" },
        });
      }
      return new Response("bad request", { status: 400 });
    },
  });

  const connectorService = new ConnectorService(undefined, [notionAdapter, feishuAdapter, mcpAdapter]);
  const gw = new Gateway({ lanPort: 0, tls: { ips: () => [], hostname: "test-p4" } });
  const host = await startConfiguredHost({
    dataDir: dir,
    port: 0,
    clock,
    model: modelConfigFromEnv({ MODEL_PROVIDER: "echo" }),
    connectors: connectorService,
  }, gw, { pollIntervalMs: 100 });

  try {
    const devA = issueTestDevice(host, "阿林");
    const devB = issueTestDevice(host, "小周");
    const actorA = { householdId: host.householdId, memberId: devA.memberId, deviceId: devA.deviceId, hostId: host.hostId };

    // 1. Notion 空白名单拒绝同步（防止全库扫描）
    const emptyNotion = await http(gw.port!, "/v2/connectors", "POST", {
      kind: "notion",
      display_name: "空白名单 Notion",
      scope_config: {},
      encrypted_credentials: "secret_notion_tok",
    }, devA.token);
    expect(emptyNotion.status).toBe(201);
    const badSync = await http(gw.port!, `/v2/connectors/${emptyNotion.body.account.id}/sync`, "POST", {}, devA.token);
    expect(badSync.status).toBe(400);
    expect(notionRequestedUrls.length).toBe(0);

    // 2. Notion 白名单页同步 + 长度截断 + 仅 shared_page_ids 进入共享信号
    const notionAcc = await http(gw.port!, "/v2/connectors", "POST", {
      kind: "notion",
      display_name: "阿林的 Notion",
      scope_config: {
        allowed_page_ids: ["page-work-1", "page-shared-trip"],
        shared_page_ids: ["page-shared-trip"],
        max_chars_per_page: 250,
      },
      visibility_mode: "shared_facts",
      encrypted_credentials: "secret_notion_tok",
    }, devA.token);
    expect(notionAcc.status).toBe(201);
    const notionSync = await http(gw.port!, `/v2/connectors/${notionAcc.body.account.id}/sync`, "POST", {}, devA.token);
    expect(notionSync.status).toBe(200);
    expect(notionSync.body.stored_raw_count).toBe(2);
    expect(notionRequestedUrls.every((u) => !u.includes("/search"))).toBe(true);

    const rawNotes = listOwnerRawItems(host.store.db, {
      householdId: host.householdId, ownerMemberId: devA.memberId, kinds: ["note"],
    });
    const workNote = rawNotes.find((r) => r.externalId === "notion:page:page-work-1")!;
    expect(workNote.bodyText.length).toBeLessThanOrEqual(250);

    // 伴侣小周只看到共享旅行清单摘要，绝看不到 Q4 保密战略路线图
    const partnerSignals = listVisibleConnectorSignals(host.store.db, {
      householdId: host.householdId, audienceMemberIds: [devB.memberId],
    });
    expect(partnerSignals.some((s) => s.redactedLabel.includes("元旦成都旅行清单"))).toBe(true);
    expect(JSON.stringify(partnerSignals)).not.toContain("保密战略");

    // 3. 飞书白名单文档 + 日历同步：工作文档留本地 L1，飞书日历转为脱敏忙碌时段
    const feishuAcc = await http(gw.port!, "/v2/connectors", "POST", {
      kind: "feishu",
      display_name: "阿林飞书",
      scope_config: {
        allowed_doc_tokens: ["doc_work_01"],
        allowed_calendar_ids: ["cal_feishu_01"],
      },
      visibility_mode: "shared_redacted",
      encrypted_credentials: "feishu_user_tok",
    }, devA.token);
    expect(feishuAcc.status).toBe(201);
    const feishuSync = await http(gw.port!, `/v2/connectors/${feishuAcc.body.account.id}/sync`, "POST", {}, devA.token);
    expect(feishuSync.status).toBe(200);
    expect(feishuSync.body.stored_raw_count).toBe(2);

    const signalsAfterFeishu = listVisibleConnectorSignals(host.store.db, {
      householdId: host.householdId, audienceMemberIds: [devB.memberId],
    });
    expect(signalsAfterFeishu.some((s) => s.redactedLabel === "忙碌时段")).toBe(true);
    expect(JSON.stringify(signalsAfterFeishu)).not.toContain("秘密客户评审");
    expect(JSON.stringify(signalsAfterFeishu)).not.toContain("晋升答辩");

    // 4. 通用 MCP Client：读工具白名单自动放行 + 截断 + 失败降级；写工具强制显式确认
    const mcpAcc = await http(gw.port!, "/v2/connectors", "POST", {
      kind: "mcp_custom",
      display_name: "研发工单 MCP",
      scope_config: {
        server_url: "https://mcp.example.local/rpc",
        allowed_read_tools: ["search_issues"],
        allowed_write_tools: ["create_issue"],
        max_result_chars: 300,
      },
      visibility_mode: "private",
      encrypted_credentials: "mcp_bearer_tok",
    }, devA.token);
    expect(mcpAcc.status).toBe(201);
    const mcpSync = await http(gw.port!, `/v2/connectors/${mcpAcc.body.account.id}/sync`, "POST", {}, devA.token);
    expect(mcpSync.status).toBe(200);

    // 群聊工具集中绝不暴露任何个人笔记或外部 MCP 工具
    const groupTools = connectorTools(host, {
      actor: actorA, conversationKind: "group", audienceMemberIds: [devA.memberId, devB.memberId],
    });
    expect(Object.keys(groupTools)).toEqual(["check_couple_availability"]);

    // 单聊工具集只暴露白名单内的只读与写提案工具，未列出的 drop_database 彻底不存在
    const directTools = connectorTools(host, {
      actor: actorA, conversationKind: "direct", audienceMemberIds: [devA.memberId],
    });
    expect(Object.keys(directTools)).toContain("search_my_bound_notes");
    expect(Object.keys(directTools)).toContain("mcp_read_search_issues");
    expect(Object.keys(directTools)).toContain("mcp_write_create_issue");
    expect(Object.keys(directTools).join(",")).not.toContain("drop_database");

    // 读工具自动执行并按 max_result_chars 截断
    const readResult = await directTools.mcp_read_search_issues!.execute({ q: "同步" }) as any;
    expect(readResult.status).toBe("succeeded");
    expect(readResult.data.truncated).toBe(true);
    expect(readResult.data.preview.length).toBeLessThanOrEqual(300);

    // 读工具外部错误走结构化降级，不抛出未捕获异常
    const failedRead = await directTools.mcp_read_search_issues!.execute({ trigger_error: true }) as any;
    expect(failedRead.status).toBe("failed");
    expect(failedRead.code).toBe("mcp_tool_error");

    // 写工具严禁直接执行：调用只生成待确认提案，此时 MCP server 收到 0 次 create_issue
    const writeProposalRes = await directTools.mcp_write_create_issue!.execute({
      summary: "创建工单：优化弱网重连",
      arguments: { title: "优化弱网重连" },
    }) as any;
    expect(writeProposalRes.status).toBe("awaiting_confirmation");
    expect(mcpCalls.filter((c) => c.name === "create_issue").length).toBe(0);

    // 经用户显式确认后，才向 MCP Server 发起一次 create_issue 调用并标记 applied
    const confirmMcp = await http(gw.port!, `/v2/connectors/mcp-proposals/${writeProposalRes.proposal_id}/respond`, "POST", {
      action: "confirm",
    }, devA.token);
    expect(confirmMcp.status).toBe(200);
    expect(confirmMcp.body.proposal.status).toBe("applied");
    expect(JSON.parse(confirmMcp.body.proposal.result_json)).toMatchObject({ created: true, issue_id: "ISS-99" });
    expect(mcpCalls.filter((c) => c.name === "create_issue").length).toBe(1);
  } finally {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
