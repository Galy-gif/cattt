import { z } from "zod";
import type { ModelClient } from "../llm/types.ts";
import type { BridgeCategory, BridgeConfirmationMode, BridgeRoute } from "../store/schema/bridge.ts";

export interface BridgeDecision {
  route: BridgeRoute;
  category: BridgeCategory;
  confirmationMode: BridgeConfirmationMode;
  draftSummary: string;
  reason: string;
  targetTicketId?: string | null;
}

export interface BridgeCandidateSnapshot {
  messageId: string;
  text: string;
  authorName: string;
  partnerName: string;
  recentLines: string[];
  openSharedTickets: { id: string; goal: string }[];
  canLightAsk: boolean;
}

const modelDecisionSchema = z.strictObject({
  route: z.enum(["group", "partner_direct", "silent"]),
  category: z.enum(["shared_plan", "schedule_conflict", "emotional_care", "interest_spark", "status_heads_up"]),
  confirmation: z.enum(["none", "light_ask"]).default("none"),
  draft_summary: z.string().trim().max(160),
  reason: z.string().trim().min(1).max(160),
  target_ticket_id: z.string().nullable().optional(),
});

const EXPLICIT_GROUP = /(?:在群里|发到我们仨|在我们仨|去群里|群里)(?:帮我)?(?:跟|和|对|问问|问下|告诉|说|提)/u;
const EXPLICIT_DIRECT = /(?:悄悄|私下|偷偷|单独)(?:帮我)?(?:告诉|跟|和|对|说给)(?:TA|他|她|对方)?/iu;
const CONFLICT_WORDS = /(?:冲突|撞车|改期|临时加了个?会|要加班.*晚饭|来不及赴约|推迟到)/u;
const SHARED_PLAN_WORDS = /(?:旅游|旅行|周末|去哪玩|去哪里|约饭|一起吃|规划|行程|订机票|订酒店|机票|酒店|搬家|看展|纪念日|买家具|共同账单|分摊|一起去)/u;
const EMOTIONAL_WORDS = /(?:心情不好|难过|委屈|好累|压力好大|压力很大|崩溃|不开心|失落|很焦虑|很消耗|被老板骂|好丧|心情很差|心态崩了)/u;
const AMBIGUOUS_EMOTION = /(?:该不该(?:告诉|跟|让|说)|有点纠结|别让(?:TA|他|她)太担心|犹豫(?:要不要|该不该))/iu;
const INTEREST_WORDS = /(?:最近好想买|种草了|一直想看|超想去|好想入手|好喜欢那款)/u;
const STATUS_WORDS = /(?:今晚加班|晚点回|先睡不用等|别等我吃饭|估计很晚回)/u;

function cleanSummary(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
}

/** 显式口头路由指令永远优先于自动判断。 */
export function explicitBridgeOverride(text: string): BridgeDecision | undefined {
  const normalized = text.normalize("NFKC").trim();
  if (EXPLICIT_GROUP.test(normalized)) {
    return {
      route: "group",
      category: CONFLICT_WORDS.test(normalized) ? "schedule_conflict" : "shared_plan",
      confirmationMode: "none",
      draftSummary: cleanSummary(normalized),
      reason: "explicit_group_request",
    };
  }
  if (EXPLICIT_DIRECT.test(normalized)) {
    return {
      route: "partner_direct",
      category: EMOTIONAL_WORDS.test(normalized) ? "emotional_care" : "status_heads_up",
      confirmationMode: "none",
      draftSummary: cleanSummary(normalized),
      reason: "explicit_direct_request",
    };
  }
  return undefined;
}

/** 确定性启发式分类器，用于离线/Mock 模式及模型不可用时的稳定降级。 */
export function heuristicBridgeDecision(snapshot: BridgeCandidateSnapshot): BridgeDecision {
  const text = snapshot.text.normalize("NFKC").trim();
  const override = explicitBridgeOverride(text);
  if (override) {
    return override;
  }
  if (CONFLICT_WORDS.test(text)) {
    return {
      route: "group",
      category: "schedule_conflict",
      confirmationMode: "none",
      draftSummary: cleanSummary(text),
      reason: "heuristic_schedule_conflict",
      targetTicketId: snapshot.openSharedTickets[0]?.id ?? null,
    };
  }
  if (SHARED_PLAN_WORDS.test(text)) {
    return {
      route: "group",
      category: "shared_plan",
      confirmationMode: "none",
      draftSummary: cleanSummary(text),
      reason: "heuristic_shared_plan",
      targetTicketId: snapshot.openSharedTickets[0]?.id ?? null,
    };
  }
  if (EMOTIONAL_WORDS.test(text)) {
    const ambiguous = AMBIGUOUS_EMOTION.test(text);
    return {
      route: "partner_direct",
      category: "emotional_care",
      confirmationMode: ambiguous ? "light_ask" : "none",
      draftSummary: "今天状态有些低落消耗，晚点见面时可以多给一点安静和照顾。",
      reason: ambiguous ? "heuristic_ambiguous_emotional_care" : "heuristic_emotional_care",
    };
  }
  if (INTEREST_WORDS.test(text)) {
    return {
      route: "partner_direct",
      category: "interest_spark",
      confirmationMode: "none",
      draftSummary: cleanSummary(text),
      reason: "heuristic_interest_spark",
    };
  }
  if (STATUS_WORDS.test(text)) {
    return {
      route: "partner_direct",
      category: "status_heads_up",
      confirmationMode: "none",
      draftSummary: cleanSummary(text),
      reason: "heuristic_status_heads_up",
    };
  }
  return {
    route: "silent",
    category: "status_heads_up",
    confirmationMode: "none",
    draftSummary: "",
    reason: "heuristic_silent",
  };
}

/** 确定性代码复核硬门：防止模型把私人情绪错发群聊，或把共同规划藏进私聊。 */
export function enforceBridgePolicy(
  decision: BridgeDecision,
  snapshot: BridgeCandidateSnapshot,
): BridgeDecision {
  if (decision.route === "silent") {
    return { ...decision, confirmationMode: "none", draftSummary: "" };
  }
  const validTickets = new Set(snapshot.openSharedTickets.map(({ id }) => id));
  const targetTicketId = decision.targetTicketId && validTickets.has(decision.targetTicketId)
    ? decision.targetTicketId
    : null;
  if (decision.category === "shared_plan" || decision.category === "schedule_conflict") {
    return {
      ...decision,
      route: "group",
      confirmationMode: "none",
      targetTicketId,
      draftSummary: cleanSummary(decision.draftSummary || snapshot.text),
    };
  }
  if (decision.category === "emotional_care" || decision.category === "interest_spark") {
    return {
      ...decision,
      route: "partner_direct",
      confirmationMode: decision.category === "emotional_care" && decision.confirmationMode === "light_ask"
        ? "light_ask"
        : "none",
      targetTicketId: null,
      draftSummary: cleanSummary(decision.draftSummary || "今天状态有点消耗，晚点多关心一下。"),
    };
  }
  return {
    ...decision,
    targetTicketId,
    draftSummary: cleanSummary(decision.draftSummary || snapshot.text),
  };
}

const BRIDGE_SYSTEM = [
  "你是团子的双人桥接路由器。输入是用户已主动设为「可互通（shared）」的单聊原话。",
  "请输出严格 JSON，决定团子应该：",
  "1. route = 'group'（发「我们仨」群聊并 @伴侣）：仅用于需要两人协商、拍板或共同参与的事（旅游规划、约饭、日程冲突、共同采购/账单）。category 选 shared_plan 或 schedule_conflict。",
  "2. route = 'partner_direct'（私发伴侣单聊）：仅用于发在群里会尴尬或剧透的单向关照（情绪低落/压力大、礼物或兴趣线索、晚归状态知会）。category 选 emotional_care、interest_spark 或 status_heads_up。draft_summary 必须脱敏克制，不搬运敏感工作细节。",
  "3. route = 'silent'：普通闲聊或当下无需主动打扰伴侣的信息。",
  "confirmation 默认 'none'；仅当 emotional_care 边界模糊不确定用户是否想让伴侣知道时才设 'light_ask'。",
  "输出字段：route, category, confirmation, draft_summary, reason, target_ticket_id。",
].join("\n");

export async function assessBridge(
  snapshot: BridgeCandidateSnapshot,
  model?: ModelClient,
  signal?: AbortSignal,
): Promise<BridgeDecision> {
  const override = explicitBridgeOverride(snapshot.text);
  if (override) {
    return enforceBridgePolicy(override, snapshot);
  }
  const candidate = heuristicBridgeDecision(snapshot);
  // 零成本前置筛查：无共同规划、日程冲突、情绪关照或线索信号时，不消耗云端路由模型调用。
  if (candidate.route === "silent") {
    return candidate;
  }
  if (!model || model.provider === "mock" || model.provider === "echo") {
    return enforceBridgePolicy(candidate, snapshot);
  }
  try {
    let raw = "";
    for await (const event of model.stream({
      system: BRIDGE_SYSTEM,
      messages: [{ role: "user", content: JSON.stringify(snapshot) }],
      maxOutputTokens: 256,
      extraBody: { temperature: 0, response_format: { type: "json_object" } },
      signal,
    }, signal)) {
      if (event.type === "text-delta") {
        raw += event.delta;
      }
    }
    const parsed = modelDecisionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return enforceBridgePolicy(heuristicBridgeDecision(snapshot), snapshot);
    }
    return enforceBridgePolicy({
      route: parsed.data.route,
      category: parsed.data.category,
      confirmationMode: parsed.data.confirmation,
      draftSummary: parsed.data.draft_summary,
      reason: parsed.data.reason,
      targetTicketId: parsed.data.target_ticket_id ?? null,
    }, snapshot);
  } catch {
    return enforceBridgePolicy(heuristicBridgeDecision(snapshot), snapshot);
  }
}
