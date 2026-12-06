import { z } from "zod";
import { sha256Hex } from "./jwt";

// 管理员核对本人后签发的短期试用邀请；不提供公开邮箱注册接口。
const grantsSchema = z.array(z.strictObject({
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  email: z.email().max(320),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
})).max(2);

export async function consumeTrialGrant(
  db: D1Database,
  configuration: string | undefined,
  token: string,
  now = Date.now(),
): Promise<string | null> {
  if (!configuration || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) return null;
  let grants: z.infer<typeof grantsSchema>;
  try {
    grants = grantsSchema.parse(JSON.parse(configuration));
  } catch {
    return null;
  }
  const hash = await sha256Hex(token);
  const grant = grants.find(g => g.tokenHash === hash &&
    g.issuedAt <= now && g.expiresAt > now &&
    g.expiresAt - g.issuedAt <= 30 * 60_000 && g.expiresAt > g.issuedAt);
  if (!grant) return null;
  const result = await db.prepare(
    "INSERT OR IGNORE INTO auth_nonces(nonce_hash,expires_at,used_at) VALUES(?,?,?) RETURNING nonce_hash",
  ).bind("trial:" + hash, grant.expiresAt, now).all();
  return result.results.length ? grant.email.toLowerCase() : null;
}
