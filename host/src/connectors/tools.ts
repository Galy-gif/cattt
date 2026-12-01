import { z } from "zod";
import type { Actor } from "../identity/index.ts";
import type { ToolDefinition } from "../llm/tool-loop.ts";
import type { HostContext } from "../runtime/index.ts";
import {
  computeCoupleAvailability,
  createConnectorWriteProposal,
  listMemberConnectorAccounts,
  listOwnerRawItems,
} from "../store/connectors.ts";
import { buildPersonalMcpTools, McpCustomConnectorAdapter } from "./mcp.ts";
import { connectorWriteActionKindSchema } from "./types.ts";

export interface ConnectorToolScope {
  actor: Actor;
  conversationKind: "direct" | "group";
  audienceMemberIds: readonly string[];
  timeZone?: string;
  signal?: AbortSignal;
}

/**
 * 返回受众隔离后的 Personal Agent 连接器工具集：
 * - 单聊（本人）：可调用 query_my_calendar、lookup_my_orders、propose_calendar_event（需确认）及 check_couple_availability；
 * - 群聊（我们仨）：只暴露 check_couple_availability（仅返回脱敏忙闲交集，零 L1 原始标题/邮件暴露）。
 */
export function connectorTools(
  ctx: HostContext,
  scope: ConnectorToolScope,
): Record<string, ToolDefinition<unknown>> {
  const tools: Record<string, ToolDefinition<unknown>> = {
    check_couple_availability: {
      description: "查询双方在指定时间段内的脱敏忙闲与共同空闲时段，不含原始会议标题或邮件详情。",
      schema: z.strictObject({
        from_ms: z.number().int().nonnegative(),
        to_ms: z.number().int().positive(),
      }),
      execute(rawInput) {
        const input = rawInput as { from_ms: number; to_ms: number };
        return computeCoupleAvailability(ctx.store.db, {
          householdId: scope.actor.householdId,
          audienceMemberIds: scope.audienceMemberIds,
          fromMs: input.from_ms,
          toMs: input.to_ms,
          timeZone: scope.timeZone,
        });
      },
    },
  };

  const isOwnerDirect = scope.conversationKind === "direct"
    && scope.audienceMemberIds.length === 1
    && scope.audienceMemberIds[0] === scope.actor.memberId;

  if (isOwnerDirect) {
    tools.query_my_calendar = {
      description: "查询你本人已授权白名单日历中的近期日程详情（仅本人单聊可用，不会暴露给伴侣）。",
      schema: z.strictObject({
        from_ms: z.number().int().nonnegative().optional(),
        to_ms: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(30).optional(),
      }),
      execute(rawInput) {
        const input = rawInput as { from_ms?: number; to_ms?: number; limit?: number };
        return listOwnerRawItems(ctx.store.db, {
          householdId: scope.actor.householdId,
          ownerMemberId: scope.actor.memberId,
          fromMs: input.from_ms,
          toMs: input.to_ms,
          kinds: ["calendar_event"],
          limit: input.limit ?? 15,
        }).map((item) => ({
          id: item.id,
          external_id: item.externalId,
          title: item.title,
          start_at: item.startAt,
          end_at: item.endAt,
          body_text: item.bodyText.slice(0, 300),
        }));
      },
    };

    tools.lookup_my_orders = {
      description: "查询你本人白名单邮箱解析出的差旅、账单、预约或快递条目（仅本人单聊可用）。",
      schema: z.strictObject({
        query: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      execute(rawInput) {
        const input = rawInput as { query?: string; limit?: number };
        const items = listOwnerRawItems(ctx.store.db, {
          householdId: scope.actor.householdId,
          ownerMemberId: scope.actor.memberId,
          kinds: ["email_travel", "email_bill", "email_appointment", "email_delivery"],
          limit: 50,
        });
        const keyword = input.query?.trim().toLowerCase() ?? "";
        const matched = keyword
          ? items.filter((item) => item.title.toLowerCase().includes(keyword) || item.bodyText.toLowerCase().includes(keyword))
          : items;
        return matched.slice(0, input.limit ?? 10).map((item) => ({
          id: item.id,
          item_kind: item.itemKind,
          title: item.title,
          start_at: item.startAt,
          snippet: item.bodyText.slice(0, 240),
        }));
      },
    };

    tools.propose_calendar_event = {
      description: "提出一条新建或改期日历日程的待确认提案，必须经用户明确确认后才会写回系统日历。",
      schema: z.strictObject({
        account_id: z.uuidv7(),
        action_kind: connectorWriteActionKindSchema.default("calendar_upsert"),
        title: z.string().min(1).max(200),
        starts_at: z.number().int().positive(),
        ends_at: z.number().int().positive(),
        notes: z.string().max(1000).optional(),
        external_event_id: z.string().max(255).nullable().optional(),
        conflict_id: z.uuidv7().nullable().optional(),
      }),
      execute(rawInput) {
        const input = rawInput as {
          account_id: string;
          action_kind: "calendar_upsert" | "calendar_reschedule";
          title: string;
          starts_at: number;
          ends_at: number;
          notes?: string;
          external_event_id?: string | null;
          conflict_id?: string | null;
        };
        const proposal = createConnectorWriteProposal(ctx.store.db, ctx.clock, scope.actor, {
          accountId: input.account_id,
          actionKind: input.action_kind,
          title: input.title,
          startsAt: input.starts_at,
          endsAt: input.ends_at,
          notes: input.notes,
          externalEventId: input.external_event_id,
          conflictId: input.conflict_id,
        });
        return {
          proposal_id: proposal.id,
          status: proposal.status,
          title: proposal.title,
          starts_at: proposal.startsAt,
          ends_at: proposal.endsAt,
        };
      },
    };

    tools.search_my_bound_notes = {
      description: "仅检索你本人已白名单绑定的 Notion / 飞书笔记条目（绝不全库扫描，也不会暴露给伴侣）。",
      schema: z.strictObject({
        query: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(15).optional(),
      }),
      execute(rawInput) {
        const input = rawInput as { query?: string; limit?: number };
        const notes = listOwnerRawItems(ctx.store.db, {
          householdId: scope.actor.householdId,
          ownerMemberId: scope.actor.memberId,
          kinds: ["note"],
          limit: 40,
        });
        const keyword = input.query?.trim().toLowerCase() ?? "";
        const matched = keyword
          ? notes.filter((item) => item.title.toLowerCase().includes(keyword) || item.bodyText.toLowerCase().includes(keyword))
          : notes;
        return matched.slice(0, input.limit ?? 8).map((item) => ({
          id: item.id,
          external_id: item.externalId,
          title: item.title,
          snippet: item.bodyText.slice(0, 400),
        }));
      },
    };

    // 按需挂载本人激活的 mcp_custom 工具（只读按白名单执行，写操作强制落确认提案）
    const mcpAdapter = ctx.config.connectors?.adapter("mcp_custom");
    if (mcpAdapter instanceof McpCustomConnectorAdapter) {
      const mcpAccounts = listMemberConnectorAccounts(ctx.store.db, scope.actor)
        .filter((acc) => acc.kind === "mcp_custom" && acc.status === "active");
      const signal = scope.signal ?? new AbortController().signal;
      for (const account of mcpAccounts) {
        Object.assign(tools, buildPersonalMcpTools(ctx, scope.actor, account, mcpAdapter, signal));
      }
    }
  }

  return tools;
}
