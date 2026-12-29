import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { LinkedPlatformAuthorizationStore } from "../../../support/ucp-support/linked-platform-authorizations";
import { newRevocationAttemptId, type AgentGrantRevocations } from "./revocation";

/**
 * Ends every agent grant a User made up to `grantedBefore`, in all their
 * accounts, and returns how many. Each grant stops working here; what follows
 * from it in Payments and in Auth's webhooks is the revocation worker's, as for
 * any revocation that stopped part way. Running it again finds what is left.
 */
export async function endAgentGrantsOfUser(
  services: Readonly<{
    linkedPlatformAuthorizations: Pick<LinkedPlatformAuthorizationStore, "listActiveForUser" | "revokeAuthorization">;
    agentGrantRevocations: Pick<AgentGrantRevocations, "withMode" | "admit" | "advance">;
  }>,
  params: Readonly<{ userId: string; grantedBefore: string; context: EventStoreContext }>,
): Promise<number> {
  const grants = await services.linkedPlatformAuthorizations.listActiveForUser(params.userId, params.grantedBefore);
  for (const grant of grants) {
    const { account_id: accountId, authorization_id: grantId } = grant;
    await services.agentGrantRevocations.withMode(async (activated) => {
      if (!activated) {
        await services.linkedPlatformAuthorizations.revokeAuthorization({
          accountId,
          authorizationId: grantId,
          revokedAt: new Date().toISOString(),
        });
        return;
      }
      const context: EventStoreContext = {
        ...params.context,
        audit: { ...params.context.audit, forAccountId: accountId as EventStoreContext["audit"]["forAccountId"] },
      };
      const attemptId = newRevocationAttemptId();
      const state = await services.agentGrantRevocations.admit(
        {
          attemptId,
          tenantId: context.tenantId,
          accountId,
          grantId,
          userId: context.audit.performedByUserId,
          sessionId: attemptId,
          provenance: "session",
          reason: "account_consent_revoked",
          intent: "revoke",
          contractVersion: 1,
        },
        context,
      );
      if (state?.phase === "admitted") await services.agentGrantRevocations.advance(state, state.effectContext);
    });
  }
  return grants.length;
}
