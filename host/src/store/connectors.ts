import { and, asc, desc, eq, gte, isNull, or } from "drizzle-orm";
import type { Clock } from "../clock/index.ts";
import {
  deriveSharedLifeFact,
  formatTimeWindow,
  rawContentHash,
  rawSignalKey,
  redactItemToSignal,
} from "../connectors/redaction.ts";
import {
  connectorKindSchema,
  connectorVisibilityModeSchema,
  parseScopeConfig,
} from "../connectors/types.ts";
import type {
  ConnectorAccountRecord,
  ConnectorAccountStatus,
  ConnectorKind,
  ConnectorVisibilityMode,
  ConnectorWriteActionKind,
  ConnectorWriteStatus,
  RawConnectorItemInput,
} from "../connectors/types.ts";
import type { Actor } from "../identity/index.ts";
import { uuidv7 } from "../ids/index.ts";
import { businessRow, revision } from "./business.ts";
import { connectorSignalReplica } from "./connector-signal-replica.ts";
import { requireLocalHostId } from "./host-meta.ts";
import { getHouseholdMember, listMembers } from "./identity.ts";
import type { StoreDb } from "./index.ts";
import { findGroupConversation } from "./bridge.ts";
import type { ReplicationTx } from "./replication-adapter.ts";
import { appendNativeChange, atomicNativeChanges } from "./replication.ts";
import {
  connectorAccounts,
  connectorConflicts,
  connectorRawItems,
  connectorSignals,
  connectorWriteProposals,
  mcpToolProposals,
} from "./schema/connectors.ts";
import type { McpToolProposalStatus } from "./schema/connectors.ts";
import { tickets } from "./schema/tickets.ts";

type Reader = Pick<StoreDb, "select">;
type Writer = Pick<StoreDb, "transaction">;

export type ConnectorErrorCode =
  | "not_found"
  | "not_home_host"
  | "forbidden"
  | "invalid_request"
  | "invalid_state"
  | "unsupported_connector";

export class ConnectorError extends Error {
  readonly status: 400 | 403 | 404 | 409;

  constructor(readonly code: ConnectorErrorCode, message?: string) {
    super(message ?? code);
    this.status = code === "not_found"
      ? 404
      : code === "forbidden"
        ? 403
        : code === "invalid_request" || code === "unsupported_connector"
          ? 400
          : 409;
  }
}

export type ConnectorRawItemRow = typeof connectorRawItems.$inferSelect;
export type ConnectorSignalRow = typeof connectorSignals.$inferSelect;
export type ConnectorConflictRow = typeof connectorConflicts.$inferSelect;
export type ConnectorWriteProposalRow = typeof connectorWriteProposals.$inferSelect;
export type McpToolProposalRow = typeof mcpToolProposals.$inferSelect;

function parseStoredScope(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function toAccountRecord(row: typeof connectorAccounts.$inferSelect): ConnectorAccountRecord {
  return {
    id: row.id,
    householdId: row.householdId,
    memberId: row.memberId,
    kind: row.kind,
    displayName: row.displayName,
    scopeConfig: parseStoredScope(row.scopeConfigJson),
    visibilityMode: row.visibilityMode,
    encryptedCredentials: row.encryptedCredentials,
    syncCursor: row.syncCursor,
    status: row.status,
    lastError: row.lastError,
    lastSyncedAt: row.lastSyncedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireOwnedHomeMember(tx: Reader, actor: Actor): string {
  const hostId = requireLocalHostId(tx);
  const member = getHouseholdMember(tx, actor.householdId, actor.memberId);
  if (!member || member.homeHostId !== hostId) {
    throw new ConnectorError("not_home_host");
  }
  return hostId;
}

function deriveLabelForMode(
  item: RawConnectorItemInput,
  mode: ConnectorVisibilityMode,
  scopeConfig: Record<string, unknown>,
): { signalKind: ConnectorSignalRow["signalKind"]; startsAt: number | null; endsAt: number | null; redactedLabel: string } | null {
  const base = redactItemToSignal(item);
  if (!base) {
    return null;
  }
  if (mode === "shared_facts") {
    const sharedFact = deriveSharedLifeFact(item, mode, scopeConfig);
    if (sharedFact) {
      return {
        ...base,
        redactedLabel: sharedFact.summary.slice(0, 120),
      };
    }
  }
  return base;
}

function tombstoneAccountSharedSignals(
  tx: ReplicationTx,
  hostId: string,
  householdId: string,
  clock: Clock,
  accountId: string,
): number {
  const rows = tx.select().from(connectorSignals)
    .where(eq(connectorSignals.sourceAccountId, accountId))
    .all();
  let count = 0;
  for (const row of rows) {
    const wasShared = row.visibility === "shared" && row.deletedAt === null;
    if (row.deletedAt !== null && row.visibility === "private" && row.redactedLabel === "") {
      continue;
    }
    const nextRev = revision(clock);
    const updatedRow: ConnectorSignalRow = {
      ...row,
      visibility: "private",
      redactedLabel: "",
      deletedAt: nextRev.updatedAt,
      rev: row.rev + 1,
      hlc: nextRev.hlc,
      updatedAt: nextRev.updatedAt,
    };
    tx.update(connectorSignals).set({
      visibility: updatedRow.visibility,
      redactedLabel: updatedRow.redactedLabel,
      deletedAt: updatedRow.deletedAt,
      rev: updatedRow.rev,
      hlc: updatedRow.hlc,
      updatedAt: updatedRow.updatedAt,
    }).where(eq(connectorSignals.id, row.id)).run();
    if (wasShared) {
      appendNativeChange(tx, hostId, householdId, connectorSignalReplica, updatedRow);
      count += 1;
    }
  }
  return count;
}

function projectRawItemToSignal(
  tx: ReplicationTx,
  hostId: string,
  clock: Clock,
  account: ConnectorAccountRecord,
  item: RawConnectorItemInput,
): { signalId?: string; replicated: boolean } {
  const rawKey = rawSignalKey(account.id, item.external_id);
  const existing = tx.select().from(connectorSignals).where(and(
    eq(connectorSignals.memberId, account.memberId),
    eq(connectorSignals.sourceAccountId, account.id),
    eq(connectorSignals.sourceRawKey, rawKey),
  )).get();

  const derived = deriveLabelForMode(item, account.visibilityMode, account.scopeConfig);
  const shouldShare = account.status === "active" && account.visibilityMode !== "private";

  if (!derived) {
    if (!existing || existing.deletedAt !== null) {
      return { replicated: false };
    }
    const wasShared = existing.visibility === "shared";
    const nextRev = revision(clock);
    const updatedRow: ConnectorSignalRow = {
      ...existing,
      visibility: "private",
      redactedLabel: "",
      deletedAt: nextRev.updatedAt,
      rev: existing.rev + 1,
      hlc: nextRev.hlc,
      updatedAt: nextRev.updatedAt,
    };
    tx.update(connectorSignals).set({
      visibility: updatedRow.visibility,
      redactedLabel: updatedRow.redactedLabel,
      deletedAt: updatedRow.deletedAt,
      rev: updatedRow.rev,
      hlc: updatedRow.hlc,
      updatedAt: updatedRow.updatedAt,
    }).where(eq(connectorSignals.id, existing.id)).run();
    if (wasShared) {
      appendNativeChange(tx, hostId, account.householdId, connectorSignalReplica, updatedRow);
      return { signalId: existing.id, replicated: true };
    }
    return { signalId: existing.id, replicated: false };
  }

  const targetVisibility: "private" | "shared" = shouldShare ? "shared" : "private";
  if (!existing) {
    const base = businessRow(clock, hostId);
    const insertedRow: ConnectorSignalRow = {
      ...base,
      householdId: account.householdId,
      memberId: account.memberId,
      sourceAccountId: account.id,
      sourceRawKey: rawKey,
      signalKind: derived.signalKind,
      startsAt: derived.startsAt,
      endsAt: derived.endsAt,
      redactedLabel: derived.redactedLabel,
      visibility: targetVisibility,
    };
    tx.insert(connectorSignals).values(insertedRow).run();
    if (targetVisibility === "shared") {
      appendNativeChange(tx, hostId, account.householdId, connectorSignalReplica, insertedRow);
      return { signalId: base.id, replicated: true };
    }
    return { signalId: base.id, replicated: false };
  }

  const unchanged = existing.deletedAt === null
    && existing.signalKind === derived.signalKind
    && existing.startsAt === derived.startsAt
    && existing.endsAt === derived.endsAt
    && existing.redactedLabel === derived.redactedLabel
    && existing.visibility === targetVisibility;
  if (unchanged) {
    return { signalId: existing.id, replicated: false };
  }

  const wasShared = existing.visibility === "shared" && existing.deletedAt === null;
  const nextRev = revision(clock);
  if (wasShared && targetVisibility === "private") {
    const tombstonedRow: ConnectorSignalRow = {
      ...existing,
      signalKind: derived.signalKind,
      startsAt: derived.startsAt,
      endsAt: derived.endsAt,
      redactedLabel: "",
      visibility: "private",
      deletedAt: nextRev.updatedAt,
      rev: existing.rev + 1,
      hlc: nextRev.hlc,
      updatedAt: nextRev.updatedAt,
    };
    tx.update(connectorSignals).set({
      signalKind: tombstonedRow.signalKind,
      startsAt: tombstonedRow.startsAt,
      endsAt: tombstonedRow.endsAt,
      redactedLabel: tombstonedRow.redactedLabel,
      visibility: tombstonedRow.visibility,
      deletedAt: tombstonedRow.deletedAt,
      rev: tombstonedRow.rev,
      hlc: tombstonedRow.hlc,
      updatedAt: tombstonedRow.updatedAt,
    }).where(eq(connectorSignals.id, existing.id)).run();
    appendNativeChange(tx, hostId, account.householdId, connectorSignalReplica, tombstonedRow);
    return { signalId: existing.id, replicated: true };
  }

  const updatedRow: ConnectorSignalRow = {
    ...existing,
    signalKind: derived.signalKind,
    startsAt: derived.startsAt,
    endsAt: derived.endsAt,
    redactedLabel: derived.redactedLabel,
    visibility: targetVisibility,
    deletedAt: null,
    rev: existing.rev + 1,
    hlc: nextRev.hlc,
    updatedAt: nextRev.updatedAt,
  };
  tx.update(connectorSignals).set({
    signalKind: updatedRow.signalKind,
    startsAt: updatedRow.startsAt,
    endsAt: updatedRow.endsAt,
    redactedLabel: updatedRow.redactedLabel,
    visibility: updatedRow.visibility,
    deletedAt: updatedRow.deletedAt,
    rev: updatedRow.rev,
    hlc: updatedRow.hlc,
    updatedAt: updatedRow.updatedAt,
  }).where(eq(connectorSignals.id, existing.id)).run();

  if (targetVisibility === "shared") {
    appendNativeChange(tx, hostId, account.householdId, connectorSignalReplica, updatedRow);
    return { signalId: existing.id, replicated: true };
  }
  return { signalId: existing.id, replicated: false };
}

export function createConnectorAccount(
  db: Writer,
  clock: Clock,
  actor: Actor,
  input: {
    kind: ConnectorKind;
    displayName: string;
    scopeConfig?: Record<string, unknown>;
    visibilityMode?: ConnectorVisibilityMode;
    encryptedCredentials?: string | null;
  },
): ConnectorAccountRecord {
  const kind = connectorKindSchema.parse(input.kind);
  const visibilityMode = connectorVisibilityModeSchema.parse(input.visibilityMode ?? "private");
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > 120) {
    throw new ConnectorError("invalid_request", "连接名称须为 1 至 120 字");
  }
  const validatedScope = parseScopeConfig(kind, input.scopeConfig);
  return db.transaction((tx) => {
    requireOwnedHomeMember(tx, actor);
    const now = clock.wallMs();
    const id = uuidv7(clock);
    tx.insert(connectorAccounts).values({
      id,
      householdId: actor.householdId,
      memberId: actor.memberId,
      kind,
      displayName,
      scopeConfigJson: JSON.stringify(validatedScope),
      visibilityMode,
      encryptedCredentials: input.encryptedCredentials ?? null,
      syncCursor: null,
      status: "active",
      lastError: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    }).run();
    return toAccountRecord(tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, id)).get()!);
  }, { behavior: "immediate" });
}

export function listMemberConnectorAccounts(db: Reader, actor: Actor): ConnectorAccountRecord[] {
  return db.select().from(connectorAccounts).where(and(
    eq(connectorAccounts.householdId, actor.householdId),
    eq(connectorAccounts.memberId, actor.memberId),
  )).orderBy(asc(connectorAccounts.createdAt)).all().map(toAccountRecord);
}

export function getMemberConnectorAccount(
  db: Reader,
  actor: Actor,
  accountId: string,
): ConnectorAccountRecord {
  const row = db.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).get();
  if (!row || row.householdId !== actor.householdId) {
    throw new ConnectorError("not_found");
  }
  if (row.memberId !== actor.memberId) {
    throw new ConnectorError("forbidden");
  }
  return toAccountRecord(row);
}

export function updateConnectorAccount(
  db: Writer,
  clock: Clock,
  actor: Actor,
  accountId: string,
  patch: {
    displayName?: string;
    scopeConfig?: Record<string, unknown>;
    visibilityMode?: ConnectorVisibilityMode;
    status?: ConnectorAccountStatus;
    encryptedCredentials?: string | null;
  },
): { account: ConnectorAccountRecord; scrubbedSignals: number } {
  return db.transaction((tx) => {
    const hostId = requireOwnedHomeMember(tx, actor);
    return atomicNativeChanges(tx, hostId, () => {
      const existing = tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).get();
      if (!existing || existing.householdId !== actor.householdId) {
        throw new ConnectorError("not_found");
      }
      if (existing.memberId !== actor.memberId) {
        throw new ConnectorError("forbidden");
      }
      const nextDisplayName = patch.displayName !== undefined ? patch.displayName.trim() : existing.displayName;
      if (!nextDisplayName || nextDisplayName.length > 120) {
        throw new ConnectorError("invalid_request", "连接名称须为 1 至 120 字");
      }
      const nextScope = patch.scopeConfig !== undefined
        ? parseScopeConfig(existing.kind, patch.scopeConfig)
        : parseStoredScope(existing.scopeConfigJson);
      const nextVisibilityMode = patch.visibilityMode !== undefined
        ? connectorVisibilityModeSchema.parse(patch.visibilityMode)
        : existing.visibilityMode;
      const nextStatus = patch.status ?? existing.status;
      const now = clock.wallMs();

      tx.update(connectorAccounts).set({
        displayName: nextDisplayName,
        scopeConfigJson: JSON.stringify(nextScope),
        visibilityMode: nextVisibilityMode,
        status: nextStatus,
        ...(patch.encryptedCredentials !== undefined ? { encryptedCredentials: patch.encryptedCredentials } : {}),
        updatedAt: now,
      }).where(eq(connectorAccounts.id, accountId)).run();

      const updated = toAccountRecord(tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).get()!);
      let scrubbedSignals = 0;

      if (nextVisibilityMode === "private" || nextStatus !== "active") {
        scrubbedSignals = tombstoneAccountSharedSignals(tx, hostId, actor.householdId, clock, accountId);
      } else if (existing.visibilityMode !== nextVisibilityMode || existing.status !== nextStatus) {
        const rawRows = tx.select().from(connectorRawItems)
          .where(and(eq(connectorRawItems.accountId, accountId), eq(connectorRawItems.deleted, false)))
          .all();
        for (const raw of rawRows) {
          projectRawItemToSignal(tx, hostId, clock, updated, {
            external_id: raw.externalId,
            item_kind: raw.itemKind,
            title: raw.title,
            body_text: raw.bodyText,
            start_at: raw.startAt,
            end_at: raw.endAt,
            metadata: parseStoredScope(raw.metadataJson),
            deleted: raw.deleted,
          });
        }
      }
      return { account: updated, scrubbedSignals };
    });
  }, { behavior: "immediate" });
}

export function deleteConnectorAccount(
  db: Writer,
  clock: Clock,
  actor: Actor,
  accountId: string,
): { deleted: true; scrubbedSignals: number } {
  return db.transaction((tx) => {
    const hostId = requireOwnedHomeMember(tx, actor);
    return atomicNativeChanges(tx, hostId, () => {
      const existing = tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).get();
      if (!existing || existing.householdId !== actor.householdId) {
        throw new ConnectorError("not_found");
      }
      if (existing.memberId !== actor.memberId) {
        throw new ConnectorError("forbidden");
      }
      const scrubbedSignals = tombstoneAccountSharedSignals(tx, hostId, actor.householdId, clock, accountId);
      tx.delete(connectorAccounts).where(eq(connectorAccounts.id, accountId)).run();
      return { deleted: true as const, scrubbedSignals };
    });
  }, { behavior: "immediate" });
}

export function recordConnectorSyncError(
  db: Writer,
  clock: Clock,
  accountId: string,
  errorText: string,
): void {
  db.transaction((tx) => {
    const now = clock.wallMs();
    tx.update(connectorAccounts).set({
      status: "error",
      lastError: errorText.slice(0, 400),
      updatedAt: now,
    }).where(eq(connectorAccounts.id, accountId)).run();
  }, { behavior: "immediate" });
}

export interface IngestResult {
  account: ConnectorAccountRecord;
  storedRawCount: number;
  updatedSignalIds: string[];
  replicatedSignalCount: number;
}

export function ingestConnectorItems(
  db: Writer,
  clock: Clock,
  actor: Actor,
  accountId: string,
  items: readonly RawConnectorItemInput[],
  nextCursor?: string | null,
): IngestResult {
  return db.transaction((tx) => {
    const hostId = requireOwnedHomeMember(tx, actor);
    return atomicNativeChanges(tx, hostId, () => {
      const existing = tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).get();
      if (!existing || existing.householdId !== actor.householdId) {
        throw new ConnectorError("not_found");
      }
      if (existing.memberId !== actor.memberId) {
        throw new ConnectorError("forbidden");
      }
      const account = toAccountRecord(existing);
      const now = clock.wallMs();
      let storedRawCount = 0;
      const updatedSignalIds: string[] = [];
      let replicatedSignalCount = 0;

      for (const item of items) {
        const hash = rawContentHash(item);
        const currentRaw = tx.select().from(connectorRawItems).where(and(
          eq(connectorRawItems.accountId, account.id),
          eq(connectorRawItems.externalId, item.external_id),
        )).get();

        if (!currentRaw) {
          tx.insert(connectorRawItems).values({
            id: uuidv7(clock),
            householdId: account.householdId,
            accountId: account.id,
            memberId: account.memberId,
            externalId: item.external_id,
            itemKind: item.item_kind,
            title: item.title,
            bodyText: item.body_text,
            startAt: item.start_at,
            endAt: item.end_at,
            metadataJson: JSON.stringify(item.metadata),
            contentHash: hash,
            deleted: item.deleted,
            updatedAt: now,
          }).run();
          storedRawCount += 1;
        } else if (currentRaw.contentHash !== hash) {
          tx.update(connectorRawItems).set({
            itemKind: item.item_kind,
            title: item.title,
            bodyText: item.body_text,
            startAt: item.start_at,
            endAt: item.end_at,
            metadataJson: JSON.stringify(item.metadata),
            contentHash: hash,
            deleted: item.deleted,
            updatedAt: now,
          }).where(eq(connectorRawItems.id, currentRaw.id)).run();
          storedRawCount += 1;
        }

        const projected = projectRawItemToSignal(tx, hostId, clock, account, item);
        if (projected.signalId) {
          updatedSignalIds.push(projected.signalId);
        }
        if (projected.replicated) {
          replicatedSignalCount += 1;
        }
      }

      tx.update(connectorAccounts).set({
        syncCursor: nextCursor !== undefined ? nextCursor : account.syncCursor,
        status: account.status === "error" ? "active" : account.status,
        lastError: null,
        lastSyncedAt: now,
        updatedAt: now,
      }).where(eq(connectorAccounts.id, account.id)).run();

      return {
        account: toAccountRecord(tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, account.id)).get()!),
        storedRawCount,
        updatedSignalIds,
        replicatedSignalCount,
      };
    });
  }, { behavior: "immediate" });
}

/** L1 原始项读取：硬限定只能读取 memberId 本人的数据，伴侣与群聊不可调用。 */
export function listOwnerRawItems(
  db: Reader,
  options: {
    householdId: string;
    ownerMemberId: string;
    fromMs?: number;
    toMs?: number;
    kinds?: readonly ConnectorRawItemRow["itemKind"][];
    limit?: number;
  },
): ConnectorRawItemRow[] {
  const rows = db.select().from(connectorRawItems).where(and(
    eq(connectorRawItems.householdId, options.householdId),
    eq(connectorRawItems.memberId, options.ownerMemberId),
    eq(connectorRawItems.deleted, false),
  )).orderBy(asc(connectorRawItems.startAt), desc(connectorRawItems.updatedAt)).all();

  const filtered = rows.filter((row) => {
    if (options.kinds && options.kinds.length > 0 && !options.kinds.includes(row.itemKind)) {
      return false;
    }
    if (options.fromMs !== undefined) {
      const effectiveEnd = row.endAt ?? row.startAt;
      if (effectiveEnd !== null && effectiveEnd < options.fromMs) {
        return false;
      }
    }
    if (options.toMs !== undefined && row.startAt !== null && row.startAt > options.toMs) {
      return false;
    }
    return true;
  });
  return filtered.slice(0, options.limit ?? 30);
}

/**
 * L2 脱敏信号读取（按受众严格隔离）：
 * - 单聊（audienceMemberIds = [A]）：可看 A 的全部未删信号 + 伴侣 visibility = 'shared' 的未删信号；
 * - 群聊（audienceMemberIds = [A, B]）：只看双方 visibility = 'shared' 的未删信号。
 */
export function listVisibleConnectorSignals(
  db: Reader,
  options: {
    householdId: string;
    audienceMemberIds: readonly string[];
    fromMs?: number;
    toMs?: number;
    limit?: number;
  },
): ConnectorSignalRow[] {
  const singleOwner = options.audienceMemberIds.length === 1 ? options.audienceMemberIds[0] : undefined;
  const visibilityPredicate = singleOwner
    ? or(eq(connectorSignals.visibility, "shared"), eq(connectorSignals.memberId, singleOwner))
    : eq(connectorSignals.visibility, "shared");

  const rows = db.select().from(connectorSignals).where(and(
    eq(connectorSignals.householdId, options.householdId),
    isNull(connectorSignals.deletedAt),
    visibilityPredicate,
  )).orderBy(asc(connectorSignals.startsAt), desc(connectorSignals.updatedAt)).all();

  const filtered = rows.filter((row) => {
    if (options.fromMs !== undefined) {
      const effectiveEnd = row.endsAt ?? row.startsAt;
      if (effectiveEnd !== null && effectiveEnd < options.fromMs) {
        return false;
      }
    }
    if (options.toMs !== undefined && row.startsAt !== null && row.startsAt > options.toMs) {
      return false;
    }
    return true;
  });
  return filtered.slice(0, options.limit ?? 50);
}

export interface AvailabilityWindow {
  starts_at: number;
  ends_at: number;
  label: string;
}

export interface CoupleAvailability {
  from_ms: number;
  to_ms: number;
  busy_by_member: Array<{
    member_id: string;
    member_name: string;
    windows: Array<{ starts_at: number; ends_at: number; signal_kind: string; redacted_label: string }>;
  }>;
  common_free_windows: AvailabilityWindow[];
}

export function computeCoupleAvailability(
  db: Reader,
  options: {
    householdId: string;
    audienceMemberIds: readonly string[];
    fromMs: number;
    toMs: number;
    timeZone?: string;
  },
): CoupleAvailability {
  const members = listMembers(db, options.householdId);
  const signals = listVisibleConnectorSignals(db, {
    householdId: options.householdId,
    audienceMemberIds: options.audienceMemberIds,
    fromMs: options.fromMs,
    toMs: options.toMs,
    limit: 100,
  });
  const mergedBusy: Array<{ start: number; end: number }> = [];
  const busyByMember = members.map((member) => {
    const windows = signals
      .filter((sig) => sig.memberId === member.id && sig.startsAt !== null)
      .map((sig) => {
        const start = Math.max(options.fromMs, sig.startsAt!);
        const end = Math.min(options.toMs, sig.endsAt ?? (sig.startsAt! + 60 * 60 * 1000));
        if (end > start) {
          mergedBusy.push({ start, end });
        }
        return {
          starts_at: start,
          ends_at: end,
          signal_kind: sig.signalKind,
          redacted_label: sig.redactedLabel,
        };
      })
      .filter((win) => win.ends_at > win.starts_at);
    return {
      member_id: member.id,
      member_name: member.displayName,
      windows,
    };
  });

  mergedBusy.sort((a, b) => a.start - b.start);
  const union: Array<{ start: number; end: number }> = [];
  for (const interval of mergedBusy) {
    const last = union[union.length - 1];
    if (!last || interval.start > last.end) {
      union.push({ ...interval });
    } else {
      last.end = Math.max(last.end, interval.end);
    }
  }

  const commonFree: AvailabilityWindow[] = [];
  let cursor = options.fromMs;
  for (const busy of union) {
    if (busy.start > cursor) {
      commonFree.push({
        starts_at: cursor,
        ends_at: busy.start,
        label: formatTimeWindow(cursor, busy.start, options.timeZone),
      });
    }
    cursor = Math.max(cursor, busy.end);
  }
  if (cursor < options.toMs) {
    commonFree.push({
      starts_at: cursor,
      ends_at: options.toMs,
      label: formatTimeWindow(cursor, options.toMs, options.timeZone),
    });
  }

  return {
    from_ms: options.fromMs,
    to_ms: options.toMs,
    busy_by_member: busyByMember,
    common_free_windows: commonFree,
  };
}

/**
 * 冲突检测：检查成员的活跃 shared L2 信号是否与：
 * 1) 家庭中已打开的共同事项（群聊 ticket.scheduledAt）撞时间；或
 * 2) 伴侣的 shared 出行/忙碌信号撞时间。
 * 全程只使用脱敏信号标签，绝不拼入任何 L1 原始标题。
 */
export function detectConnectorConflicts(
  db: Writer,
  clock: Clock,
  options: {
    householdId: string;
    memberId: string;
    signalIds?: readonly string[];
    timeZone?: string;
  },
): ConnectorConflictRow[] {
  return db.transaction((tx) => {
    const groupConversation = findGroupConversation(tx, options.householdId);
    if (!groupConversation) {
      return [];
    }
    const members = listMembers(tx, options.householdId);
    if (members.length < 2) {
      return [];
    }
    const memberNames = new Map(members.map((m) => [m.id, m.displayName]));
    const ownerName = memberNames.get(options.memberId) ?? "成员";
    const partner = members.find((m) => m.id !== options.memberId);
    if (!partner) {
      return [];
    }
    const now = clock.wallMs();

    const mySignals = tx.select().from(connectorSignals).where(and(
      eq(connectorSignals.householdId, options.householdId),
      eq(connectorSignals.memberId, options.memberId),
      eq(connectorSignals.visibility, "shared"),
      isNull(connectorSignals.deletedAt),
      gte(connectorSignals.endsAt, now),
    )).all().filter((row) => !options.signalIds || options.signalIds.length === 0 || options.signalIds.includes(row.id));

    if (mySignals.length === 0) {
      return [];
    }

    const openGroupTickets = tx.select().from(tickets).where(and(
      eq(tickets.householdId, options.householdId),
      eq(tickets.conversationId, groupConversation.id),
      eq(tickets.status, "open"),
    )).all();

    const partnerSignals = tx.select().from(connectorSignals).where(and(
      eq(connectorSignals.householdId, options.householdId),
      eq(connectorSignals.memberId, partner.id),
      eq(connectorSignals.visibility, "shared"),
      isNull(connectorSignals.deletedAt),
      gte(connectorSignals.endsAt, now),
    )).all();

    const created: ConnectorConflictRow[] = [];

    for (const signal of mySignals) {
      if (signal.startsAt === null) {
        continue;
      }
      const sigStart = signal.startsAt;
      const sigEnd = signal.endsAt ?? (sigStart + 60 * 60 * 1000);
      const timeLabel = formatTimeWindow(sigStart, sigEnd, options.timeZone);

      // 1) 与共同群聊事项时间冲突
      for (const ticket of openGroupTickets) {
        if (ticket.dueAt === null) {
          continue;
        }
        const ticketStart = ticket.dueAt;
        const ticketEnd = ticketStart + 60 * 60 * 1000;
        if (sigStart < ticketEnd && ticketStart < sigEnd) {
          const conflictKey = `ticket:${ticket.id}:signal:${signal.id}:${sigStart}:${sigEnd}`;
          const existing = tx.select().from(connectorConflicts).where(and(
            eq(connectorConflicts.householdId, options.householdId),
            eq(connectorConflicts.conflictKey, conflictKey),
          )).get();
          if (existing) {
            continue;
          }
          const summary = `@${partner.displayName} ${ownerName}在 ${timeLabel} 有一段「${signal.redactedLabel}」，和共同安排「${ticket.goal}」撞时间了，要不要一起看下要不要改个时间？`;
          const row: ConnectorConflictRow = {
            id: uuidv7(clock),
            householdId: options.householdId,
            memberId: options.memberId,
            signalId: signal.id,
            conflictKey,
            conflictSummary: summary,
            targetConversationId: groupConversation.id,
            targetTicketId: ticket.id,
            status: "detected",
            publishedMessageId: null,
            createdAt: now,
            updatedAt: now,
          };
          tx.insert(connectorConflicts).values(row).run();
          created.push(row);
        }
      }

      // 2) 与伴侣 shared 信号（如出行/预约）重叠
      for (const pSig of partnerSignals) {
        if (pSig.startsAt === null || (signal.signalKind !== "travel" && pSig.signalKind !== "travel")) {
          continue;
        }
        const pStart = pSig.startsAt;
        const pEnd = pSig.endsAt ?? (pStart + 60 * 60 * 1000);
        if (sigStart < pEnd && pStart < sigEnd) {
          const pair = [signal.id, pSig.id].sort().join(":");
          const conflictKey = `signal_overlap:${pair}:${Math.max(sigStart, pStart)}`;
          const existing = tx.select().from(connectorConflicts).where(and(
            eq(connectorConflicts.householdId, options.householdId),
            eq(connectorConflicts.conflictKey, conflictKey),
          )).get();
          if (existing) {
            continue;
          }
          const summary = `@${partner.displayName} ${ownerName}在 ${timeLabel} 有「${signal.redactedLabel}」，和你同期的「${pSig.redactedLabel}」时间有重叠，需要一起对一下安排吗？`;
          const row: ConnectorConflictRow = {
            id: uuidv7(clock),
            householdId: options.householdId,
            memberId: options.memberId,
            signalId: signal.id,
            conflictKey,
            conflictSummary: summary,
            targetConversationId: groupConversation.id,
            targetTicketId: null,
            status: "detected",
            publishedMessageId: null,
            createdAt: now,
            updatedAt: now,
          };
          tx.insert(connectorConflicts).values(row).run();
          created.push(row);
        }
      }
    }
    return created;
  }, { behavior: "immediate" });
}

export function listPendingConnectorConflicts(db: Reader, householdId: string): ConnectorConflictRow[] {
  return db.select().from(connectorConflicts).where(and(
    eq(connectorConflicts.householdId, householdId),
    eq(connectorConflicts.status, "detected"),
  )).orderBy(asc(connectorConflicts.createdAt)).all();
}

export function markConnectorConflictNotified(
  db: Writer,
  clock: Clock,
  conflictId: string,
  publishedMessageId: string,
): void {
  db.transaction((tx) => {
    tx.update(connectorConflicts).set({
      status: "notified",
      publishedMessageId,
      updatedAt: clock.wallMs(),
    }).where(eq(connectorConflicts.id, conflictId)).run();
  }, { behavior: "immediate" });
}

export function createConnectorWriteProposal(
  db: Writer,
  clock: Clock,
  actor: Actor,
  input: {
    accountId: string;
    actionKind: ConnectorWriteActionKind;
    title: string;
    startsAt: number;
    endsAt: number;
    notes?: string;
    externalEventId?: string | null;
    conflictId?: string | null;
  },
): ConnectorWriteProposalRow {
  const title = input.title.trim();
  if (!title || title.length > 200 || input.endsAt <= input.startsAt) {
    throw new ConnectorError("invalid_request", "日程标题或时间范围无效");
  }
  return db.transaction((tx) => {
    requireOwnedHomeMember(tx, actor);
    const account = tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, input.accountId)).get();
    if (!account || account.householdId !== actor.householdId) {
      throw new ConnectorError("not_found");
    }
    if (account.memberId !== actor.memberId) {
      throw new ConnectorError("forbidden");
    }
    const now = clock.wallMs();
    const row: ConnectorWriteProposalRow = {
      id: uuidv7(clock),
      householdId: actor.householdId,
      memberId: actor.memberId,
      accountId: account.id,
      actionKind: input.actionKind,
      title,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      notes: (input.notes ?? "").slice(0, 1000),
      externalEventId: input.externalEventId ?? null,
      conflictId: input.conflictId ?? null,
      status: "awaiting_confirmation",
      appliedExternalId: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.insert(connectorWriteProposals).values(row).run();
    return row;
  }, { behavior: "immediate" });
}

export function listMemberWriteProposals(
  db: Reader,
  actor: Actor,
  status?: ConnectorWriteStatus,
): ConnectorWriteProposalRow[] {
  const predicate = status
    ? and(
      eq(connectorWriteProposals.householdId, actor.householdId),
      eq(connectorWriteProposals.memberId, actor.memberId),
      eq(connectorWriteProposals.status, status),
    )
    : and(
      eq(connectorWriteProposals.householdId, actor.householdId),
      eq(connectorWriteProposals.memberId, actor.memberId),
    );
  return db.select().from(connectorWriteProposals).where(predicate)
    .orderBy(desc(connectorWriteProposals.createdAt)).limit(20).all();
}

export function transitionWriteProposal(
  db: Writer,
  clock: Clock,
  actor: Actor,
  proposalId: string,
  action: "confirm" | "dismiss",
): ConnectorWriteProposalRow {
  return db.transaction((tx) => {
    requireOwnedHomeMember(tx, actor);
    const row = tx.select().from(connectorWriteProposals)
      .where(eq(connectorWriteProposals.id, proposalId)).get();
    if (!row || row.householdId !== actor.householdId) {
      throw new ConnectorError("not_found");
    }
    if (row.memberId !== actor.memberId) {
      throw new ConnectorError("forbidden");
    }
    if (row.status !== "awaiting_confirmation") {
      throw new ConnectorError("invalid_state");
    }
    const nextStatus: ConnectorWriteStatus = action === "confirm" ? "confirmed" : "dismissed";
    const now = clock.wallMs();
    tx.update(connectorWriteProposals).set({
      status: nextStatus,
      updatedAt: now,
    }).where(eq(connectorWriteProposals.id, proposalId)).run();
    return tx.select().from(connectorWriteProposals).where(eq(connectorWriteProposals.id, proposalId)).get()!;
  }, { behavior: "immediate" });
}

export function markWriteProposalApplied(
  db: Writer,
  clock: Clock,
  proposalId: string,
  appliedExternalId: string,
): ConnectorWriteProposalRow {
  return db.transaction((tx) => {
    const now = clock.wallMs();
    tx.update(connectorWriteProposals).set({
      status: "applied",
      appliedExternalId,
      updatedAt: now,
    }).where(eq(connectorWriteProposals.id, proposalId)).run();
    const row = tx.select().from(connectorWriteProposals).where(eq(connectorWriteProposals.id, proposalId)).get()!;
    if (row.conflictId) {
      tx.update(connectorConflicts).set({
        status: "resolved",
        updatedAt: now,
      }).where(eq(connectorConflicts.id, row.conflictId)).run();
    }
    return row;
  }, { behavior: "immediate" });
}

export function createMcpToolProposal(
  db: Writer,
  clock: Clock,
  actor: Actor,
  input: {
    accountId: string;
    toolName: string;
    argumentsObj: Record<string, unknown>;
    summary: string;
  },
): McpToolProposalRow {
  const toolName = input.toolName.trim();
  const summary = input.summary.trim();
  if (!toolName || toolName.length > 120 || !summary || summary.length > 240) {
    throw new ConnectorError("invalid_request", "外部写工具提案参数无效");
  }
  return db.transaction((tx) => {
    requireOwnedHomeMember(tx, actor);
    const account = tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, input.accountId)).get();
    if (!account || account.householdId !== actor.householdId) {
      throw new ConnectorError("not_found");
    }
    if (account.memberId !== actor.memberId) {
      throw new ConnectorError("forbidden");
    }
    const now = clock.wallMs();
    const row: McpToolProposalRow = {
      id: uuidv7(clock),
      householdId: actor.householdId,
      memberId: actor.memberId,
      accountId: account.id,
      toolName,
      argumentsJson: JSON.stringify(input.argumentsObj ?? {}),
      summary,
      status: "awaiting_confirmation",
      resultJson: null,
      errorText: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.insert(mcpToolProposals).values(row).run();
    return row;
  }, { behavior: "immediate" });
}

export function listMemberMcpToolProposals(
  db: Reader,
  actor: Actor,
  status?: McpToolProposalStatus,
): McpToolProposalRow[] {
  const predicate = status
    ? and(
      eq(mcpToolProposals.householdId, actor.householdId),
      eq(mcpToolProposals.memberId, actor.memberId),
      eq(mcpToolProposals.status, status),
    )
    : and(
      eq(mcpToolProposals.householdId, actor.householdId),
      eq(mcpToolProposals.memberId, actor.memberId),
    );
  return db.select().from(mcpToolProposals).where(predicate)
    .orderBy(desc(mcpToolProposals.createdAt)).limit(20).all();
}

export function transitionMcpToolProposal(
  db: Writer,
  clock: Clock,
  actor: Actor,
  proposalId: string,
  action: "confirm" | "dismiss",
): McpToolProposalRow {
  return db.transaction((tx) => {
    requireOwnedHomeMember(tx, actor);
    const row = tx.select().from(mcpToolProposals).where(eq(mcpToolProposals.id, proposalId)).get();
    if (!row || row.householdId !== actor.householdId) {
      throw new ConnectorError("not_found");
    }
    if (row.memberId !== actor.memberId) {
      throw new ConnectorError("forbidden");
    }
    if (row.status !== "awaiting_confirmation") {
      throw new ConnectorError("invalid_state");
    }
    const nextStatus: McpToolProposalStatus = action === "confirm" ? "confirmed" : "dismissed";
    tx.update(mcpToolProposals).set({
      status: nextStatus,
      updatedAt: clock.wallMs(),
    }).where(eq(mcpToolProposals.id, proposalId)).run();
    return tx.select().from(mcpToolProposals).where(eq(mcpToolProposals.id, proposalId)).get()!;
  }, { behavior: "immediate" });
}

export function settleMcpToolProposal(
  db: Writer,
  clock: Clock,
  proposalId: string,
  outcome: { ok: true; result: unknown } | { ok: false; errorText: string },
): McpToolProposalRow {
  return db.transaction((tx) => {
    const now = clock.wallMs();
    if (outcome.ok) {
      tx.update(mcpToolProposals).set({
        status: "applied",
        resultJson: JSON.stringify(outcome.result ?? null),
        errorText: null,
        updatedAt: now,
      }).where(eq(mcpToolProposals.id, proposalId)).run();
    } else {
      tx.update(mcpToolProposals).set({
        status: "failed",
        errorText: outcome.errorText.slice(0, 400),
        updatedAt: now,
      }).where(eq(mcpToolProposals.id, proposalId)).run();
    }
    return tx.select().from(mcpToolProposals).where(eq(mcpToolProposals.id, proposalId)).get()!;
  }, { behavior: "immediate" });
}
