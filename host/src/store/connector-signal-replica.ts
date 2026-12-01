import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { connectorSignalKindSchema } from "../connectors/types.ts";
import { businessFields, businessId } from "../replication/types.ts";
import { assertReplicaWriter, defineReplicationAdapter } from "./replication-adapter.ts";
import { hostInHousehold, memberInHousehold } from "./replica-scope.ts";
import { connectorSignals } from "./schema/connectors.ts";

/**
 * L2 脱敏连接器信号的跨机复制适配器。
 * 硬门：
 * - 只有 visibility = 'shared' 的活跃信号或曾共享信号的删除墓碑才允许进入 change_log / snapshotRows；
 * - connector_accounts 与 L1 connector_raw_items 永不注册复制适配器，物理不离机。
 */
export const connectorSignalReplica = defineReplicationAdapter("connector_signal", z.strictObject({
  ...businessFields,
  householdId: businessId,
  memberId: businessId,
  sourceAccountId: businessId,
  sourceRawKey: z.string().min(8).max(64),
  signalKind: connectorSignalKindSchema,
  startsAt: z.int().nullable(),
  endsAt: z.int().nullable(),
  redactedLabel: z.string().max(120),
  visibility: z.enum(["private", "shared"]),
}), {
  read: (tx, id) => tx.select().from(connectorSignals).where(eq(connectorSignals.id, id)).get(),
  snapshotRows: (tx, source, limit) => tx.select().from(connectorSignals).where(and(
    eq(connectorSignals.householdId, source.householdId),
    eq(connectorSignals.originHostId, source.sourceHostId),
    eq(connectorSignals.visibility, "shared"),
    isNull(connectorSignals.deletedAt),
  )).orderBy(asc(connectorSignals.id)).limit(limit).all(),
  write(tx, row) {
    const sanitized = row.deletedAt !== null
      ? { ...row, visibility: "private" as const, redactedLabel: "" }
      : row;
    tx.insert(connectorSignals).values(sanitized).onConflictDoUpdate({
      target: connectorSignals.id,
      set: sanitized,
    }).run();
  },
  authorize(tx, source, row) {
    assertReplicaWriter(row.originHostId === source.sourceHostId);
    assertReplicaWriter(row.householdId === source.householdId);
    hostInHousehold(tx, source.sourceHostId, row.householdId);
    const member = memberInHousehold(tx, row.memberId, row.householdId);
    assertReplicaWriter(member.homeHostId === source.sourceHostId);
    // 禁止复制活跃的 private 信号，只允许 shared 信号或撤回墓碑（deletedAt !== null）
    assertReplicaWriter(row.visibility === "shared" || row.deletedAt !== null);
  },
  identity: (row) => [row.householdId, row.memberId, row.sourceAccountId, row.sourceRawKey],
  fact: (row) => [row.signalKind, row.startsAt, row.endsAt, row.redactedLabel, row.visibility, row.deletedAt, row.rev, row.hlc],
});
