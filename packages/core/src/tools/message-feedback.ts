import { z } from "zod";
import { spec } from "./spec";
import {
  feedbackMessage,
  completeMessageCorrection,
  messageCandidates,
} from "../notifications/feedback";
import { DomainError } from "../types";
const own = {
  roles: ["router"] as const,
  available: (ctx: import("./spec").Context) => ctx.view.scope === "dm",
};
export const messageFeedbackTools = [
  spec(
    "list_proactive_messages",
    "读取当前本人单聊最近的主动消息、待核实标记和更正结果；用于匹配用户直接回复或引用的消息，不把存疑原文当作事实。",
    z.strictObject({}),
    ({ db, view, run }) =>
      db.query(
        `SELECT DISTINCT m.id,m.content,m.reply_to_id,f.review_state,f.corrected_content FROM messages m JOIN notification_candidates c ON c.message_id=m.id AND c.member_id=? LEFT JOIN message_feedback f ON f.message_id=m.id AND f.member_id=? WHERE m.conversation_id=? ORDER BY m.created_at DESC LIMIT 20`,
        [view.viewerMemberId, view.viewerMemberId, run.conversationId ?? ""],
      ),
    own,
  ),
  spec(
    "feedback_proactive_message",
    "用户在聊天中说信息有误、这件事别提醒或这类消息少一些时调用。必须先取得真实消息ID；无法唯一匹配才追问。反馈完成只代表待核实，不代表已更正。",
    z.strictObject({
      messageId: z.string(),
      action: z.enum(["incorrect", "stop", "less"]),
    }),
    async ({ db, clock, view, run }, b) => {
      const result = feedbackMessage(
        db,
        clock,
        view.viewerMemberId,
        b.messageId,
        b.action,
      );
      await run.afterTicket?.();
      return result;
    },
    { ...own, effect: "internal_write" },
  ),
  spec(
    "correct_proactive_message",
    "仅按用户在当前聊天明确提供的正确内容更正非生活事项的主动消息。生活事项的标题/截止日期须调用correct_life_item，提醒时间须用update_life_item。先list_proactive_messages定位；不能仅根据猜测标记已更正。不会修改外部来源、共享事实或约定时间；旧的存疑来源仍保持暂停。",
    z.strictObject({
      messageId: z.string(),
      content: z.string().trim().min(1).max(3000),
    }),
    async ({ db, clock, view, run }, b) => {
      const cs = messageCandidates(db, view.viewerMemberId, b.messageId);
      if (cs.some((c) => c.source_kind === "life"))
        throw new DomainError("invalid");
      db.transaction(() =>
        completeMessageCorrection(
          db,
          clock,
          view.viewerMemberId,
          b.messageId,
          b.content,
          "user",
        ),
      );
      await run.afterTicket?.();
      return {
        ok: true,
        notice:
          "原消息已标记更正；相关存疑来源仍暂停主动提醒，未修改外部安排。",
      };
    },
    { ...own, effect: "internal_write" },
  ),
];
