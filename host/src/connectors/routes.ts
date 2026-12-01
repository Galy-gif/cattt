import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { requireActor } from "../identity/middleware.ts";
import type { IdentityEnv } from "../identity/middleware.ts";
import type { HostContext } from "../runtime/index.ts";
import {
  computeCoupleAvailability,
  ConnectorError,
  createConnectorAccount,
  createConnectorWriteProposal,
  createMcpToolProposal,
  deleteConnectorAccount,
  listMemberConnectorAccounts,
  listMemberMcpToolProposals,
  listMemberWriteProposals,
  listVisibleConnectorSignals,
  updateConnectorAccount,
} from "../store/connectors.ts";
import type { ConnectorConflictRow, ConnectorWriteProposalRow, McpToolProposalRow } from "../store/connectors.ts";
import type { ConnectorService } from "./service.ts";
import type { ConnectorAccountRecord } from "./types.ts";
import {
  CONNECTOR_CATALOG,
  connectorAccountStatusSchema,
  connectorKindSchema,
  connectorVisibilityModeSchema,
  connectorWriteActionKindSchema,
  rawConnectorItemInputSchema,
} from "./types.ts";

const createConnectorBody = z.strictObject({
  kind: connectorKindSchema,
  display_name: z.string().trim().min(1).max(120),
  scope_config: z.record(z.string(), z.unknown()).optional(),
  visibility_mode: connectorVisibilityModeSchema.optional(),
  encrypted_credentials: z.string().max(8192).nullable().optional(),
});

const updateConnectorBody = z.strictObject({
  display_name: z.string().trim().min(1).max(120).optional(),
  scope_config: z.record(z.string(), z.unknown()).optional(),
  visibility_mode: connectorVisibilityModeSchema.optional(),
  status: connectorAccountStatusSchema.optional(),
  encrypted_credentials: z.string().max(8192).nullable().optional(),
});

const rawEmailInputSchema = z.strictObject({
  message_id: z.string().min(1).max(255),
  from: z.string().min(1).max(300),
  subject: z.string().max(400),
  body_text: z.string().max(8000),
  received_at: z.number().int().nonnegative(),
});

const ingestBody = z.strictObject({
  items: z.array(rawConnectorItemInputSchema).max(200).optional(),
  raw_emails: z.array(rawEmailInputSchema).max(100).optional(),
  next_cursor: z.string().max(500).nullable().optional(),
  time_zone: z.string().min(1).max(80).optional(),
});

const createWriteProposalBody = z.strictObject({
  account_id: z.uuidv7(),
  action_kind: connectorWriteActionKindSchema.optional().default("calendar_upsert"),
  title: z.string().trim().min(1).max(200),
  starts_at: z.number().int().positive(),
  ends_at: z.number().int().positive(),
  notes: z.string().max(1000).optional(),
  external_event_id: z.string().max(255).nullable().optional(),
  conflict_id: z.uuidv7().nullable().optional(),
});

const respondProposalBody = z.strictObject({
  action: z.enum(["confirm", "dismiss"]),
});

const appliedProposalBody = z.strictObject({
  external_event_id: z.string().trim().min(1).max(255),
});

const createMcpProposalBody = z.strictObject({
  account_id: z.uuidv7(),
  tool_name: z.string().trim().min(1).max(120),
  arguments: z.record(z.string(), z.unknown()).optional().default({}),
  summary: z.string().trim().min(1).max(240),
});

function mcpProposalDto(row: McpToolProposalRow) {
  return {
    id: row.id,
    account_id: row.accountId,
    tool_name: row.toolName,
    arguments_json: row.argumentsJson,
    summary: row.summary,
    status: row.status,
    result_json: row.resultJson,
    error_text: row.errorText,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function accountDto(account: ConnectorAccountRecord) {
  return {
    id: account.id,
    household_id: account.householdId,
    member_id: account.memberId,
    kind: account.kind,
    display_name: account.displayName,
    scope_config: account.scopeConfig,
    visibility_mode: account.visibilityMode,
    has_credentials: account.encryptedCredentials !== null && account.encryptedCredentials.length > 0,
    sync_cursor: account.syncCursor,
    status: account.status,
    last_error: account.lastError,
    last_synced_at: account.lastSyncedAt,
    created_at: account.createdAt,
    updated_at: account.updatedAt,
  };
}

function conflictDto(row: ConnectorConflictRow) {
  return {
    id: row.id,
    signal_id: row.signalId,
    conflict_summary: row.conflictSummary,
    target_conversation_id: row.targetConversationId,
    target_ticket_id: row.targetTicketId,
    status: row.status,
    created_at: row.createdAt,
  };
}

function writeProposalDto(row: ConnectorWriteProposalRow) {
  return {
    id: row.id,
    account_id: row.accountId,
    action_kind: row.actionKind,
    title: row.title,
    starts_at: row.startsAt,
    ends_at: row.endsAt,
    notes: row.notes,
    external_event_id: row.externalEventId,
    conflict_id: row.conflictId,
    status: row.status,
    applied_external_id: row.appliedExternalId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export function connectorRoutes(ctx: HostContext, service?: ConnectorService): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();
  const auth = requireActor(ctx);

  const handleError = (c: Context<IdentityEnv>, error: unknown) => {
    if (error instanceof ConnectorError) {
      return c.json({ error: { code: error.code } }, error.status);
    }
    if (error instanceof z.ZodError) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    throw error;
  };

  app.get("/connectors", auth, (c) => {
    const actor = c.get("actor");
    const accounts = listMemberConnectorAccounts(ctx.store.db, actor);
    const writeProposals = listMemberWriteProposals(ctx.store.db, actor, "awaiting_confirmation");
    const mcpProposals = listMemberMcpToolProposals(ctx.store.db, actor, "awaiting_confirmation");
    return c.json({
      catalog: CONNECTOR_CATALOG,
      accounts: accounts.map(accountDto),
      write_proposals: writeProposals.map(writeProposalDto),
      mcp_proposals: mcpProposals.map(mcpProposalDto),
    });
  });

  app.post("/connectors", auth, async (c) => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = createConnectorBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const account = createConnectorAccount(ctx.store.db, ctx.clock, c.get("actor"), {
        kind: parsed.data.kind,
        displayName: parsed.data.display_name,
        scopeConfig: parsed.data.scope_config,
        visibilityMode: parsed.data.visibility_mode,
        encryptedCredentials: parsed.data.encrypted_credentials,
      });
      return c.json({ account: accountDto(account) }, 201);
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.patch("/connectors/:id", auth, async (c) => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = updateConnectorBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const result = updateConnectorAccount(ctx.store.db, ctx.clock, c.get("actor"), c.req.param("id"), {
        displayName: parsed.data.display_name,
        scopeConfig: parsed.data.scope_config,
        visibilityMode: parsed.data.visibility_mode,
        status: parsed.data.status,
        encryptedCredentials: parsed.data.encrypted_credentials,
      });
      return c.json({ account: accountDto(result.account), scrubbed_signals: result.scrubbedSignals });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.delete("/connectors/:id", auth, (c) => {
    try {
      const result = deleteConnectorAccount(ctx.store.db, ctx.clock, c.get("actor"), c.req.param("id"));
      return c.json({ deleted: result.deleted, scrubbed_signals: result.scrubbedSignals });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post("/connectors/:id/sync", auth, async (c) => {
    if (!service) {
      return c.json({ error: { code: "service_unavailable" } }, 503);
    }
    try {
      const outcome = await service.syncAccount(ctx, c.get("actor"), c.req.param("id"), c.req.raw.signal);
      return c.json({
        account: accountDto(outcome.account),
        stored_raw_count: outcome.storedRawCount,
        replicated_signal_count: outcome.replicatedSignalCount,
        detected_conflicts: outcome.detectedConflicts.map(conflictDto),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post("/connectors/:id/ingest", auth, async (c) => {
    if (!service) {
      return c.json({ error: { code: "service_unavailable" } }, 503);
    }
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = ingestBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const outcome = service.ingestAccountItems(ctx, c.get("actor"), c.req.param("id"), {
        items: parsed.data.items,
        rawEmails: parsed.data.raw_emails,
        nextCursor: parsed.data.next_cursor,
        timeZone: parsed.data.time_zone,
      });
      return c.json({
        account: accountDto(outcome.account),
        stored_raw_count: outcome.storedRawCount,
        replicated_signal_count: outcome.replicatedSignalCount,
        detected_conflicts: outcome.detectedConflicts.map(conflictDto),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.get("/connectors/signals", auth, (c) => {
    const actor = c.get("actor");
    const fromParam = c.req.query("from_ms");
    const toParam = c.req.query("to_ms");
    const fromMs = fromParam !== undefined ? Number(fromParam) : undefined;
    const toMs = toParam !== undefined ? Number(toParam) : undefined;
    if ((fromMs !== undefined && !Number.isFinite(fromMs)) || (toMs !== undefined && !Number.isFinite(toMs))) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const signals = listVisibleConnectorSignals(ctx.store.db, {
      householdId: actor.householdId,
      audienceMemberIds: [actor.memberId],
      fromMs,
      toMs,
    });
    const availability = fromMs !== undefined && toMs !== undefined && toMs > fromMs
      ? computeCoupleAvailability(ctx.store.db, {
        householdId: actor.householdId,
        audienceMemberIds: [actor.memberId],
        fromMs,
        toMs,
      })
      : undefined;
    return c.json({
      signals: signals.map((sig) => ({
        id: sig.id,
        member_id: sig.memberId,
        signal_kind: sig.signalKind,
        starts_at: sig.startsAt,
        ends_at: sig.endsAt,
        redacted_label: sig.redactedLabel,
        visibility: sig.visibility,
      })),
      ...(availability ? { availability } : {}),
    });
  });

  app.get("/connectors/write-proposals", auth, (c) => {
    const proposals = listMemberWriteProposals(ctx.store.db, c.get("actor"));
    return c.json({ proposals: proposals.map(writeProposalDto) });
  });

  app.post("/connectors/write-proposals", auth, async (c) => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = createWriteProposalBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const proposal = createConnectorWriteProposal(ctx.store.db, ctx.clock, c.get("actor"), {
        accountId: parsed.data.account_id,
        actionKind: parsed.data.action_kind,
        title: parsed.data.title,
        startsAt: parsed.data.starts_at,
        endsAt: parsed.data.ends_at,
        notes: parsed.data.notes,
        externalEventId: parsed.data.external_event_id,
        conflictId: parsed.data.conflict_id,
      });
      return c.json({ proposal: writeProposalDto(proposal) }, 201);
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post("/connectors/write-proposals/:id/respond", auth, async (c) => {
    if (!service) {
      return c.json({ error: { code: "service_unavailable" } }, 503);
    }
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = respondProposalBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const proposal = await service.respondWriteProposal(
        ctx,
        c.get("actor"),
        c.req.param("id"),
        parsed.data.action,
        c.req.raw.signal,
      );
      return c.json({ proposal: writeProposalDto(proposal) });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post("/connectors/write-proposals/:id/applied", auth, async (c) => {
    if (!service) {
      return c.json({ error: { code: "service_unavailable" } }, 503);
    }
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = appliedProposalBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const proposal = service.markProposalAppliedByClient(
        ctx,
        c.get("actor"),
        c.req.param("id"),
        parsed.data.external_event_id,
      );
      return c.json({ proposal: writeProposalDto(proposal) });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.get("/connectors/mcp-proposals", auth, (c) => {
    const proposals = listMemberMcpToolProposals(ctx.store.db, c.get("actor"));
    return c.json({ proposals: proposals.map(mcpProposalDto) });
  });

  app.post("/connectors/mcp-proposals", auth, async (c) => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = createMcpProposalBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const proposal = createMcpToolProposal(ctx.store.db, ctx.clock, c.get("actor"), {
        accountId: parsed.data.account_id,
        toolName: parsed.data.tool_name,
        argumentsObj: parsed.data.arguments,
        summary: parsed.data.summary,
      });
      return c.json({ proposal: mcpProposalDto(proposal) }, 201);
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post("/connectors/mcp-proposals/:id/respond", auth, async (c) => {
    if (!service) {
      return c.json({ error: { code: "service_unavailable" } }, 503);
    }
    try {
      const raw = await c.req.json().catch(() => null);
      const parsed = respondProposalBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: { code: "invalid_request" } }, 400);
      }
      const proposal = await service.respondMcpToolProposal(
        ctx,
        c.get("actor"),
        c.req.param("id"),
        parsed.data.action,
        c.req.raw.signal,
      );
      return c.json({ proposal: mcpProposalDto(proposal) });
    } catch (error) {
      return handleError(c, error);
    }
  });

  return app;
}
