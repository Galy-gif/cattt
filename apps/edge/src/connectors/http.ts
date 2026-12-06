import { z } from "zod";
import type { Env } from "../env";
export class ConnectorFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function connectorFetch(env: Env) {
  return env.CONNECTOR_TRANSPORT?.fetch.bind(env.CONNECTOR_TRANSPORT) ?? fetch;
}
export async function connectorJSON(
  env: Env,
  url: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await connectorFetch(env)(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ConnectorFailure(
      response.status === 401 || response.status === 403
        ? "authorization_required"
        : response.status === 404
          ? "source_unavailable"
          : response.status === 429
            ? "rate_limited"
            : "source_unavailable",
    );
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ConnectorFailure("invalid_source");
  const decoder = new TextDecoder();
  let text = "",
    bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024)
        throw new ConnectorFailure("scope_too_large");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally {
    await reader.cancel();
  }
}
export const tokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
});
export type Tokens = z.infer<typeof tokensSchema> & { expires_at?: number };
