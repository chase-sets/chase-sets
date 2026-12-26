import {
  createForwardedAuthFetch,
  createPlatformInternalAuthHeaders,
  resolvePlatformInternalAuthSecret,
  resolveRequestApiBaseUrl,
} from "@chase-sets/platform-runtime/http";

/** Auth's refusal as the caller reads it: the status, and the body with its code. */
class AuthApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(`API error ${status}`);
  }
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new AuthApiError(response.status, await response.json().catch(() => null));
  }
  return (await response.json()) as T;
}

/**
 * A guest checkout's own contact, which Auth reads and saves only for a host with the platform's internal
 * capability. The guest's cookie and address go with each call.
 */
export function createInternalAuthRequestApiClient(request: Request) {
  const internalAuthSecret = resolvePlatformInternalAuthSecret({ requireExplicitInProduction: true });
  const baseUrl = resolveRequestApiBaseUrl(request, "/api/auth", { requireInternalApiOrigin: true });
  const fetch = createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "auth" });
  const contactUrl = `${baseUrl}/guest-checkout/contact`;

  return {
    async getGuestCheckoutContact<T>(): Promise<T> {
      return readJson<T>(
        await fetch(contactUrl, { headers: createPlatformInternalAuthHeaders(undefined, internalAuthSecret) }),
      );
    },
    async bindGuestCheckoutContact<T>(body: Readonly<{ email: string; displayName: string }>): Promise<T> {
      const headers = new Headers(createPlatformInternalAuthHeaders(undefined, internalAuthSecret));
      headers.set("Content-Type", "application/json");
      return readJson<T>(await fetch(contactUrl, { method: "POST", headers, body: JSON.stringify(body) }));
    },
  };
}
