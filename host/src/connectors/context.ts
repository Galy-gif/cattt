import type { StoreDb } from "../store/index.ts";
import { listOwnerRawItems, listVisibleConnectorSignals } from "../store/connectors.ts";
import { formatTimeWindow } from "./redaction.ts";

type Reader = Pick<StoreDb, "select">;

const LOOKBACK_MS = 12 * 60 * 60 * 1000;
const LOOKAHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 为聊天上下文按受众装配连接器资料：
 * - 0 连接器或无近期条目时返回空串，对现有聊天零开销、零影响；
 * - 单聊：本人 L1 原始日程/订单（仅本人可见）+ 伴侣已开放的 L2 脱敏信号（零原始标题）；
 * - 群聊：只注入双方已开放的 L2 脱敏信号，绝不注入任何 L1 原始项或 private 信号。
 */
export function renderConnectorContext(
  db: Reader,
  options: {
    householdId: string;
    audienceMemberIds: readonly string[];
    memberNames: ReadonlyMap<string, string>;
    nowMs: number;
    timeZone?: string;
  },
): string {
  const fromMs = options.nowMs - LOOKBACK_MS;
  const toMs = options.nowMs + LOOKAHEAD_MS;
  const singleOwner = options.audienceMemberIds.length === 1 ? options.audienceMemberIds[0] : undefined;

  const sections: string[] = [];

  if (singleOwner) {
    const rawItems = listOwnerRawItems(db, {
      householdId: options.householdId,
      ownerMemberId: singleOwner,
      fromMs,
      toMs,
      limit: 8,
    });
    if (rawItems.length > 0) {
      const lines = rawItems.map((item) => {
        const when = formatTimeWindow(item.startAt, item.endAt, options.timeZone);
        return `- [${item.itemKind}] ${when}：${item.title}`;
      });
      sections.push(`## 本人已授权的近期日程与结构化邮件（仅本人单聊可见，不可向伴侣透露原文细节）\n${lines.join("\n")}`);
    }
  }

  const signals = listVisibleConnectorSignals(db, {
    householdId: options.householdId,
    audienceMemberIds: options.audienceMemberIds,
    fromMs,
    toMs,
    limit: 12,
  });

  // 单聊里只展示伴侣的 shared L2 信号（本人已有 L1）；群聊里展示双方全部 shared L2 信号
  const sharedSignals = singleOwner
    ? signals.filter((sig) => sig.memberId !== singleOwner && sig.visibility === "shared")
    : signals.filter((sig) => sig.visibility === "shared");

  if (sharedSignals.length > 0) {
    const lines = sharedSignals.map((sig) => {
      const name = options.memberNames.get(sig.memberId) ?? "成员";
      const when = formatTimeWindow(sig.startsAt, sig.endsAt, options.timeZone);
      return `- ${name}｜${when}｜${sig.redactedLabel}`;
    });
    const heading = singleOwner
      ? "## 伴侣已开放的脱敏忙闲与行程（仅脱敏状态，不含原始会议或邮件内容）"
      : "## 双方已开放的脱敏忙闲与行程（仅脱敏状态）";
    sections.push(`${heading}\n${lines.join("\n")}`);
  }

  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}
