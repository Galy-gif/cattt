import { z } from "zod";
import type { Actor } from "../identity/index.ts";
import type { ToolDefinition } from "../llm/tool-loop.ts";
import type { HostContext } from "../runtime/index.ts";
import { ConnectorError, createMcpToolProposal } from "../store/connectors.ts";
import type { FetchLike } from "./notion.ts";
import type {
  ConnectorAccountRecord,
  ConnectorAdapter,
  McpScopeConfig,
  RawConnectorItemInput,
} from "./types.ts";

export interface McpToolDescriptor {
  name: string;
  description: string;
}

function truncateToolOutput(value: unknown, maxChars: number): unknown {
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxChars) {
    return value;
  }
  return {
    truncated: true,
    preview: serialized.slice(0, maxChars),
  };
}

/**
 * 通用 MCP Client 适配器（JSON-RPC 2.0 over HTTP）。
 * 硬约束：
 * 1. 只放行 allowed_read_tools 与 allowed_write_tools 白名单内的工具，未列工具彻底屏蔽；
 * 2. 写工具绝不直接由模型执行，调用时强制落盘 mcp_tool_proposals（awaiting_confirmation），
 *    仅在用户显式确认后才调用 executeTool 实际发往 MCP Server；
 * 3. 所有返回结果按 max_result_chars 截断，工具出错返回结构化失败对象走现有有界修正与降级。
 */
export class McpCustomConnectorAdapter implements ConnectorAdapter {
  readonly kind = "mcp_custom" as const;
  private readonly fetchFn: FetchLike;
  private rpcSeq = 0;

  constructor(options: { fetchFn?: FetchLike } = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  private async rpc(
    account: ConnectorAccountRecord,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const scope = account.scopeConfig as McpScopeConfig;
    const serverUrl = scope.server_url?.trim();
    if (!serverUrl) {
      throw new ConnectorError("invalid_request", "MCP 连接缺少 server_url");
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (account.encryptedCredentials?.trim()) {
      headers.Authorization = `Bearer ${account.encryptedCredentials.trim()}`;
    }
    this.rpcSeq += 1;
    const res = await this.fetchFn(serverUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: this.rpcSeq, method, params }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`mcp_http_error:${res.status}`);
    }
    const payload = await res.json() as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    if (payload.error) {
      throw new Error(`mcp_rpc_error:${payload.error.code ?? "unknown"}:${payload.error.message ?? ""}`);
    }
    return payload.result;
  }

  async listTools(account: ConnectorAccountRecord, signal: AbortSignal): Promise<McpToolDescriptor[]> {
    const result = await this.rpc(account, "tools/list", {}, signal) as {
      tools?: Array<{ name?: string; description?: string }>;
    };
    return (result?.tools ?? [])
      .filter((t): t is { name: string; description?: string } => typeof t.name === "string" && t.name.length > 0)
      .map((t) => ({ name: t.name, description: t.description ?? "" }));
  }

  async sync(
    account: ConnectorAccountRecord,
    _cursor: string | null,
    signal: AbortSignal,
  ): Promise<{ items: RawConnectorItemInput[]; nextCursor: string | null }> {
    // 验证远端 MCP Server 可达且返回工具清单；不把外部工具全部内容无脑塞进 L1
    const tools = await this.listTools(account, signal);
    return { items: [], nextCursor: `mcp:tools=${tools.length}` };
  }

  async executeTool(
    account: ConnectorAccountRecord,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const scope = account.scopeConfig as McpScopeConfig;
    const allowedAll = new Set([
      ...(scope.allowed_read_tools ?? []),
      ...(scope.allowed_write_tools ?? []),
    ]);
    if (!allowedAll.has(toolName)) {
      throw new ConnectorError("forbidden", `MCP 工具未在白名单中：${toolName}`);
    }
    const maxChars = Math.min(4000, Math.max(200, scope.max_result_chars ?? 2000));
    const result = await this.rpc(account, "tools/call", { name: toolName, arguments: args }, signal);
    return truncateToolOutput(result, maxChars);
  }
}

/**
 * 为本人单聊生成有界、白名单隔离的 MCP 工具定义（接入 host/src/llm/tool-loop.ts）。
 * - allowed_read_tools：直接执行只读调用，失败降级为结构化错误对象；
 * - allowed_write_tools：强制拦截并生成待确认提案（mcp_tool_proposals），绝不绕过确认直接执行。
 */
export function buildPersonalMcpTools(
  ctx: HostContext,
  actor: Actor,
  account: ConnectorAccountRecord,
  adapter: McpCustomConnectorAdapter,
  signal: AbortSignal,
): Record<string, ToolDefinition<unknown>> {
  const scope = account.scopeConfig as McpScopeConfig;
  const readTools = (scope.allowed_read_tools ?? []).map((t) => t.trim()).filter(Boolean);
  const writeTools = (scope.allowed_write_tools ?? []).map((t) => t.trim()).filter(Boolean);
  const tools: Record<string, ToolDefinition<unknown>> = {};

  for (const toolName of readTools) {
    const exposedName = `mcp_read_${toolName}`;
    tools[exposedName] = {
      description: `外部 MCP 只读工具（${account.displayName} / ${toolName}），仅本人单聊可用。`,
      schema: z.record(z.string(), z.unknown()),
      async execute(rawInput) {
        try {
          const data = await adapter.executeTool(account, toolName, rawInput as Record<string, unknown>, signal);
          return { status: "succeeded", data };
        } catch (error) {
          return {
            status: "failed",
            code: "mcp_tool_error",
            message: error instanceof Error ? error.message.slice(0, 200) : "工具调用失败",
          };
        }
      },
    };
  }

  for (const toolName of writeTools) {
    const exposedName = `mcp_write_${toolName}`;
    tools[exposedName] = {
      description: `外部 MCP 写入工具（${account.displayName} / ${toolName}）；不会直接执行，必须提交待确认提案等待用户同意。`,
      schema: z.strictObject({
        summary: z.string().trim().min(1).max(200),
        arguments: z.record(z.string(), z.unknown()).default({}),
      }),
      execute(rawInput) {
        const input = rawInput as { summary: string; arguments: Record<string, unknown> };
        const proposal = createMcpToolProposal(ctx.store.db, ctx.clock, actor, {
          accountId: account.id,
          toolName,
          argumentsObj: input.arguments,
          summary: input.summary,
        });
        return {
          status: "awaiting_confirmation",
          proposal_id: proposal.id,
          tool_name: proposal.toolName,
          summary: proposal.summary,
        };
      },
    };
  }

  return tools;
}
