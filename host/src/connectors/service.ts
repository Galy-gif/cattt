import { z } from "zod";
import type { Actor } from "../identity/index.ts";
import { PEER_DELIVERY_QUEUE } from "../peer-behavior/index.ts";
import type { PeerBehaviorChannel } from "../peer-behavior/index.ts";
import type { HostContext } from "../runtime/index.ts";
import { findGroupConversation } from "../store/bridge.ts";
import {
  ConnectorError,
  detectConnectorConflicts,
  getMemberConnectorAccount,
  ingestConnectorItems,
  listPendingConnectorConflicts,
  markConnectorConflictNotified,
  markWriteProposalApplied,
  recordConnectorSyncError,
  settleMcpToolProposal,
  transitionMcpToolProposal,
  transitionWriteProposal,
} from "../store/connectors.ts";
import type { ConnectorConflictRow, ConnectorWriteProposalRow, IngestResult, McpToolProposalRow } from "../store/connectors.ts";
import { appendCatMessage } from "../store/conversations.ts";
import { publicationProof, requireSharedPublisher } from "../store/publication.ts";
import { CalendarConnectorAdapter } from "./apple-calendar.ts";
import { parseStructuredEmail, StructuredEmailAdapter } from "./email-structured.ts";
import type { RawEmailMessage } from "./email-structured.ts";
import { FeishuConnectorAdapter } from "./feishu.ts";
import { McpCustomConnectorAdapter } from "./mcp.ts";
import { NotionConnectorAdapter } from "./notion.ts";
import type {
  ConnectorAdapter,
  ConnectorKind,
  EmailScopeConfig,
  RawConnectorItemInput,
} from "./types.ts";

const connectorConflictPayload = z.strictObject({
  conflict_id: z.uuidv7(),
  source_member_id: z.uuid(),
  text: z.string().trim().min(1).max(1000),
});

export interface ConnectorSyncOutcome extends IngestResult {
  detectedConflicts: ConnectorConflictRow[];
}

export class ConnectorService {
  private readonly adapters = new Map<ConnectorKind, ConnectorAdapter>();

  constructor(
    private readonly channel?: PeerBehaviorChannel,
    initialAdapters?: readonly ConnectorAdapter[],
  ) {
    this.register(new CalendarConnectorAdapter({ kind: "apple_calendar" }));
    this.register(new CalendarConnectorAdapter({ kind: "google_calendar" }));
    this.register(new StructuredEmailAdapter("email_imap"));
    this.register(new StructuredEmailAdapter("email_oauth"));
    this.register(new NotionConnectorAdapter());
    this.register(new FeishuConnectorAdapter());
    this.register(new McpCustomConnectorAdapter());
    for (const adapter of initialAdapters ?? []) {
      this.register(adapter);
    }

    if (channel) {
      channel.register("connector_conflict", {
        payload: connectorConflictPayload,
        inspect(_db, { envelope, payload }) {
          if (envelope.source.kind !== "connector_signal"
            || envelope.idempotency_key !== `connector_conflict:${payload.conflict_id}`) {
            return "rejected";
          }
          return "ready";
        },
        admit: (tx, clock, { envelope, host, payload }) => {
          const group = findGroupConversation(tx, envelope.household_id);
          if (!group) {
            return { id: payload.conflict_id };
          }
          const proof = requireSharedPublisher(tx, envelope.household_id, host.publication);
          const msg = appendCatMessage(tx, clock, {
            hostId: host.hostId,
            conversationId: group.id,
            text: payload.text,
            replyToMessageId: null,
            turnId: null,
            status: "complete",
            publicationEpoch: proof.epoch,
            visibility: "shared",
          });
          return { id: msg.id };
        },
      });
    }
  }

  register(adapter: ConnectorAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  adapter(kind: ConnectorKind): ConnectorAdapter | undefined {
    return this.adapters.get(kind);
  }

  async syncAccount(
    ctx: HostContext,
    actor: Actor,
    accountId: string,
    signal: AbortSignal,
  ): Promise<ConnectorSyncOutcome> {
    const account = getMemberConnectorAccount(ctx.store.db, actor, accountId);
    const adapter = this.adapters.get(account.kind);
    if (!adapter) {
      throw new ConnectorError("unsupported_connector", `当前阶段暂未开放连接器：${account.kind}`);
    }
    try {
      const { items, nextCursor } = await adapter.sync(account, account.syncCursor, signal);
      return this.ingestAccountItems(ctx, actor, accountId, { items, nextCursor });
    } catch (error) {
      if (error instanceof ConnectorError) {
        throw error;
      }
      recordConnectorSyncError(ctx.store.db, ctx.clock, accountId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  ingestAccountItems(
    ctx: HostContext,
    actor: Actor,
    accountId: string,
    input: {
      items?: readonly RawConnectorItemInput[];
      rawEmails?: readonly RawEmailMessage[];
      nextCursor?: string | null;
      timeZone?: string;
    },
  ): ConnectorSyncOutcome {
    const account = getMemberConnectorAccount(ctx.store.db, actor, accountId);
    const normalizedItems: RawConnectorItemInput[] = [...(input.items ?? [])];
    if (input.rawEmails && input.rawEmails.length > 0) {
      const scope = account.scopeConfig as EmailScopeConfig;
      for (const email of input.rawEmails) {
        const parsed = parseStructuredEmail(email, scope);
        if (parsed) {
          normalizedItems.push(parsed);
        }
      }
    }
    const ingested = ingestConnectorItems(
      ctx.store.db,
      ctx.clock,
      actor,
      accountId,
      normalizedItems,
      input.nextCursor,
    );
    const detectedConflicts = detectConnectorConflicts(ctx.store.db, ctx.clock, {
      householdId: actor.householdId,
      memberId: actor.memberId,
      signalIds: ingested.updatedSignalIds,
      timeZone: input.timeZone,
    });
    if (detectedConflicts.length > 0) {
      this.dispatchPendingConflicts(ctx);
      ctx.bus.publish("connectors:wake", { accountId });
    }
    return { ...ingested, detectedConflicts };
  }

  dispatchPendingConflicts(ctx: HostContext): void {
    const { db } = ctx.store;
    const pending = listPendingConnectorConflicts(db, ctx.householdId);
    if (pending.length === 0) {
      return;
    }
    let wakePeer = false;
    for (const conflict of pending) {
      db.transaction((tx) => {
        const group = findGroupConversation(tx, conflict.householdId);
        if (!group) {
          return;
        }
        const proof = publicationProof(tx, conflict.householdId);
        if (!proof || proof.holderHostId === ctx.hostId) {
          const msg = appendCatMessage(tx, ctx.clock, {
            hostId: ctx.hostId,
            conversationId: group.id,
            text: conflict.conflictSummary,
            replyToMessageId: null,
            turnId: null,
            status: "complete",
            publicationEpoch: proof?.epoch ?? 1,
            visibility: "shared",
          });
          markConnectorConflictNotified(tx as unknown as typeof db, ctx.clock, conflict.id, msg.id);
        } else if (this.channel) {
          try {
            this.channel.stage(ctx, tx, {
              targetHostId: proof.holderHostId,
              idempotencyKey: `connector_conflict:${conflict.id}`,
              kind: "connector_conflict",
              source: { kind: "connector_signal", id: conflict.signalId, rev: 1 },
              payload: {
                conflict_id: conflict.id,
                source_member_id: conflict.memberId,
                text: conflict.conflictSummary,
              },
            });
            markConnectorConflictNotified(tx as unknown as typeof db, ctx.clock, conflict.id, conflict.id);
            wakePeer = true;
          } catch {
            // 对端暂不可写，留待下次扫描重试
          }
        }
      }, { behavior: "immediate" });
    }
    if (wakePeer) {
      ctx.bus.publish("jobs:wake", { queue: PEER_DELIVERY_QUEUE });
    }
  }

  async respondWriteProposal(
    ctx: HostContext,
    actor: Actor,
    proposalId: string,
    action: "confirm" | "dismiss",
    signal: AbortSignal,
  ): Promise<ConnectorWriteProposalRow> {
    const transitioned = transitionWriteProposal(ctx.store.db, ctx.clock, actor, proposalId, action);
    if (action === "dismiss") {
      return transitioned;
    }
    const account = getMemberConnectorAccount(ctx.store.db, actor, transitioned.accountId);
    const adapter = this.adapters.get(account.kind);
    if (!adapter?.writeCalendarEvent) {
      // 无本机服务端执行器时，保留 confirmed 状态交由 macOS/iOS EventKit 客户端执行后回调 /applied
      return transitioned;
    }
    try {
      const result = await adapter.writeCalendarEvent({
        account,
        actionKind: transitioned.actionKind,
        title: transitioned.title,
        startsAt: transitioned.startsAt,
        endsAt: transitioned.endsAt,
        notes: transitioned.notes,
        externalEventId: transitioned.externalEventId,
      }, signal);
      const applied = markWriteProposalApplied(ctx.store.db, ctx.clock, transitioned.id, result.externalEventId);
      // 同步回 L1 + L2，确保双方忙闲立刻反映新日程
      ingestConnectorItems(ctx.store.db, ctx.clock, actor, account.id, [{
        external_id: result.externalEventId,
        item_kind: "calendar_event",
        title: transitioned.title,
        body_text: transitioned.notes,
        start_at: transitioned.startsAt,
        end_at: transitioned.endsAt,
        metadata: { shared_life: true, source_proposal_id: transitioned.id },
        deleted: false,
      }]);
      return applied;
    } catch {
      // 若执行器暂不可用（如 EventKit 桥未连），仍保留 confirmed 状态供客户端接管
      return transitioned;
    }
  }

  markProposalAppliedByClient(
    ctx: HostContext,
    actor: Actor,
    proposalId: string,
    externalEventId: string,
  ): ConnectorWriteProposalRow {
    const existing = ctx.store.db.transaction((tx) => {
      const row = markWriteProposalApplied(tx as unknown as typeof ctx.store.db, ctx.clock, proposalId, externalEventId);
      if (row.householdId !== actor.householdId || row.memberId !== actor.memberId) {
        throw new ConnectorError("forbidden");
      }
      return row;
    }, { behavior: "immediate" });
    ingestConnectorItems(ctx.store.db, ctx.clock, actor, existing.accountId, [{
      external_id: externalEventId,
      item_kind: "calendar_event",
      title: existing.title,
      body_text: existing.notes,
      start_at: existing.startsAt,
      end_at: existing.endsAt,
      metadata: { shared_life: true, source_proposal_id: existing.id },
      deleted: false,
    }]);
    return existing;
  }

  async respondMcpToolProposal(
    ctx: HostContext,
    actor: Actor,
    proposalId: string,
    action: "confirm" | "dismiss",
    signal: AbortSignal,
  ): Promise<McpToolProposalRow> {
    const transitioned = transitionMcpToolProposal(ctx.store.db, ctx.clock, actor, proposalId, action);
    if (action === "dismiss") {
      return transitioned;
    }
    const account = getMemberConnectorAccount(ctx.store.db, actor, transitioned.accountId);
    const adapter = this.adapters.get(account.kind);
    if (!adapter?.executeTool) {
      return settleMcpToolProposal(ctx.store.db, ctx.clock, transitioned.id, {
        ok: false,
        errorText: `unsupported_tool_executor:${account.kind}`,
      });
    }
    try {
      const parsedArgs = JSON.parse(transitioned.argumentsJson) as Record<string, unknown>;
      const result = await adapter.executeTool(account, transitioned.toolName, parsedArgs, signal);
      return settleMcpToolProposal(ctx.store.db, ctx.clock, transitioned.id, { ok: true, result });
    } catch (error) {
      return settleMcpToolProposal(ctx.store.db, ctx.clock, transitioned.id, {
        ok: false,
        errorText: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
