import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Clock } from "../clock/index.ts";
import type { Actor } from "../identity/index.ts";
import { businessFields, businessId } from "../replication/types.ts";
import type { ReplicationSource } from "../replication/types.ts";
import { businessRow, revision } from "./business.ts";
import { requireLocalHostId } from "./host-meta.ts";
import { getHouseholdMember } from "./identity.ts";
import type { StoreDb } from "./index.ts";
import { projectMemoryReplica, projectMessageReplica } from "./knowledge-replicas.ts";
import { assertReplicaWriter, defineReplicationAdapter } from "./replication-adapter.ts";
import type { ReplicationTx } from "./replication-adapter.ts";
import { appendNativeChange, atomicNativeChanges } from "./replication.ts";
import { hostInHousehold, memberInHousehold } from "./replica-scope.ts";
import { bridgeProposals } from "./schema/bridge.ts";
import { conversations, messages } from "./schema/conversations.ts";
import { diaryEntries } from "./schema/diary.ts";
import { memories } from "./schema/knowledge.ts";
import { memberVisibilityPreferences, visibilityRevocations } from "./schema/visibility.ts";
import type { SharingTier, Visibility } from "./schema/visibility.ts";
import { replicaAdapters } from "./replica-records.ts";

export type { SharingTier, Visibility };

type Reader = Pick<StoreDb, "select">;
type Writer = Pick<StoreDb, "transaction">;

export type VisibilityErrorCode =
  | "not_found"
  | "not_home_host"
  | "invalid_visibility_scope"
  | "invalid_request";

export class VisibilityError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(readonly code: VisibilityErrorCode, message?: string) {
    super(message ?? code);
    this.status = code === "not_found" ? 404 : code === "invalid_request" ? 400 : 409;
  }
}

/** 确定性可见性判定：private 仅在作者本人单聊（唯一受众）可见，在伴侣单聊与群聊一律屏蔽。 */
export function isVisibleToAudience(
  row: { visibility: Visibility; sourceMemberId: string },
  audienceMemberIds?: readonly string[],
): boolean {
  if (!audienceMemberIds || row.visibility === "shared") {
    return true;
  }
  return audienceMemberIds.length === 1 && audienceMemberIds[0] === row.sourceMemberId;
}

export interface VisibilityPreference {
  memberId: string;
  defaultDirectVisibility: Visibility;
  revision: number;
  updatedAt: number;
}

/** 读取成员单聊默认可见性偏好。未显式设置时界面默认返回 private（revision = 0）。 */
export function readVisibilityPreference(db: Reader, memberId: string): VisibilityPreference {
  const row = db.select().from(memberVisibilityPreferences)
    .where(eq(memberVisibilityPreferences.memberId, memberId)).get();
  return row ?? { memberId, defaultDirectVisibility: "private", revision: 0, updatedAt: 0 };
}

/** 解析单聊消息可见性：显式传参优先，其次已保存个人偏好，未配置且未传参时保持兼容默认 shared。 */
export function resolveDirectMessageVisibility(
  db: Reader,
  memberId: string,
  explicit?: Visibility,
  fallback: Visibility = "shared",
): Visibility {
  if (explicit !== undefined) {
    return explicit;
  }
  const saved = db.select({ value: memberVisibilityPreferences.defaultDirectVisibility })
    .from(memberVisibilityPreferences)
    .where(eq(memberVisibilityPreferences.memberId, memberId)).get();
  return saved?.value ?? fallback;
}

export function setVisibilityPreference(
  db: Writer,
  clock: Clock,
  actor: Actor,
  defaultDirectVisibility: Visibility,
): VisibilityPreference {
  return db.transaction((tx) => {
    const hostId = requireLocalHostId(tx);
    const member = getHouseholdMember(tx, actor.householdId, actor.memberId);
    if (!member || member.homeHostId !== hostId) {
      throw new VisibilityError("not_home_host");
    }
    const current = readVisibilityPreference(tx, actor.memberId);
    if (current.revision > 0 && current.defaultDirectVisibility === defaultDirectVisibility) {
      return current;
    }
    const next: VisibilityPreference = {
      memberId: actor.memberId,
      defaultDirectVisibility,
      revision: current.revision + 1,
      updatedAt: clock.wallMs(),
    };
    tx.insert(memberVisibilityPreferences).values(next).onConflictDoUpdate({
      target: memberVisibilityPreferences.memberId,
      set: {
        defaultDirectVisibility: next.defaultDirectVisibility,
        revision: next.revision,
        updatedAt: next.updatedAt,
      },
    }).run();
    return next;
  }, { behavior: "immediate" });
}

function scrubPeerResource(
  tx: ReplicationTx,
  row: { resourceKind: "message" | "memory" | "diary"; resourceId: string; revokedAt: number },
) {
  if (row.resourceKind === "message") {
    tx.update(messages).set({
      text: "",
      visibility: "private",
      deletedAt: row.revokedAt,
      updatedAt: row.revokedAt,
      rev: sql`${messages.rev} + 1`,
    }).where(or(eq(messages.id, row.resourceId), eq(messages.replyToMessageId, row.resourceId))).run();
    tx.update(memories).set({
      value: "[已收回]",
      visibility: "private",
      sharingTier: "raw",
      deletedAt: row.revokedAt,
      updatedAt: row.revokedAt,
      rev: sql`${memories.rev} + 1`,
    }).where(eq(memories.sourceMessageId, row.resourceId)).run();
  } else if (row.resourceKind === "memory") {
    tx.update(memories).set({
      value: "[已收回]",
      visibility: "private",
      sharingTier: "raw",
      deletedAt: row.revokedAt,
      updatedAt: row.revokedAt,
      rev: sql`${memories.rev} + 1`,
    }).where(eq(memories.id, row.resourceId)).run();
  } else if (row.resourceKind === "diary") {
    tx.update(diaryEntries).set({
      text: "[已收回]",
      visibility: "private",
      catAllowed: false,
      deletedAt: row.revokedAt,
      updatedAt: row.revokedAt,
      rev: sql`${diaryEntries.rev} + 1`,
    }).where(eq(diaryEntries.id, row.resourceId)).run();
  }
}

export const visibilityRevocationReplica = defineReplicationAdapter("visibility_revocation", z.strictObject({
  ...businessFields,
  householdId: businessId,
  sourceMemberId: businessId,
  resourceKind: z.enum(["message", "memory", "diary"]),
  resourceId: businessId,
  revokedAt: z.int(),
}), {
  read: (tx, id) => tx.select().from(visibilityRevocations).where(eq(visibilityRevocations.id, id)).get(),
  snapshotRows: (tx, source, limit) => tx.select().from(visibilityRevocations).where(and(
    eq(visibilityRevocations.householdId, source.householdId),
    eq(visibilityRevocations.originHostId, source.sourceHostId),
  )).orderBy(asc(visibilityRevocations.id)).limit(limit).all(),
  write(tx, row) {
    tx.insert(visibilityRevocations).values(row).onConflictDoUpdate({
      target: [visibilityRevocations.resourceKind, visibilityRevocations.resourceId],
      set: {
        hlc: row.hlc,
        rev: row.rev,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        revokedAt: row.revokedAt,
      },
    }).run();
    if (row.deletedAt === null) {
      scrubPeerResource(tx, row);
    }
  },
  authorize(tx, source: ReplicationSource, row) {
    assertReplicaWriter(row.originHostId === source.sourceHostId && row.householdId === source.householdId);
    hostInHousehold(tx, source.sourceHostId, source.householdId);
    const member = memberInHousehold(tx, row.sourceMemberId, source.householdId);
    assertReplicaWriter(member.homeHostId === source.sourceHostId);
  },
  identity: (row) => [row.householdId, row.sourceMemberId, row.resourceKind, row.resourceId],
  fact: (row) => [row.hlc, row.rev, row.revokedAt, row.updatedAt, row.deletedAt],
});

function emitRevocation(
  tx: ReplicationTx,
  clock: Clock,
  hostId: string,
  householdId: string,
  sourceMemberId: string,
  resourceKind: "message" | "memory" | "diary",
  resourceId: string,
) {
  const existing = tx.select().from(visibilityRevocations).where(and(
    eq(visibilityRevocations.resourceKind, resourceKind),
    eq(visibilityRevocations.resourceId, resourceId),
  )).get();
  const now = clock.wallMs();
  let row: typeof visibilityRevocations.$inferSelect;
  if (existing) {
    const update = revision(clock);
    row = tx.update(visibilityRevocations).set({
      ...update,
      rev: existing.rev + 1,
      deletedAt: null,
      revokedAt: now,
    }).where(eq(visibilityRevocations.id, existing.id)).returning().get()!;
  } else {
    row = tx.insert(visibilityRevocations).values({
      ...businessRow(clock, hostId),
      householdId,
      sourceMemberId,
      resourceKind,
      resourceId,
      revokedAt: now,
    }).returning().get()!;
  }
  appendNativeChange(tx, hostId, householdId, replicaAdapters.visibility_revocation, row);
}

function clearRevocation(
  tx: ReplicationTx,
  clock: Clock,
  hostId: string,
  householdId: string,
  resourceKind: "message" | "memory" | "diary",
  resourceId: string,
) {
  const existing = tx.select().from(visibilityRevocations).where(and(
    eq(visibilityRevocations.resourceKind, resourceKind),
    eq(visibilityRevocations.resourceId, resourceId),
    isNull(visibilityRevocations.deletedAt),
  )).get();
  if (!existing) {
    return;
  }
  const update = revision(clock);
  const cleared = tx.update(visibilityRevocations).set({
    ...update,
    rev: existing.rev + 1,
    deletedAt: update.updatedAt,
  }).where(eq(visibilityRevocations.id, existing.id)).returning().get()!;
  appendNativeChange(tx, hostId, householdId, replicaAdapters.visibility_revocation, cleared);
}

export function setMessageVisibility(
  db: Writer,
  clock: Clock,
  actor: Actor,
  messageId: string,
  visibility: Visibility,
) {
  return db.transaction((tx) => {
    const hostId = requireLocalHostId(tx);
    const member = getHouseholdMember(tx, actor.householdId, actor.memberId);
    if (!member || member.homeHostId !== hostId) {
      throw new VisibilityError("not_home_host");
    }
    const row = tx.select().from(messages).where(and(
      eq(messages.id, messageId),
      eq(messages.authorMemberId, actor.memberId),
      isNull(messages.deletedAt),
    )).get();
    if (!row || row.originHostId !== hostId) {
      throw new VisibilityError("not_found");
    }
    const conversation = tx.select().from(conversations).where(and(
      eq(conversations.id, row.conversationId),
      eq(conversations.householdId, actor.householdId),
      isNull(conversations.deletedAt),
    )).get();
    if (!conversation) {
      throw new VisibilityError("not_found");
    }
    if (conversation.kind === "group") {
      throw new VisibilityError("invalid_visibility_scope", "群聊消息始终对成员可见");
    }
    if (row.visibility === visibility) {
      return { message: row, changed: false };
    }
    return atomicNativeChanges(tx, hostId, () => {
      const update = revision(clock);
      const updated = tx.update(messages).set({
        ...update,
        rev: row.rev + 1,
        visibility,
      }).where(eq(messages.id, row.id)).returning().get()!;

      const replies = tx.select().from(messages).where(and(
        eq(messages.replyToMessageId, row.id),
        eq(messages.originHostId, hostId),
        isNull(messages.deletedAt),
      )).all();
      const updatedReplies = replies.map((reply) => tx.update(messages).set({
        ...revision(clock),
        rev: reply.rev + 1,
        visibility,
      }).where(eq(messages.id, reply.id)).returning().get()!);

      const derivedMemories = tx.select().from(memories).where(and(
        eq(memories.sourceMessageId, row.id),
        eq(memories.originHostId, hostId),
        isNull(memories.deletedAt),
      )).all();
      const nextTier: SharingTier = visibility === "private" ? "raw" : "shared_fact";
      const updatedMemories = derivedMemories.map((mem) => tx.update(memories).set({
        ...revision(clock),
        rev: mem.rev + 1,
        visibility,
        sharingTier: nextTier,
      }).where(eq(memories.id, mem.id)).returning().get()!);

      if (visibility === "private") {
        // 降级为仅自己可见：取消待处理桥接提案，并向对端发送物理擦除墓碑。
        tx.update(bridgeProposals).set({
          state: "dropped",
          reason: "visibility_revoked",
          updatedAt: update.updatedAt,
          resolvedAt: update.updatedAt,
        }).where(and(
          eq(bridgeProposals.sourceMessageId, row.id),
          or(eq(bridgeProposals.state, "pending"), eq(bridgeProposals.state, "awaiting_confirmation")),
        )).run();
        emitRevocation(tx, clock, hostId, actor.householdId, actor.memberId, "message", row.id);
      } else {
        clearRevocation(tx, clock, hostId, actor.householdId, "message", row.id);
        appendNativeChange(tx, hostId, actor.householdId, replicaAdapters.message, projectMessageReplica(tx, updated));
        for (const reply of updatedReplies) {
          appendNativeChange(tx, hostId, actor.householdId, replicaAdapters.message, projectMessageReplica(tx, reply));
        }
        for (const mem of updatedMemories) {
          appendNativeChange(tx, hostId, actor.householdId, replicaAdapters.memory, projectMemoryReplica(tx, mem));
        }
      }
      return { message: updated, changed: true };
    });
  }, { behavior: "immediate" });
}

export function setMemoryVisibility(
  db: Writer,
  clock: Clock,
  actor: Actor,
  memoryId: string,
  visibility: Visibility,
) {
  return db.transaction((tx) => {
    const hostId = requireLocalHostId(tx);
    const member = getHouseholdMember(tx, actor.householdId, actor.memberId);
    if (!member || member.homeHostId !== hostId) {
      throw new VisibilityError("not_home_host");
    }
    const row = tx.select().from(memories).where(and(
      eq(memories.id, memoryId),
      eq(memories.householdId, actor.householdId),
      eq(memories.sourceMemberId, actor.memberId),
      eq(memories.originHostId, hostId),
      isNull(memories.deletedAt),
    )).get();
    if (!row) {
      throw new VisibilityError("not_found");
    }
    if (row.visibility === visibility) {
      return { memory: row, changed: false };
    }
    return atomicNativeChanges(tx, hostId, () => {
      const nextTier: SharingTier = visibility === "private" ? "raw" : "shared_fact";
      const updated = tx.update(memories).set({
        ...revision(clock),
        rev: row.rev + 1,
        visibility,
        sharingTier: nextTier,
      }).where(eq(memories.id, row.id)).returning().get()!;
      if (visibility === "private") {
        emitRevocation(tx, clock, hostId, actor.householdId, actor.memberId, "memory", row.id);
      } else {
        clearRevocation(tx, clock, hostId, actor.householdId, "memory", row.id);
        appendNativeChange(tx, hostId, actor.householdId, replicaAdapters.memory, projectMemoryReplica(tx, updated));
      }
      return { memory: updated, changed: true };
    });
  }, { behavior: "immediate" });
}

export function setDiaryVisibility(
  db: Writer,
  clock: Clock,
  actor: Actor,
  diaryId: string,
  visibility: Visibility,
) {
  return db.transaction((tx) => {
    const hostId = requireLocalHostId(tx);
    const member = getHouseholdMember(tx, actor.householdId, actor.memberId);
    if (!member || member.homeHostId !== hostId) {
      throw new VisibilityError("not_home_host");
    }
    const row = tx.select().from(diaryEntries).where(and(
      eq(diaryEntries.id, diaryId),
      eq(diaryEntries.householdId, actor.householdId),
      eq(diaryEntries.ownerMemberId, actor.memberId),
      eq(diaryEntries.originHostId, hostId),
      isNull(diaryEntries.deletedAt),
    )).get();
    if (!row) {
      throw new VisibilityError("not_found");
    }
    if (row.visibility === visibility) {
      return { diary: row, changed: false };
    }
    return atomicNativeChanges(tx, hostId, () => {
      const updated = tx.update(diaryEntries).set({
        ...revision(clock),
        rev: row.rev + 1,
        visibility,
      }).where(eq(diaryEntries.id, row.id)).returning().get()!;
      if (visibility === "private") {
        emitRevocation(tx, clock, hostId, actor.householdId, actor.memberId, "diary", row.id);
      } else {
        clearRevocation(tx, clock, hostId, actor.householdId, "diary", row.id);
        appendNativeChange(tx, hostId, actor.householdId, replicaAdapters.diary_entry, updated);
      }
      return { diary: updated, changed: true };
    });
  }, { behavior: "immediate" });
}
