import { Hono } from "hono";
import { z } from "zod";
import { requireActor } from "../identity/middleware.ts";
import type { IdentityEnv } from "../identity/middleware.ts";
import type { HostContext } from "../runtime/index.ts";
import { messageDto } from "../store/conversations.ts";
import {
  readVisibilityPreference,
  setDiaryVisibility,
  setMemoryVisibility,
  setMessageVisibility,
  setVisibilityPreference,
  VisibilityError,
} from "../store/visibility.ts";

const visibilitySchema = z.strictObject({
  visibility: z.enum(["private", "shared"]),
});

const preferenceSchema = z.strictObject({
  default_direct_visibility: z.enum(["private", "shared"]),
});

export function visibilityRoutes(ctx: HostContext) {
  const app = new Hono<IdentityEnv>();
  const auth = requireActor(ctx);
  const { db } = ctx.store;

  app.onError((error, c) => {
    if (error instanceof VisibilityError) {
      return c.json({ error: { code: error.code } }, error.status);
    }
    throw error;
  });

  app.get("/visibility-preferences", auth, (c) => {
    const pref = readVisibilityPreference(db, c.get("actor").memberId);
    return c.json({
      default_direct_visibility: pref.defaultDirectVisibility,
      revision: pref.revision,
      updated_at: pref.updatedAt,
    });
  });

  app.patch("/visibility-preferences", auth, async (c) => {
    const body = preferenceSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const pref = setVisibilityPreference(db, ctx.clock, c.get("actor"), body.data.default_direct_visibility);
    return c.json({
      default_direct_visibility: pref.defaultDirectVisibility,
      revision: pref.revision,
      updated_at: pref.updatedAt,
    });
  });

  app.patch("/messages/:id/visibility", auth, async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = visibilitySchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const { message, changed } = setMessageVisibility(db, ctx.clock, c.get("actor"), id.data, body.data.visibility);
    if (changed && message.visibility === "shared") {
      ctx.bus.publish("bridge:wake", { sourceMessageId: message.id });
    }
    return c.json({ message: messageDto(message) });
  });

  app.patch("/memories/:id/visibility", auth, async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = visibilitySchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const { memory } = setMemoryVisibility(db, ctx.clock, c.get("actor"), id.data, body.data.visibility);
    return c.json({
      memory: {
        id: memory.id,
        revision: memory.rev,
        visibility: memory.visibility,
        sharing_tier: memory.sharingTier,
        updated_at: memory.updatedAt,
      },
    });
  });

  app.patch("/diary/:id/visibility", auth, async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = visibilitySchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: { code: "invalid_request" } }, 400);
    }
    const { diary } = setDiaryVisibility(db, ctx.clock, c.get("actor"), id.data, body.data.visibility);
    return c.json({
      entry: {
        id: diary.id,
        revision: diary.rev,
        visibility: diary.visibility,
        updated_at: diary.updatedAt,
      },
    });
  });

  return app;
}
