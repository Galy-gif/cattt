import { z } from "zod";
import type { ModelClient } from "../llm/types.ts";
import { PEER_DELIVERY_QUEUE } from "../peer-behavior/index.ts";
import type { PeerBehaviorChannel } from "../peer-behavior/index.ts";
import type { HostContext } from "../runtime/index.ts";
import {
  admitBridgeDirectDelivery,
  expireBridgeProposals,
  findDirectConversation,
  findGroupConversation,
  listDueBridgeProposals,
  listUnassessedSharedDirectMessages,
  markBridgeProposalDispatched,
  markBridgeProposalDropped,
  prepareBridgeCandidate,
  publishPendingBridgeDirectDeliveries,
  recordBridgeProposal,
  reviewBridgeBeforeDispatch,
} from "../store/bridge.ts";
import { appendCatMessage } from "../store/conversations.ts";
import { publicationProof, requireSharedPublisher } from "../store/publication.ts";
import { assessBridge } from "./decision.ts";

const bridgeDirectPayload = z.strictObject({
  proposal_id: z.uuidv7(),
  source_member_id: z.uuid(),
  target_member_id: z.uuid(),
  text: z.string().trim().min(1).max(1000),
});

const bridgeGroupPayload = z.strictObject({
  proposal_id: z.uuidv7(),
  source_member_id: z.uuid(),
  text: z.string().trim().min(1).max(1000),
});

export class BridgeService {
  constructor(private readonly channel?: PeerBehaviorChannel) {
    if (channel) {
      channel.register("bridge_direct", {
        payload: bridgeDirectPayload,
        inspect(_db, { envelope, payload }) {
          if (envelope.source.kind !== "message" || envelope.idempotency_key !== `bridge_direct:${payload.proposal_id}`) {
            return "rejected";
          }
          return "ready";
        },
        admit: (tx, clock, { envelope, payload }) => admitBridgeDirectDelivery(tx, clock, {
          proposalId: payload.proposal_id,
          householdId: envelope.household_id,
          sourceMemberId: payload.source_member_id,
          sourceMessageId: envelope.source.id,
          sourceRevision: envelope.source.rev,
          targetMemberId: payload.target_member_id,
          targetHostId: envelope.target_host_id,
          text: payload.text,
        }),
      });
      channel.register("bridge_group", {
        payload: bridgeGroupPayload,
        inspect(_db, { envelope, payload }) {
          if (envelope.source.kind !== "message" || envelope.idempotency_key !== `bridge_group:${payload.proposal_id}`) {
            return "rejected";
          }
          return "ready";
        },
        admit: (tx, clock, { envelope, host, payload }) => {
          const group = findGroupConversation(tx, envelope.household_id);
          if (!group) {
            return { id: payload.proposal_id };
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

  /** 评估未处理的 shared 单聊原话，并投递已就绪的桥接提案。 */
  async runCycle(ctx: HostContext, signal: AbortSignal, model?: ModelClient): Promise<void> {
    const { db } = ctx.store;
    expireBridgeProposals(db, ctx.clock, ctx.householdId);

    const candidateIds = listUnassessedSharedDirectMessages(db, ctx.hostId, ctx.householdId);
    for (const messageId of candidateIds) {
      signal.throwIfAborted();
      const prepared = prepareBridgeCandidate(db, ctx.clock, ctx.hostId, ctx.householdId, messageId);
      if (!prepared) {
        continue;
      }
      const decision = await assessBridge(prepared.snapshot, model, signal);
      signal.throwIfAborted();
      recordBridgeProposal(db, ctx.clock, ctx.hostId, prepared, decision);
    }

    this.dispatchPending(ctx);
    publishPendingBridgeDirectDeliveries(db, ctx.clock, ctx.hostId, ctx.householdId);
  }

  dispatchPending(ctx: HostContext): void {
    const { db } = ctx.store;
    const due = listDueBridgeProposals(db, ctx.householdId);
    let wakePeer = false;
    for (const proposal of due) {
      db.transaction((tx) => {
        const review = reviewBridgeBeforeDispatch(tx, proposal);
        if (!review.ok) {
          markBridgeProposalDropped(tx, ctx.clock, proposal.id, review.reason);
          return;
        }
        if (proposal.route === "group") {
          const group = findGroupConversation(tx, proposal.householdId);
          if (!group) {
            markBridgeProposalDropped(tx, ctx.clock, proposal.id, "group_not_found");
            return;
          }
          const proof = publicationProof(tx, proposal.householdId);
          if (!proof || proof.holderHostId === ctx.hostId) {
            const msg = appendCatMessage(tx, ctx.clock, {
              hostId: ctx.hostId,
              conversationId: group.id,
              text: review.text,
              replyToMessageId: null,
              turnId: null,
              status: "complete",
              publicationEpoch: proof?.epoch ?? 1,
              visibility: "shared",
            });
            markBridgeProposalDispatched(tx, ctx.clock, proposal.id, msg.id);
          } else if (this.channel) {
            try {
              this.channel.stage(ctx, tx, {
                targetHostId: proof.holderHostId,
                idempotencyKey: `bridge_group:${proposal.id}`,
                kind: "bridge_group",
                source: { kind: "message", id: proposal.sourceMessageId, rev: proposal.sourceRevision },
                payload: {
                  proposal_id: proposal.id,
                  source_member_id: proposal.sourceMemberId,
                  text: review.text,
                },
              });
              markBridgeProposalDispatched(tx, ctx.clock, proposal.id, null);
              wakePeer = true;
            } catch {
              // 对端暂不可写，留待下次扫描重试
            }
          }
          return;
        }
        if (proposal.route === "partner_direct") {
          if (proposal.targetHostId === ctx.hostId) {
            const direct = findDirectConversation(tx, proposal.householdId, proposal.targetMemberId);
            if (!direct) {
              markBridgeProposalDropped(tx, ctx.clock, proposal.id, "target_conversation_not_found");
              return;
            }
            const msg = appendCatMessage(tx, ctx.clock, {
              hostId: ctx.hostId,
              conversationId: direct.id,
              text: review.text,
              replyToMessageId: null,
              turnId: null,
              status: "complete",
              visibility: "shared",
            });
            markBridgeProposalDispatched(tx, ctx.clock, proposal.id, msg.id);
          } else if (this.channel) {
            try {
              this.channel.stage(ctx, tx, {
                targetHostId: proposal.targetHostId,
                idempotencyKey: `bridge_direct:${proposal.id}`,
                kind: "bridge_direct",
                source: { kind: "message", id: proposal.sourceMessageId, rev: proposal.sourceRevision },
                payload: {
                  proposal_id: proposal.id,
                  source_member_id: proposal.sourceMemberId,
                  target_member_id: proposal.targetMemberId,
                  text: review.text,
                },
              });
              markBridgeProposalDispatched(tx, ctx.clock, proposal.id, null);
              wakePeer = true;
            } catch {
              // 对端暂不可写，留待下次扫描重试
            }
          }
        }
      }, { behavior: "immediate" });
    }
    if (wakePeer) {
      ctx.bus.publish("jobs:wake", { queue: PEER_DELIVERY_QUEUE });
    }
  }
}
