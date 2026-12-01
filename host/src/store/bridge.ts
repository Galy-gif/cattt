import { and, asc, count, desc, eq, gt, gte, isNull, lte, or } from "drizzle-orm";
import type { Clock } from "../clock/index.ts";
import { assessKnowledgeUse } from "../context/policy.ts";
import type { Actor } from "../identity/index.ts";
import { uuidv7 } from "../ids/index.ts";
import { forbidsRelay, readRelayIntent } from "../relay/intent.ts";
import type { BridgeCandidateSnapshot, BridgeDecision } from "../bridge/decision.ts";
import { localISO } from "../tickets/time.ts";
import { appendCatMessage, readConversationScope } from "./conversations.ts";
import { getHouseholdMember, listMembers } from "./identity.ts";
import type { StoreDb } from "./index.ts";
import { readKnowledgeSource } from "./knowledge-source.ts";
import { readProactivePermission } from "./proactive-permission.ts";
import type { ReplicationTx } from "./replication-adapter.ts";
import { bridgeDirectDeliveries, bridgeProposals } from "./schema/bridge.ts";
import type { BridgeCategory, BridgeConfirmationMode, BridgeProposalState, BridgeRoute } from "./schema/bridge.ts";
import { conversations, messages } from "./schema/conversations.ts";
import { tickets } from "./schema/tickets.ts";

export const AUTO_PARTNER_DIRECT_DAILY_LIMIT = 1;
export const AUTO_GROUP_DAILY_LIMIT = 3;
export const LIGHT_ASK_COOLDOWN_MS = 72 * 60 * 60 * 1000;
export const LIGHT_ASK_TTL_MS = 6 * 60 * 60 * 1000;

type Reader = Pick<StoreDb, "select">;
type Writer = Pick<StoreDb, "transaction">;

export type BridgeProposalRow = typeof bridgeProposals.$inferSelect;
export type BridgeDirectDeliveryRow = typeof bridgeDirectDeliveries.$inferSelect;

export class BridgeError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(readonly code: "not_found" | "invalid_state" | "not_home_host" | "invalid_request", message?: string) {
    super(message ?? code);
    this.status = code === "not_found" ? 404 : code === "invalid_request" ? 400 : 409;
  }
}

export function bridgeProposalDto(row: BridgeProposalRow) {
  return {
    id: row.id,
    source_member_id: row.sourceMemberId,
    source_message_id: row.sourceMessageId,
    source_revision: row.sourceRevision,
    target_member_id: row.targetMemberId,
    route: row.route,
    category: row.category,
    confirmation_mode: row.confirmationMode,
    state: row.state,
    draft_summary: row.draftSummary,
    reason: row.reason,
    target_ticket_id: row.targetTicketId,
    published_message_id: row.publishedMessageId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    expires_at: row.expiresAt,
    resolved_at: row.resolvedAt,
  };
}

function hasLaterVeto(db: Reader, source: typeof messages.$inferSelect): boolean {
  return db.select({ text: messages.text }).from(messages).where(and(
    eq(messages.conversationId, source.conversationId),
    eq(messages.authorMemberId, source.authorMemberId!),
    isNull(messages.deletedAt),
    or(gt(messages.hlc, source.hlc), and(eq(messages.hlc, source.hlc), gt(messages.id, source.id))),
  )).all().some(({ text }) => forbidsRelay(text));
}

function usedAutoQuota(db: Reader, sourceMemberId: string, sourceDay: string, route: Exclude<BridgeRoute, "silent">): number {
  const { used } = db.select({ used: count() }).from(bridgeProposals).where(and(
    eq(bridgeProposals.sourceMemberId, sourceMemberId),
    eq(bridgeProposals.sourceDay, sourceDay),
    eq(bridgeProposals.route, route),
    or(
      eq(bridgeProposals.state, "dispatched"),
      eq(bridgeProposals.state, "pending"),
      eq(bridgeProposals.state, "awaiting_confirmation"),
    ),
  )).get()!;
  return used;
}

function quotaLimitFor(route: Exclude<BridgeRoute, "silent">): number {
  return route === "partner_direct" ? AUTO_PARTNER_DIRECT_DAILY_LIMIT : AUTO_GROUP_DAILY_LIMIT;
}

function isWithinLightAskCooldown(db: Reader, sourceMemberId: string, nowMs: number): boolean {
  const since = nowMs - LIGHT_ASK_COOLDOWN_MS;
  return db.select({ id: bridgeProposals.id }).from(bridgeProposals).where(and(
    eq(bridgeProposals.sourceMemberId, sourceMemberId),
    eq(bridgeProposals.confirmationMode, "light_ask"),
    gte(bridgeProposals.createdAt, since),
  )).limit(1).get() !== undefined;
}

export interface PreparedBridgeCandidate {
  householdId: string;
  sourceMemberId: string;
  sourceMessageId: string;
  sourceRevision: number;
  targetMemberId: string;
  targetHostId: string;
  sourceDay: string;
  snapshot: BridgeCandidateSnapshot;
}

/** 扫描本宿主最近可互通单聊原话中尚未进入桥接评估的候选消息 ID。 */
export function listUnassessedSharedDirectMessages(
  db: Reader,
  hostId: string,
  householdId: string,
  limit = 10,
): string[] {
  const rows = db.select({
    id: messages.id,
    rev: messages.rev,
    text: messages.text,
  }).from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(
      eq(conversations.householdId, householdId),
      eq(conversations.kind, "direct"),
      eq(messages.originHostId, hostId),
      eq(messages.visibility, "shared"),
      eq(messages.status, "complete"),
      isNull(messages.deletedAt),
      isNull(conversations.deletedAt),
    ))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit * 3)
    .all();

  const pending: string[] = [];
  for (const row of rows) {
    if (pending.length >= limit) break;
    if (readRelayIntent(row.text)) continue;
    const existing = db.select({ id: bridgeProposals.id }).from(bridgeProposals).where(and(
      eq(bridgeProposals.sourceMessageId, row.id),
      eq(bridgeProposals.sourceRevision, row.rev),
    )).limit(1).get();
    if (!existing) {
      pending.push(row.id);
    }
  }
  return pending;
}

/** 对单条消息执行确定性准入检查，合格时构造 Router 评估快照。 */
export function prepareBridgeCandidate(
  db: Reader,
  clock: Clock,
  hostId: string,
  householdId: string,
  sourceMessageId: string,
): PreparedBridgeCandidate | undefined {
  const message = db.select().from(messages).where(and(
    eq(messages.id, sourceMessageId),
    eq(messages.originHostId, hostId),
    isNull(messages.deletedAt),
    eq(messages.status, "complete"),
  )).get();
  if (!message || !message.authorMemberId || message.visibility !== "shared") {
    return undefined;
  }
  if (readRelayIntent(message.text) || forbidsRelay(message.text) || hasLaterVeto(db, message)) {
    return undefined;
  }
  const scope = readConversationScope(db, message.conversationId);
  if (!scope || scope.householdId !== householdId || scope.kind !== "direct"
    || scope.ownerMemberId !== message.authorMemberId) {
    return undefined;
  }
  const sourceProof = {
    householdId,
    sourceMemberId: message.authorMemberId,
    sourceMessageId: message.id,
    sourceRevision: message.rev,
  };
  if (!readKnowledgeSource(db, sourceProof)) {
    return undefined;
  }
  const already = db.select({ id: bridgeProposals.id }).from(bridgeProposals).where(and(
    eq(bridgeProposals.sourceMessageId, message.id),
    eq(bridgeProposals.sourceRevision, message.rev),
  )).get();
  if (already) {
    return undefined;
  }
  const members = listMembers(db, householdId);
  const author = members.find(({ id }) => id === message.authorMemberId);
  const partners = members.filter(({ id }) => id !== message.authorMemberId);
  const partner = partners[0];
  if (!author || author.homeHostId !== hostId || partners.length !== 1 || !partner) {
    return undefined;
  }
  const policy = assessKnowledgeUse(db, {
    householdId,
    audienceMemberIds: [author.id, partner.id],
    evidence: [{ kind: "message", ...sourceProof }],
    text: message.text,
  });
  if (policy !== "allowed") {
    return undefined;
  }
  const recent = db.select({ text: messages.text, authorMemberId: messages.authorMemberId })
    .from(messages)
    .where(and(
      eq(messages.conversationId, message.conversationId),
      isNull(messages.deletedAt),
      eq(messages.visibility, "shared"),
    ))
    .orderBy(desc(messages.hlc), desc(messages.id))
    .limit(6)
    .all()
    .reverse()
    .map((row) => `${row.authorMemberId ? author.displayName : "团子"}：${row.text}`);
  const openSharedTickets = db.select({ id: tickets.id, goal: tickets.goal })
    .from(tickets)
    .innerJoin(conversations, eq(conversations.id, tickets.conversationId))
    .where(and(
      eq(tickets.householdId, householdId),
      eq(conversations.kind, "group"),
      eq(tickets.status, "open"),
      isNull(tickets.deletedAt),
    ))
    .orderBy(desc(tickets.updatedAt))
    .limit(5)
    .all();
  const timeZone = readProactivePermission(db, author.id).timeZone;
  const sourceDay = localISO(message.createdAt, timeZone).slice(0, 10);
  return {
    householdId,
    sourceMemberId: author.id,
    sourceMessageId: message.id,
    sourceRevision: message.rev,
    targetMemberId: partner.id,
    targetHostId: partner.homeHostId,
    sourceDay,
    snapshot: {
      messageId: message.id,
      text: message.text,
      authorName: author.displayName,
      partnerName: partner.displayName,
      recentLines: recent,
      openSharedTickets,
      canLightAsk: !isWithinLightAskCooldown(db, author.id, clock.wallMs()),
    },
  };
}

/** 持久化 Router 桥接裁决，并在同一事务中复核可见性、频控与 72h 轻确认冷却。 */
export function recordBridgeProposal(
  db: Writer,
  clock: Clock,
  hostId: string,
  candidate: PreparedBridgeCandidate,
  decision: BridgeDecision,
): BridgeProposalRow {
  return db.transaction((tx) => {
    const existing = tx.select().from(bridgeProposals).where(and(
      eq(bridgeProposals.sourceMessageId, candidate.sourceMessageId),
      eq(bridgeProposals.sourceRevision, candidate.sourceRevision),
    )).get();
    if (existing) {
      return existing;
    }
    const now = clock.wallMs();
    const fresh = readKnowledgeSource(tx, {
      householdId: candidate.householdId,
      sourceMemberId: candidate.sourceMemberId,
      sourceMessageId: candidate.sourceMessageId,
      sourceRevision: candidate.sourceRevision,
    });
    let state: BridgeProposalState = "pending";
    let confirmationMode: BridgeConfirmationMode = decision.confirmationMode;
    let route: BridgeRoute = decision.route;
    let category: BridgeCategory = decision.category;
    let reason = decision.reason;
    let expiresAt: number | null = null;
    let resolvedAt: number | null = null;

    if (!fresh || fresh.visibility !== "shared" || forbidsRelay(fresh.text) || hasLaterVeto(tx, fresh)) {
      state = "dropped";
      route = "silent";
      confirmationMode = "none";
      reason = "source_unavailable";
      resolvedAt = now;
    } else if (route === "silent") {
      state = "dropped";
      confirmationMode = "none";
      resolvedAt = now;
    } else {
      const used = usedAutoQuota(tx, candidate.sourceMemberId, candidate.sourceDay, route);
      if (used >= quotaLimitFor(route)) {
        state = "dropped";
        confirmationMode = "none";
        reason = "daily_limit";
        resolvedAt = now;
      } else if (confirmationMode === "light_ask") {
        if (isWithinLightAskCooldown(tx, candidate.sourceMemberId, now)) {
          state = "dropped";
          confirmationMode = "none";
          reason = "light_ask_cooldown";
          resolvedAt = now;
        } else {
          state = "awaiting_confirmation";
          expiresAt = now + LIGHT_ASK_TTL_MS;
        }
      }
    }

    return tx.insert(bridgeProposals).values({
      id: uuidv7(clock),
      householdId: candidate.householdId,
      sourceMemberId: candidate.sourceMemberId,
      sourceMessageId: candidate.sourceMessageId,
      sourceRevision: candidate.sourceRevision,
      targetMemberId: candidate.targetMemberId,
      targetHostId: candidate.targetHostId,
      route,
      category,
      confirmationMode,
      state,
      draftSummary: decision.draftSummary,
      reason,
      targetTicketId: decision.targetTicketId ?? null,
      publishedMessageId: null,
      sourceDay: candidate.sourceDay,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      resolvedAt,
    }).returning().get()!;
  }, { behavior: "immediate" });
}

export function expireBridgeProposals(db: Writer, clock: Clock, householdId: string): number {
  const now = clock.wallMs();
  return db.transaction((tx) => {
    const expired = tx.update(bridgeProposals).set({
      state: "expired",
      reason: "confirmation_expired",
      updatedAt: now,
      resolvedAt: now,
    }).where(and(
      eq(bridgeProposals.householdId, householdId),
      eq(bridgeProposals.state, "awaiting_confirmation"),
      lte(bridgeProposals.expiresAt, now),
    )).returning({ id: bridgeProposals.id }).all();
    return expired.length;
  }, { behavior: "immediate" });
}

export function listMemberBridgeProposals(db: Reader, actor: Actor): BridgeProposalRow[] {
  return db.select().from(bridgeProposals).where(and(
    eq(bridgeProposals.householdId, actor.householdId),
    eq(bridgeProposals.sourceMemberId, actor.memberId),
    eq(bridgeProposals.state, "awaiting_confirmation"),
  )).orderBy(desc(bridgeProposals.createdAt)).all();
}

export function respondBridgeProposal(
  db: Writer,
  clock: Clock,
  actor: Actor,
  proposalId: string,
  action: "confirm" | "dismiss",
): BridgeProposalRow {
  return db.transaction((tx) => {
    const row = tx.select().from(bridgeProposals).where(and(
      eq(bridgeProposals.id, proposalId),
      eq(bridgeProposals.householdId, actor.householdId),
      eq(bridgeProposals.sourceMemberId, actor.memberId),
    )).get();
    if (!row) {
      throw new BridgeError("not_found");
    }
    const now = clock.wallMs();
    if (row.state === "dispatched" || row.state === "dropped" || row.state === "expired") {
      return row;
    }
    if (row.state === "pending") {
      return row;
    }
    if (action === "dismiss") {
      return tx.update(bridgeProposals).set({
        state: "dropped",
        reason: "user_dismissed",
        updatedAt: now,
        resolvedAt: now,
      }).where(eq(bridgeProposals.id, row.id)).returning().get()!;
    }
    const fresh = readKnowledgeSource(tx, {
      householdId: row.householdId,
      sourceMemberId: row.sourceMemberId,
      sourceMessageId: row.sourceMessageId,
      sourceRevision: row.sourceRevision,
    });
    const policy = fresh ? assessKnowledgeUse(tx, {
      householdId: row.householdId,
      audienceMemberIds: [row.sourceMemberId, row.targetMemberId],
      evidence: [{
        kind: "message",
        sourceMemberId: row.sourceMemberId,
        sourceMessageId: row.sourceMessageId,
        sourceRevision: row.sourceRevision,
      }],
      text: row.draftSummary,
    }) : "source_unavailable";
    if (!fresh || fresh.visibility !== "shared" || forbidsRelay(fresh.text) || hasLaterVeto(tx, fresh) || policy !== "allowed") {
      return tx.update(bridgeProposals).set({
        state: "dropped",
        reason: "source_unavailable",
        updatedAt: now,
        resolvedAt: now,
      }).where(eq(bridgeProposals.id, row.id)).returning().get()!;
    }
    return tx.update(bridgeProposals).set({
      state: "pending",
      reason: "user_confirmed",
      updatedAt: now,
    }).where(eq(bridgeProposals.id, row.id)).returning().get()!;
  }, { behavior: "immediate" });
}

export function listDueBridgeProposals(db: Reader, householdId: string): BridgeProposalRow[] {
  return db.select().from(bridgeProposals).where(and(
    eq(bridgeProposals.householdId, householdId),
    eq(bridgeProposals.state, "pending"),
  )).orderBy(asc(bridgeProposals.createdAt)).all();
}

export function reviewBridgeBeforeDispatch(tx: Reader, row: BridgeProposalRow): { ok: true; text: string } | { ok: false; reason: string } {
  const source = readKnowledgeSource(tx, {
    householdId: row.householdId,
    sourceMemberId: row.sourceMemberId,
    sourceMessageId: row.sourceMessageId,
    sourceRevision: row.sourceRevision,
  });
  if (!source || source.visibility !== "shared" || forbidsRelay(source.text) || hasLaterVeto(tx, source)) {
    return { ok: false, reason: "source_unavailable" };
  }
  const author = getHouseholdMember(tx, row.householdId, row.sourceMemberId);
  const partner = getHouseholdMember(tx, row.householdId, row.targetMemberId);
  if (!author || !partner) {
    return { ok: false, reason: "target_unavailable" };
  }
  const text = row.route === "group"
    ? `@${partner.displayName} ${author.displayName}刚跟我聊到：${row.draftSummary}，你们可以在这里一起定一下，喵。`
    : `${author.displayName}今天跟我提了一句：${row.draftSummary}`;
  const policy = assessKnowledgeUse(tx, {
    householdId: row.householdId,
    audienceMemberIds: [row.sourceMemberId, row.targetMemberId],
    evidence: [{
      kind: "message",
      sourceMemberId: row.sourceMemberId,
      sourceMessageId: row.sourceMessageId,
      sourceRevision: row.sourceRevision,
    }],
    text,
  });
  if (policy !== "allowed") {
    return { ok: false, reason: policy };
  }
  return { ok: true, text };
}

export function markBridgeProposalDropped(tx: ReplicationTx, clock: Clock, proposalId: string, reason: string) {
  const now = clock.wallMs();
  tx.update(bridgeProposals).set({
    state: "dropped",
    reason,
    updatedAt: now,
    resolvedAt: now,
  }).where(eq(bridgeProposals.id, proposalId)).run();
}

export function markBridgeProposalDispatched(tx: ReplicationTx, clock: Clock, proposalId: string, publishedMessageId: string | null) {
  const now = clock.wallMs();
  tx.update(bridgeProposals).set({
    state: "dispatched",
    publishedMessageId,
    updatedAt: now,
    resolvedAt: now,
  }).where(eq(bridgeProposals.id, proposalId)).run();
}

export function admitBridgeDirectDelivery(
  tx: ReplicationTx,
  clock: Clock,
  input: {
    proposalId: string;
    householdId: string;
    sourceMemberId: string;
    sourceMessageId: string;
    sourceRevision: number;
    targetMemberId: string;
    targetHostId: string;
    text: string;
  },
) {
  const now = clock.wallMs();
  tx.insert(bridgeDirectDeliveries).values({
    ...input,
    state: "pending",
    reason: null,
    messageId: null,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing().run();
  return { id: input.proposalId };
}

export function findGroupConversation(db: Reader, householdId: string) {
  return db.select().from(conversations).where(and(
    eq(conversations.householdId, householdId),
    eq(conversations.kind, "group"),
    isNull(conversations.deletedAt),
  )).get();
}

export function findDirectConversation(db: Reader, householdId: string, ownerMemberId: string) {
  return db.select().from(conversations).where(and(
    eq(conversations.householdId, householdId),
    eq(conversations.kind, "direct"),
    eq(conversations.ownerMemberId, ownerMemberId),
    isNull(conversations.deletedAt),
  )).get();
}

export function publishPendingBridgeDirectDeliveries(db: Writer, clock: Clock, hostId: string, householdId: string): number {
  return db.transaction((tx) => {
    const due = tx.select().from(bridgeDirectDeliveries).where(and(
      eq(bridgeDirectDeliveries.householdId, householdId),
      eq(bridgeDirectDeliveries.targetHostId, hostId),
      eq(bridgeDirectDeliveries.state, "pending"),
    )).orderBy(asc(bridgeDirectDeliveries.createdAt)).all();
    let published = 0;
    const now = clock.wallMs();
    for (const item of due) {
      const direct = tx.select().from(conversations).where(and(
        eq(conversations.householdId, item.householdId),
        eq(conversations.kind, "direct"),
        eq(conversations.ownerMemberId, item.targetMemberId),
        isNull(conversations.deletedAt),
      )).get();
      if (!direct || direct.publisherHostId !== hostId) {
        continue;
      }
      const policy = assessKnowledgeUse(tx, {
        householdId: item.householdId,
        audienceMemberIds: [item.sourceMemberId, item.targetMemberId],
        evidence: [],
        text: item.text,
      });
      if (policy !== "allowed") {
        tx.update(bridgeDirectDeliveries).set({
          state: "dropped", reason: policy, updatedAt: now,
        }).where(eq(bridgeDirectDeliveries.proposalId, item.proposalId)).run();
        continue;
      }
      const message = appendCatMessage(tx, clock, {
        hostId,
        conversationId: direct.id,
        text: item.text,
        replyToMessageId: null,
        turnId: null,
        status: "complete",
        visibility: "shared",
      });
      tx.update(bridgeDirectDeliveries).set({
        state: "published", messageId: message.id, updatedAt: now,
      }).where(eq(bridgeDirectDeliveries.proposalId, item.proposalId)).run();
      published += 1;
    }
    return published;
  }, { behavior: "immediate" });
}
