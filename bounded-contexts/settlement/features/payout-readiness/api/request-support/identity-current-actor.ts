import type { CurrentActorDisplay } from "@chase-sets/identity/server";
import { createForwardedAuthFetch, resolveRequestApiBaseUrl } from "@chase-sets/platform-runtime/http";

export async function resolveCurrentActorPrimaryEmail(request: Request) {
  try {
    const fetch = createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "identity" });
    const response = await fetch(`${resolveRequestApiBaseUrl(request, "/api/identity")}/current-actor-display`);
    if (!response.ok) {
      return null;
    }
    const { user } = (await response.json()) as CurrentActorDisplay;
    return user.primary_email?.trim() || null;
  } catch {
    return null;
  }
}
