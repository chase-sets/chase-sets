import type {
  RegistrationConsentSubmission,
  SignedRegistrationConsentResolution,
} from "../../features/consents/domain/registration-consent";
import type { InvitationAcceptanceOperation } from "../../features/invitations/api/acceptance-operation";
import type { SocialLoginSubjectResolution } from "../../features/users/api/social-login-ownership";

/**
 * The Auth-to-Identity mutation contract.
 *
 * Declared here rather than in the `server.ts` barrel so Identity's own tests
 * can assert against the exact type Auth compiles against without importing
 * their context's public surface.
 */
export type IdentityCommandSnapshot = Readonly<{
  aggregate: "account" | "api-key" | "consent" | "invitation" | "membership" | "user";
  id: string;
  version: number;
  status: string;
}>;

export type IdentityAuthMutationClient = Readonly<{
  createGuestAccount: (
    params: Readonly<{
      email: string;
      displayName: string;
    }>,
  ) => Promise<Readonly<{ accountId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  createUser: (
    params: Readonly<{
      email: string;
      displayName: string;
    }>,
  ) => Promise<Readonly<{ userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  /**
   * Mint a registration consent resolution. Callers resolve, then submit the
   * value they were given; nothing else can produce one that verifies.
   */
  resolveRegistrationConsent: () => Promise<SignedRegistrationConsentResolution>;
  createPersonalIdentity: (
    params: Readonly<{
      email?: string | null;
      phone?: string | null;
      displayName: string;
      givenName?: string;
      familyName?: string;
      /** Required, non-optional, non-nullable -- omitting it is a typecheck failure. */
      registrationConsent: RegistrationConsentSubmission;
      foundersBetaAccessStartedAt?: string;
      reservedUserId?: string;
    }>,
  ) => Promise<
    Readonly<{
      userId: string;
      accountId: string;
      membershipId: string;
      /** The contact already belonged to a User, whom the caller's request alone does not identify. */
      userExisted: boolean;
      snapshots: readonly IdentityCommandSnapshot[];
    }>
  >;
  enablePasswordCredential: (
    params: Readonly<{
      userId: string;
      credentialId: string;
      /** Set only when the method is switched off and its person adds it anew, signed in another way. */
      addedWhileSignedIn?: true;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  registerPasskeyCredential: (
    params: Readonly<{
      userId: string;
      credentialId: string;
      addedWhileSignedIn?: true;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  /** Turns passkey sign-in off for a User whose last passkey Auth removed. */
  disablePasskeySignIn: (
    params: Readonly<{
      userId: string;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  enableSmsCode: (
    params: Readonly<{
      userId: string;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  linkSocialLogin: (
    params: Readonly<{
      userId: string;
      providerName: "google" | "facebook";
      providerSubject: string;
      email: string;
      /** The moment, by Auth's clock, before which nothing that ends the link had happened. */
      linkedAt: string;
      addedWhileSignedIn?: true;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  /** The Social Login Ownership Claim for one provider subject; Auth's only owner decision. */
  resolveSocialLoginSubject: (
    params: Readonly<{
      providerName: "google" | "facebook";
      providerSubject: string;
    }>,
  ) => Promise<SocialLoginSubjectResolution>;
  claimGuestAccount: (
    params: Readonly<{
      accountId: string;
      userId: string;
      roleKey: string;
    }>,
  ) => Promise<Readonly<{ membershipId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  acceptInvitationForUser: (
    params: Readonly<{
      invitationId: string;
      userId: string;
      acceptanceTokenHash: string;
      operation?: InvitationAcceptanceOperation;
    }>,
  ) => Promise<Readonly<{ membershipId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  readInvitationAcceptanceAuthority: (
    params: Readonly<{
      invitationId: string;
      acceptanceTokenHash: string;
      operation?: InvitationAcceptanceOperation;
    }>,
  ) => Promise<
    Readonly<{
      invitationId: string;
      accountId: string;
      email: string;
      roleKey: string;
      expiresAt: string;
      accepted: boolean;
      tokenExpired: boolean;
      user: Readonly<{
        userId: string;
        passwordCredentialId: string | null;
        passkeyCredentialIds: readonly string[];
        authMethods: readonly string[];
        emailVerified: boolean;
      }> | null;
    }>
  >;
  issueInvitationAcceptanceToken: (
    params: Readonly<{
      invitationId: string;
      tokenHash: string;
      expiresAt: string;
    }>,
  ) => Promise<
    Readonly<{
      invitationId: string;
      accountId: string;
      email: string;
      roleKey: string;
      expiresAt: string;
      snapshots: readonly IdentityCommandSnapshot[];
    }>
  >;
  verifyInvitationAcceptanceToken: (
    params: Readonly<{
      invitationId: string;
      acceptanceTokenHash: string;
    }>,
  ) => Promise<
    Readonly<{
      invitationId: string;
      accountId: string;
      email: string;
      roleKey: string;
      expiresAt: string;
    }>
  >;
  verifyEmailContactMethod: (
    params: Readonly<{
      userId: string;
      email: string;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  verifyPhoneContactMethod: (
    params: Readonly<{
      userId: string;
      phone: string;
    }>,
  ) => Promise<Readonly<{ ok: true; userId: string; snapshots: readonly IdentityCommandSnapshot[] }>>;
  /** What is known of a User's contact methods, from the User's own stream rather than a projection. */
  readContactProof: (params: Readonly<{ userId: string }>) => Promise<
    Readonly<{
      /** Whether any contact method is verified, whoever confirmed it. */
      proven: boolean;
      /** Whether the person proved one. An Identity API from before this field leaves it out. */
      provenByPerson?: boolean;
      contactMethods: readonly Readonly<{
        contactMethodId: string;
        type: string;
        value: string;
        verified: boolean;
        /** When it was last confirmed. An Identity API from before this field leaves it out. */
        confirmedAt?: string | null;
      }>[];
      /** The methods somebody switched off. An Identity API from before this field leaves it out. */
      switchedOffAuthMethods?: readonly string[];
    }>
  >;
  /** Ends the agent access a User granted up to a moment, in every account. */
  endAgentGrants: (params: Readonly<{ userId: string; grantedBefore: string }>) => Promise<Readonly<{ ended: number }>>;
}>;
