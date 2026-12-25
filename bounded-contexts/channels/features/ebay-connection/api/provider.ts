import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";
import { ebayHosts, type EbayOAuthConfiguration } from "../domain/configuration";
import { EbayConnectionError, parseIdentity, parseTokenResponse, parseRefreshResponse } from "../domain/oauth";

export interface EbayOAuthProvider {
  exchange(code: string, signal: AbortSignal): Promise<ChannelOAuthTokenSet>;
  refresh(tokens: ChannelOAuthTokenSet, signal: AbortSignal): Promise<ChannelOAuthTokenSet>;
  identity(accessToken: string, signal: AbortSignal): Promise<string>;
  revoke(refreshToken: string, signal: AbortSignal): Promise<number>;
}
export async function readEbayProviderJson(
  response: Response,
  maximumBytes = 65536,
  // Callers that already matched an expected error status may read its bounded body.
  acceptErrorBody = false,
): Promise<unknown> {
  if ((!response.ok && !acceptErrorBody) || !response.body) throw new EbayConnectionError("provider-unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new EbayConnectionError("invalid-provider-response");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new EbayConnectionError("invalid-provider-response");
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    reader.releaseLock();
  }
}
export function createEbayOAuthProvider(
  config: EbayOAuthConfiguration,
  transport: typeof fetch = globalThis.fetch,
): EbayOAuthProvider {
  const basic = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
  const hosts = ebayHosts(config.environment);
  const tokenUrl = `${hosts.api}/identity/v1/oauth2/token`;
  async function request(url: string, init: RequestInit) {
    try {
      return await transport(url, { ...init, redirect: "error", cache: "no-store" });
    } catch {
      throw new EbayConnectionError("provider-unavailable");
    }
  }
  return {
    async refresh(tokens, signal) {
      if (tokens.refresh.kind !== "present") throw new EbayConnectionError("provider-unavailable");
      const response = await request(tokenUrl, {
        method: "POST",
        signal,
        headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh.token }),
      });
      // S1 establishes retained-token reuse, not any terminal refusal class.
      return parseRefreshResponse(await readEbayProviderJson(response), new Date().toISOString(), tokens);
    },
    async exchange(code, signal) {
      const response = await request(tokenUrl, {
        method: "POST",
        signal,
        headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: config.ruName }),
      });
      return parseTokenResponse(await readEbayProviderJson(response), new Date().toISOString());
    },
    async identity(accessToken, signal) {
      return parseIdentity(
        await readEbayProviderJson(
          await request(`${hosts.identity}/commerce/identity/v1/user/`, {
            signal,
            headers: { authorization: `Bearer ${accessToken}` },
          }),
        ),
      );
    },
    async revoke(refreshToken, signal) {
      const response = await request(`${tokenUrl}/revoke`, {
        method: "POST",
        signal,
        headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token" }),
      });
      await response.body?.cancel();
      return response.status;
    },
  };
}

/** Asks for the revocation, at most three times in 10 seconds. Returns the last HTTP status, or null without one. */
export async function sendRevocation(provider: EbayOAuthProvider, refreshToken: string): Promise<number | null> {
  const signal = AbortSignal.timeout(10000);
  let status: number | null = null;
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    try {
      status = await provider.revoke(refreshToken, signal);
    } catch {
      return null;
    }
    if (status !== 429 && status < 500) break;
  }
  return status;
}
export async function revokeCurrentGrant(provider: EbayOAuthProvider | null, refreshToken: string | null) {
  if (provider && refreshToken) await sendRevocation(provider, refreshToken);
  // S1's HTTP 200 did not disable refresh; no captured response proves remote revocation.
  return "unconfirmed" as const;
}
