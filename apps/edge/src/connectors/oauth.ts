import { z } from "zod";
import type { Env } from "../env";
import { base64url, decodeBase64Url, sha256Hex } from "../auth/jwt";
import {
  ConnectorFailure,
  connectorJSON,
  tokensSchema,
  type Tokens,
} from "./http";
const stateSchema = z.strictObject({
  objectId: z.string().length(64),
  member: z.string().max(128),
  connection: z.string(),
  provider: z.enum(["gmail", "notion"]),
  nonce: z.string(),
  expires: z.number(),
});
export type OAuthState = z.infer<typeof stateSchema>;
const encoder = new TextEncoder();
async function key(env: Env) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(env.JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function signConnectorState(env: Env, data: OAuthState) {
  const body = base64url(
    encoder.encode(JSON.stringify(stateSchema.parse(data))),
  );
  return (
    body +
    "." +
    base64url(
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          await key(env),
          encoder.encode("life-oauth:" + body),
        ),
      ),
    )
  );
}
export async function verifyConnectorState(
  env: Env,
  state: string,
): Promise<OAuthState | null> {
  try {
    if (state.length > 2000) return null;
    const parts = state.split(".");
    if (parts.length !== 2) return null;
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        await key(env),
        decodeBase64Url(parts[1]!),
        encoder.encode("life-oauth:" + parts[0]),
      ))
    )
      return null;
    const data = stateSchema.parse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]!))),
    );
    return data.expires > Date.now() && data.expires <= Date.now() + 11 * 60000
      ? data
      : null;
  } catch {
    return null;
  }
}
export function configured(env: Env, provider: "notion" | "gmail") {
  return !!(
    env.CONNECTOR_PUBLIC_URL &&
    (provider === "gmail"
      ? env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET
      : env.NOTION_CLIENT_ID && env.NOTION_CLIENT_SECRET)
  );
}
export function redirectURI(env: Env) {
  const base = new URL(env.CONNECTOR_PUBLIC_URL ?? "https://invalid.invalid");
  if (
    base.protocol !== "https:" &&
    !(
      env.TEST_EMAIL_LOGIN === "1" &&
      ["localhost", "127.0.0.1"].includes(base.hostname)
    )
  )
    throw new ConnectorFailure("not_configured");
  return new URL("/connectors/callback", base).href;
}
export async function authorizationURL(
  env: Env,
  provider: "notion" | "gmail",
  state: string,
  verifier: string,
) {
  if (!configured(env, provider)) throw new ConnectorFailure("not_configured");
  const url = new URL(
    provider === "gmail"
      ? "https://accounts.google.com/o/oauth2/v2/auth"
      : "https://api.notion.com/v1/oauth/authorize",
  );
  url.searchParams.set(
    "client_id",
    provider === "gmail" ? env.GMAIL_CLIENT_ID! : env.NOTION_CLIENT_ID!,
  );
  url.searchParams.set("redirect_uri", redirectURI(env));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  if (provider === "gmail") {
    url.searchParams.set(
      "scope",
      "https://www.googleapis.com/auth/gmail.readonly",
    );
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set(
      "code_challenge",
      base64url(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", encoder.encode(verifier)),
        ),
      ),
    );
    url.searchParams.set("code_challenge_method", "S256");
  } else url.searchParams.set("owner", "user");
  return url.href;
}
export async function exchangeTokens(
  env: Env,
  provider: "notion" | "gmail",
  values: { code: string; verifier: string } | { refresh: string },
): Promise<Tokens> {
  const grant: Record<string, string> =
    "code" in values
      ? {
          grant_type: "authorization_code",
          code: values.code,
          redirect_uri: redirectURI(env),
        }
      : { grant_type: "refresh_token", refresh_token: values.refresh };
  const raw =
    provider === "gmail"
      ? await connectorJSON(env, "https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            ...grant,
            client_id: env.GMAIL_CLIENT_ID!,
            client_secret: env.GMAIL_CLIENT_SECRET!,
            ...("code" in values ? { code_verifier: values.verifier } : {}),
          }).toString(),
        })
      : await connectorJSON(env, "https://api.notion.com/v1/oauth/token", {
          method: "POST",
          headers: {
            authorization:
              "Basic " +
              btoa(env.NOTION_CLIENT_ID + ":" + env.NOTION_CLIENT_SECRET),
            "content-type": "application/json",
          },
          body: JSON.stringify(grant),
        });
  const token = tokensSchema.parse(raw);
  if (
    provider === "gmail" &&
    "code" in values &&
    (!token.refresh_token ||
      !token.scope
        ?.split(" ")
        .includes("https://www.googleapis.com/auth/gmail.readonly"))
  )
    throw new ConnectorFailure("authorization_required");
  return {
    ...token,
    refresh_token:
      token.refresh_token ?? ("refresh" in values ? values.refresh : undefined),
    ...(token.expires_in
      ? { expires_at: Date.now() + token.expires_in * 1000 }
      : {}),
  };
}
export { sha256Hex };
