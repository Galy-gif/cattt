import { Hono } from "hono";
import { z } from "zod";
import { requireActor } from "../identity/middleware.ts";
import type { IdentityEnv } from "../identity/middleware.ts";
import type { HostContext } from "../runtime/index.ts";
import {
  BridgeError,
  bridgeProposalDto,
  expireBridgeProposals,
  listMemberBridgeProposals,
  respondBridgeProposal,
} from "../store/bridge.ts";
import type { BridgeService } from "./index.ts";

const respondSchema = z.strictObject({
  action: z.enum(["confirm", "dismiss"]),
});

export function bridgeRoutes(ctx: HostContext, service?: BridgeService) {
  const app = new Hono<IdentityEnv>();
  const auth = requireActor(ctx);
  const { db } = ctx.store;

  app.onError((error, c) => {
    if (error instanceof BridgeError) {
      return c.json({ error: { code: error.code } }, error.status);
    }
    throw error;
  });

  app.get("/bridge/proposals", auth, (c) => {
    const actor = c.get("actor");
    expireBridgeProposals(db, ctx.clock, actor.householdId);
    const proposals = listMemberBridgeProposals(db, actor).map(bridgeProposalDto);
    return c.json({ proposals });
  });

  app.post("/bridge/proposals/:id/respond", auth, async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = respondSchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const proposal = respondBridgeProposal(db, ctx.clock, c.get("actor"), id.data, body.data.action);
    if (proposal.state === "pending") {
      if (service) {
        service.dispatchPending(ctx);
      }
      ctx.bus.publish("bridge:wake", { proposalId: proposal.id });
    }
    return c.json({ proposal: bridgeProposalDto(proposal) });
  });

  return app;
}
