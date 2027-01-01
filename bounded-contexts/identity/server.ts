export type { IdentityHostPorts, IdentityServices } from "./support/runtime-support/services";
export {
  readIdentityMountedAgentAuthorizations,
  type UcpOAuthAgentGrantRevocations,
  type UcpOAuthLinkedPlatformAuthorizations,
} from "./support/runtime-support/mounted-agent-authorizations";
export {
  readIdentityAccounts,
  readIdentityListingActivationAuthority,
  readIdentityOperatorMemberships,
  readIdentityUsers,
} from "./support/runtime-support/services";
export { isDisplayNameRejectionCode } from "./features/accounts/domain/display-name-safeguard";
export { createIdentityListingActivationAuthority } from "./features/accounts/api/listing-activation-authority";
export { createIdentityOwnerEpochs } from "./features/accounts/api/owner-epochs";
export type { IdentitySourceTopology } from "./features/accounts/api/owner-epochs";
export {
  DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  parseCapabilityAdministrationAuthority,
} from "./features/account-capabilities/api/authority";
export type { CapabilityAdministrationAuthority } from "./features/account-capabilities/api/authority";
import {
  createPlatformInternalAuthHeaders,
  createForwardedAuthFetch,
  resolveRequestApiBaseUrl,
} from "@chase-sets/platform-runtime/http";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import { IdentityApiError } from "./support/request-support/api-error";
export type { AccountWallet, AccountWalletReader } from "./features/accounts/api/account-closure";
export { createIdentityAccountCreatedAtReader } from "./features/accounts/read-model/account-created-at";
export { createIdentityClosedAccountsReader } from "./features/accounts/read-model/closed-accounts";
export { createIdentityUserAccountsReader } from "./features/memberships/read-model/user-accounts";
export { createIdentityWalletFundingEligibilityResolver } from "./features/accounts/api/wallet-funding-eligibility";
export { createCommittedManualPayoutReviewBadgeReader } from "./support/runtime-support/payout-review-badge";
export {
  createIdentityOperatorAuthority,
  type IdentityOperatorAuthority,
  type OperatorGrantCreator,
} from "./features/memberships/api/operator-authority";

export type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
export type { CurrentActorDisplay } from "./support/shell-support/current-actor-display";
export {
  bootstrapPlatformAdminIdentity,
  type PlatformAdminBootstrapConfig,
  type PlatformAdminBootstrapResult,
} from "./support/runtime-support/production-bootstrap";
export {
  ADMIN_QA_ACTOR_FIXTURES,
  provisionAdminQaActorFixtures,
  type AdminQaActorFixtureCapability,
  type AdminQaActorFixtureDefinition,
  type AdminQaActorFixtureResult,
  type AdminQaActorFixtureSignInHost,
} from "./support/runtime-support/admin-qa-actor-fixtures";
export {
  createLinkedPlatformAuthorizationStore,
  type LinkedPlatformAuthorizationRow,
  type LinkedPlatformAuthorizationStore,
} from "./support/ucp-support/linked-platform-authorizations";
export { createIdentityTermsAcceptanceResolver } from "./features/consents/api/terms-acceptance-resolver";
export {
  isRegistrationConsentRejectionCode,
  REGISTRATION_CONSENT_FRESHNESS_WINDOW_MS,
  REGISTRATION_CONSENT_CLOCK_SKEW_TOLERANCE_MS,
  type RegistrationConsentRejectionCode,
  type RegistrationConsentRequirement,
  type RegistrationConsentSubmission,
  type SignedRegistrationConsentResolution,
} from "./features/consents/domain/registration-consent";
import type { SignedRegistrationConsentResolution } from "./features/consents/domain/registration-consent";

export type {
  IdentityAuthMutationClient,
  IdentityCommandSnapshot,
} from "./support/request-support/auth-mutation-client";
export { type SocialLoginSubjectResolution } from "./features/users/api/social-login-ownership";
import type { IdentityAuthMutationClient } from "./support/request-support/auth-mutation-client";

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new IdentityApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as T;
}

export function createIdentityAuthRequestClient(request: Request): IdentityAuthMutationClient {
  const fetch = createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "identity" });
  const baseUrl = resolveRequestApiBaseUrl(request, "/api/identity/internal/auth");
  const postJson = async <T>(path: string, body: Record<string, unknown>) =>
    parseJsonResponse<T>(
      await fetch(new URL(path, `${baseUrl}/`), {
        method: "POST",
        headers: createPlatformInternalAuthHeaders({
          "Content-Type": "application/json",
        }),
        body: JSON.stringify(body),
      }),
    );

  const getJson = async <T>(path: string) =>
    parseJsonResponse<T>(
      await fetch(new URL(path, `${baseUrl}/`), {
        method: "GET",
        headers: createPlatformInternalAuthHeaders(),
      }),
    );

  return {
    resolveRegistrationConsent: () => getJson<SignedRegistrationConsentResolution>("registration-consent"),
    createGuestAccount: (params) => postJson("guest-accounts", params),
    createUser: (params) => postJson("users", params),
    createPersonalIdentity: (params) => postJson("personal-identities", params),
    enablePasswordCredential: ({ userId, ...params }) => postJson(`users/${userId}/password-credential`, params),
    registerPasskeyCredential: ({ userId, ...params }) => postJson(`users/${userId}/passkey-credential`, params),
    disablePasskeySignIn: ({ userId }) => postJson(`users/${userId}/passkey-credential/disable`, {}),
    enableSmsCode: ({ userId }) => postJson(`users/${userId}/sms-code`, {}),
    linkSocialLogin: ({ userId, providerName, providerSubject, email, linkedAt, addedWhileSignedIn }) =>
      postJson(`users/${userId}/social-login-link`, {
        providerName,
        providerSubject,
        email,
        linkedAt,
        ...(addedWhileSignedIn ? { addedWhileSignedIn } : {}),
      }),
    resolveSocialLoginSubject: (params) => postJson("social-login-subjects/resolve", params),
    claimGuestAccount: ({ accountId, userId, roleKey }) =>
      postJson(`guest-accounts/${accountId}/claim`, {
        userId,
        roleKey,
      }),
    acceptInvitationForUser: ({ invitationId, userId, acceptanceTokenHash, operation }) =>
      postJson(`invitations/${invitationId}/accept`, {
        userId,
        acceptanceTokenHash,
        ...(operation ? { operation } : {}),
      }),
    readInvitationAcceptanceAuthority: ({ invitationId, ...params }) =>
      postJson(`invitations/${invitationId}/acceptance-authority`, params),
    issueInvitationAcceptanceToken: ({ invitationId, tokenHash, expiresAt }) =>
      postJson(`invitations/${invitationId}/acceptance-token`, {
        tokenHash,
        expiresAt,
      }),
    verifyInvitationAcceptanceToken: ({ invitationId, acceptanceTokenHash }) =>
      postJson(`invitations/${invitationId}/verify-acceptance-token`, {
        acceptanceTokenHash,
      }),
    verifyEmailContactMethod: ({ userId, email }) => postJson(`users/${userId}/email-verification`, { email }),
    verifyPhoneContactMethod: ({ userId, phone }) => postJson(`users/${userId}/phone-verification`, { phone }),
    readContactProof: ({ userId }) => getJson(`users/${userId}/contact-proof`),
    endAgentGrants: ({ userId, grantedBefore }) => postJson(`users/${userId}/agent-grants/end`, { grantedBefore }),
  };
}

export { identitySeedIds } from "@chase-sets/identity-seed";
export {
  createAgentGrantRevocations,
  createActiveAgentGrantFence,
  readAgentGrantRevocationStatus,
  type AgentGrantRevocations,
  type AgentGrantRevocationStatus,
  type RevocationBinding,
  type RevocationState,
} from "./features/agent-grants/api/revocation";
export {
  AGENT_GRANT_REVOCATION_SUPPORT_VERSION,
  assertRevocationActivationProof,
  revocationActivationProofDigest,
  type RevocationActivationProof,
} from "./features/agent-grants/api/revocation-floor";
export { createIdentityPolicyConsoleSource } from "./support/runtime-support/policy-console-source";
