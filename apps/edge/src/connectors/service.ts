import type { Hono } from "hono";
import { z } from "zod";
import {
  beginLifeConnection,
  connectLife,
  disconnectLife,
  lifeConnection,
  lifeOverview,
  lifeScope,
  ingestLifeDocuments,
  scheduleLifeSync,
  actOnLifeItem,
  setLifeCategories,
  lifeCategory,
  sealApiKey,
  withApiKey,
  setProactive,
  settings,
  extractLifeCandidates,
  LIFE_EXTRACTION_VERSION,
  type SqlDriver,
  type Clock,
  type Model,
  type LifeConnection,
  type LifeDocument,
} from "@cattt/core";
import type { Env } from "../env";
import {
  authorizationURL,
  configured,
  signConnectorState,
  verifyConnectorState,
  exchangeTokens,
  sha256Hex,
} from "./oauth";
import { ConnectorFailure, type Tokens } from "./http";
import { gmailSources, notionSources } from "./providers";
const credentialSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_at: z.number().optional(),
});
export class LifeConnectorService {
  private syncing = new Map<string, Promise<void>>();
  constructor(
    private db: SqlDriver,
    private clock: Clock,
    private env: Env,
    private objectId: string,
    private model: () => Model,
  ) {}
  private kek() {
    return Uint8Array.from(atob(this.env.CATTT_KEK_V1), (c) => c.charCodeAt(0));
  }
  overview(member: string) {
    return {
      ...lifeOverview(this.db, member),
      available: {
        gmail: configured(this.env, "gmail"),
        notion: configured(this.env, "notion"),
      },
    };
  }
  async begin(member: string, raw: unknown) {
    const input = connectLife.parse(raw);
    if (!configured(this.env, input.provider))
      throw new ConnectorFailure("not_configured");
    const c = beginLifeConnection(this.db, this.clock, member, input);
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const expires = this.clock.now() + 10 * 60000;
    const state = await signConnectorState(this.env, {
      objectId: this.objectId,
      member,
      connection: c.id,
      provider: c.provider,
      nonce: crypto.randomUUID(),
      expires,
    });
    const hash = await sha256Hex(state);
    const current = lifeConnection(this.db, member, c.id);
    if (current.generation !== c.generation || current.status !== "connecting")
      throw new ConnectorFailure("authorization_required");
    this.db.exec("DELETE FROM life_oauth WHERE expires_at<=?", [
      this.clock.now(),
    ]);
    this.db.exec("INSERT INTO life_oauth VALUES(?,?,?,?,?,?)", [
      hash,
      c.id,
      member,
      c.generation,
      expires,
      verifier,
    ]);
    return {
      url: await authorizationURL(this.env, c.provider, state, verifier),
    };
  }
  async complete(state: string, code: string) {
    const data = await verifyConnectorState(this.env, state);
    if (!data || data.objectId !== this.objectId)
      throw new ConnectorFailure("authorization_required");
    const hash = await sha256Hex(state);
    const saved = this.db.queryOne<{ generation: number; verifier: string }>(
      "DELETE FROM life_oauth WHERE state_hash=? AND connection_id=? AND member_id=? AND expires_at>? RETURNING generation,verifier",
      [hash, data.connection, data.member, this.clock.now()],
    );
    if (!saved) throw new ConnectorFailure("authorization_required");
    const snapshot = lifeConnection(this.db, data.member, data.connection);
    if (
      snapshot.generation !== saved.generation ||
      snapshot.provider !== data.provider ||
      snapshot.status !== "connecting"
    )
      throw new ConnectorFailure("authorization_required");
    try {
      const tokens = await exchangeTokens(this.env, snapshot.provider, {
        code,
        verifier: saved.verifier,
      });
      const sealed = await sealApiKey(this.kek(), JSON.stringify(tokens));
      const c = lifeConnection(this.db, data.member, data.connection);
      if (c.generation !== snapshot.generation || c.status !== "connecting")
        throw new ConnectorFailure("authorization_required");
      this.db.transaction(() => {
        this.db.exec(
          "UPDATE life_connections SET credentials_json=?,status='active',last_error=NULL,updated_at=? WHERE id=?",
          [JSON.stringify(sealed), this.clock.now(), c.id],
        );
        // Consent covers automatic own reminders; a newer explicit off setting wins.
        const preferences = this.db.queryOne<{ updated_at: number }>(
          "SELECT updated_at FROM member_settings WHERE member_id=?",
          [data.member],
        );
        if (!preferences || preferences.updated_at <= snapshot.updated_at)
          setProactive(this.db, this.clock.now(), data.member, true);
        scheduleLifeSync(this.db, c, this.clock.now());
      });
    } catch (error) {
      this.db.exec(
        "UPDATE life_connections SET status='error',last_error='authorization_required' WHERE id=? AND generation=? AND status='connecting'",
        [snapshot.id, snapshot.generation],
      );
      throw error;
    }
    return { ok: true };
  }
  sync(member: string, id: string): Promise<void> {
    lifeConnection(this.db, member, id);
    const prior = this.syncing.get(id);
    if (prior) return prior;
    const work = this.runSync(member, id).finally(() =>
      this.syncing.delete(id),
    );
    this.syncing.set(id, work);
    return work;
  }
  private async runSync(member: string, id: string) {
    const c = lifeConnection(this.db, member, id);
    if (!c.credentials_json || !["active", "error"].includes(c.status)) return;
    try {
      await withApiKey(
        this.kek(),
        JSON.parse(c.credentials_json),
        async (raw) => {
          let tokens: Tokens = credentialSchema.parse(JSON.parse(raw));
          const refresh = async () => {
            if (!tokens.refresh_token)
              throw new ConnectorFailure("authorization_required");
            tokens = await exchangeTokens(this.env, c.provider, {
              refresh: tokens.refresh_token,
            });
            const sealed = await sealApiKey(this.kek(), JSON.stringify(tokens));
            this.db.exec(
              "UPDATE life_connections SET credentials_json=? WHERE id=? AND generation=? AND status IN ('active','error')",
              [JSON.stringify(sealed), c.id, c.generation],
            );
          };
          if (tokens.expires_at && tokens.expires_at < this.clock.now() + 60000)
            await refresh();
          const scope = lifeScope.parse(JSON.parse(c.scope_json));
          const tz = settings(this.db, member)?.tz ?? "Asia/Shanghai";
          const fetchSources = () =>
            c.provider === "gmail"
              ? gmailSources(this.env, tokens.access_token, scope)
              : notionSources(this.env, tokens.access_token, scope, tz);
          let sources;
          try {
            sources = await fetchSources();
          } catch (e) {
            if (
              e instanceof ConnectorFailure &&
              e.code === "authorization_required" &&
              tokens.refresh_token
            ) {
              await refresh();
              sources = await fetchSources();
            } else throw e;
          }
          const docs: LifeDocument[] = [];
          for (const source of sources) {
            const current = lifeConnection(this.db, member, c.id);
            if (
              current.generation !== c.generation ||
              current.status === "disconnected"
            )
              return;
            const previous = this.db.queryOne<{
              id: string;
              version: string;
              body: string;
              extraction_version: number;
            }>(
              "SELECT * FROM life_documents WHERE connection_id=? AND external_id=?",
              [id, source.externalId],
            );
            let candidates = source.structured;
            if (
              !source.deleted &&
              !candidates &&
              previous?.extraction_version === LIFE_EXTRACTION_VERSION &&
              previous?.version === source.version &&
              previous.body === source.body
            ) {
              candidates = this.db
                .query<{
                  source_key: string;
                  title: string;
                  category: string;
                  due_at: number | null;
                  date_only: number;
                  status: string;
                  evidence: string;
                }>("SELECT * FROM life_items WHERE document_id=? AND source_state='available'", [previous.id])
                .map((i) => ({
                  key: i.source_key,
                  title: i.title,
                  category: lifeCategory.parse(i.category),
                  dueAt: i.due_at,
                  dateOnly: !!i.date_only,
                  status: z.enum(["open", "done", "cancelled"]).parse(i.status),
                  evidence: i.evidence,
                }));
            }
            candidates ??=
              source.deleted || !source.body.trim()
                ? []
                : await extractLifeCandidates(
                    this.model(),
                    source.body,
                    tz,
                    AbortSignal.timeout(45000),
                  );
            docs.push({ ...source, candidates, extractionVersion: LIFE_EXTRACTION_VERSION });
          }
          // Only a fully successful bounded snapshot can remove missing sources. Failed or truncated fetches never erase state.
          for (const old of this.db.query<{
            external_id: string;
            url: string;
            version: string;
          }>(
            "SELECT external_id,url,version FROM life_documents WHERE connection_id=?",
            [id],
          )) {
            if (!sources.some((s) => s.externalId === old.external_id))
              docs.push({
                externalId: old.external_id,
                title: "",
                body: "",
                url: old.url,
                version: "removed",
                deleted: true,
                candidates: [],
                extractionVersion: LIFE_EXTRACTION_VERSION,
              });
          }
          // Delete the transport-only `structured` field before strict core validation.
          ingestLifeDocuments(
            this.db,
            this.clock,
            c,
            docs.map(
              ({
                externalId,
                title,
                body,
                url,
                version,
                deleted,
                candidates,
                extractionVersion,
              }) => ({
                externalId,
                title,
                body,
                url,
                version,
                deleted,
                candidates,
                extractionVersion,
              }),
            ),
          );
        },
      );
    } catch (error) {
      const code =
        error instanceof ConnectorFailure ? error.code : "sync_failed";
      this.db.exec(
        "UPDATE life_connections SET status='error',last_error=?,updated_at=? WHERE id=? AND generation=? AND status IN ('active','error')",
        [code, this.clock.now(), id, c.generation],
      );
    } finally {
      const current = this.db.queryOne<LifeConnection>(
        "SELECT * FROM life_connections WHERE id=?",
        [id],
      );
      if (
        current &&
        current.generation === c.generation &&
        current.credentials_json &&
        current.status !== "disconnected"
      )
        scheduleLifeSync(
          this.db,
          current,
          this.clock.now(),
          this.clock.now() + (current.status === "error" ? 30 : 15) * 60000,
        );
    }
  }
}
export function mountLifeRoutes(
  app: Hono<{ Variables: { member: string } }>,
  service: LifeConnectorService,
  db: SqlDriver,
  clock: Clock,
  changed: (member: string) => Promise<void>,
) {
  app.get("/life", (c) => c.json(service.overview(c.var.member)));
  app.post("/life/connect", async (c) => {
    try {
      return c.json(await service.begin(c.var.member, await c.req.json()));
    } catch (e) {
      if (e instanceof ConnectorFailure)
        return c.json(
          { error: e.code === "not_configured" ? "unavailable" : "invalid" },
          503,
        );
      throw e;
    }
  });
  app.post("/life/connections/:id/sync", async (c) => {
    await service.sync(c.var.member, c.req.param("id"));
    await changed(c.var.member);
    return c.json(service.overview(c.var.member));
  });
  app.post("/life/connections/:id/disconnect", async (c) => {
    disconnectLife(db, clock, c.var.member, c.req.param("id"));
    await changed(c.var.member);
    return c.json({ ok: true });
  });
  app.put("/life/connections/:id/categories", async (c) => {
    const b = z
      .strictObject({ categories: z.array(lifeCategory).max(4) })
      .parse(await c.req.json());
    setLifeCategories(db, clock, c.var.member, c.req.param("id"), b.categories);
    await changed(c.var.member);
    return c.json({ ok: true });
  });
  app.post("/life/items/:id/respond", async (c) => {
    actOnLifeItem(
      db,
      clock,
      c.var.member,
      c.req.param("id"),
      await c.req.json(),
    );
    await changed(c.var.member);
    return c.json({ ok: true });
  });
}
