import { publicClientRequestKey } from "@chase-sets/http/rate-limit";
import { CHASE_SETS_READ_AFTER_WRITE_HEADER, decodeFreshWriteReceipt } from "@chase-sets/http/responses";
import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import { authSecurityLifetimesOf } from "../../features/sessions/domain/auth-flow";
import { mapInvitationAcceptanceLinkRequestedToNotification } from "../../features/invitation-acceptance/integrations/notifications/notification-intents";
import { createAuthRateLimit } from "../../features/sign-in/api/rate-limits";
import {
  hasInvitationAttempt,
  readInvitationAttemptId,
} from "../../features/invitation-acceptance/api/attempt-request";
import {
  acceptInvitationAttempt,
  lookupInvitationAttempt,
  parseJourneyInput,
  RegistrationConsentNeededError,
} from "../../features/invitation-acceptance/api/journey";
import { answerSetAsidePassword, applyFirstProof, withFirstProof } from "../../features/sign-in/api/first-proof";
import { InvitationAttemptError } from "../../features/invitation-acceptance/domain/attempt";
import { invitationAttemptRollout } from "../../features/invitation-acceptance/api/rollout";
import { enqueueSignInMethodChanged } from "../../features/sign-in/api/sign-in-method-notice";
import {
  passwordWeakness,
  WeakPasswordError,
  type PasswordWeakness,
} from "../../features/sign-in/domain/password-strength";
import type { SignInMethodChange } from "../../features/sign-in/integrations/notifications/notification-intents";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import {
  consumeChallenge,
  readSignInClock,
  SignInEndedError,
  writeSignInCredential,
  getPasswordCredentialByUserId,
  upsertPasskeyCredential,
  upgradePasswordCredentialHash,
  upsertPasswordCredential,
} from "../auth-support/store";
import { verifyPasskeyRegistration } from "../auth-support/webauthn";
import { getSafeSameSitePath } from "../auth-support/same-site-path";
import { isEmailVerified, startInteractiveAuth, type AuthServices } from "../runtime-support/services";
import { isUserUnavailable, UserUnavailableError } from "../runtime-support/user-availability";
import {
  createIdentityMutations,
  createOwnedUserDisplayName,
  getBootstrapContext,
  jsonWithMutationReceipts,
  marketplacePageOrigin,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  registrationConsentFrom,
  signInEnded,
  userUnavailable,
  weakPassword,
  type AuthApiApp,
} from "./support";
import { qualifiesForFoundersWindow, screenRegistrationEmailDomain } from "./registration-gates";

const INVITATION_ACCEPTANCE_LINK_NOTIFICATION_PROJECTION = "auth-invitation-acceptance-link-notification-intent";

function invitationUnavailable() {
  return { error: t("auth.support.apiSupport.invitationRoutes.invitation.is.unavailable") };
}

/** The invitation the forwarded write created is not readable here yet: the caller may ask again. */
function invitationNotReady() {
  return {
    error: {
      code: "projection_freshness_timeout",
      message: t("auth.support.apiSupport.invitationRoutes.invitation.not.ready"),
    },
  };
}

function invalidInvitationToken() {
  return { error: t("auth.support.apiSupport.invitationRoutes.invitation.acceptance.token.invalid.or.expired") };
}

type AuthInvitation = NonNullable<Awaited<ReturnType<AuthServices["identity"]["getInvitation"]>>>;

function isPendingInvitationAvailable(
  invitation: Awaited<ReturnType<AuthServices["identity"]["getInvitation"]>>,
): invitation is AuthInvitation {
  return invitation?.status === "pending" && Date.parse(invitation.expires_at) > Date.now();
}

function identityMutationStatus(error: unknown) {
  return error && typeof error === "object" && "status" in error ? Number(error.status) : null;
}

function safeLandingPath(value: unknown, fallback: string) {
  return getSafeSameSitePath(value, { trim: true }) ?? fallback;
}

function invitationTokenExpiresAt(invitationExpiresAt: string, magicLinkTtlMs: number) {
  return new Date(Math.min(Date.now() + magicLinkTtlMs, Date.parse(invitationExpiresAt))).toISOString();
}

function buildInvitationAcceptanceLink(
  request: Request,
  input: Readonly<{
    invitationId: string;
    token: string;
    landingPath: unknown;
  }>,
) {
  const origin = marketplacePageOrigin(request);
  const fallback = `/invite/${encodeURIComponent(input.invitationId)}`;
  let url = new URL(safeLandingPath(input.landingPath, fallback), origin);
  if (url.origin !== origin) {
    url = new URL(fallback, origin);
  }
  url.searchParams.set("invitationId", input.invitationId);
  url.searchParams.set("token", input.token);
  return url.toString();
}

const invitationAcceptanceLinkIpRateLimiter = createAuthRateLimit("auth.invitation.acceptance-link.ip", {
  max: 10,
  windowMs: 60 * 60 * 1000,
});

const invitationAcceptanceLinkIdentifierRateLimiter = createAuthRateLimit(
  "auth.invitation.acceptance-link.identifier",
  {
    max: 3,
    windowMs: 60 * 60 * 1000,
  },
);

const invitationAcceptIpRateLimiter = createAuthRateLimit("auth.invitation.accept.ip", {
  max: 10,
  windowMs: 60 * 60 * 1000,
});

const invitationAcceptIdentifierRateLimiter = createAuthRateLimit("auth.invitation.accept.identifier", {
  max: 5,
  windowMs: 60 * 60 * 1000,
});

export function registerInvitationRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/invitations/inspect", async (c) => {
    const body = await c.req.json();
    const invitationId = String(body.invitationId ?? "");
    const token = String(body.token ?? "");
    const invitation = invitationId ? await services.identity.getInvitation(invitationId) : null;
    if (!invitation) return c.json({ status: "unavailable" as const });
    if (invitation.status === "accepted") return c.json({ status: "accepted" as const });
    if (invitation.status === "cancelled" || invitation.status === "declined") {
      return c.json({ status: "revoked" as const });
    }
    if (invitation.status === "expired" || !(Date.parse(invitation.expires_at) > Date.now())) {
      return c.json({ status: "expired" as const });
    }
    if (!token) return c.json({ status: "unavailable" as const });

    try {
      await createIdentityMutations(c).verifyInvitationAcceptanceToken({
        invitationId,
        acceptanceTokenHash: services.auth.hashSecret(token),
      });
    } catch {
      return c.json({ status: "unavailable" as const });
    }

    return c.json({
      status: "pending" as const,
      invitationId,
      email: invitation.email,
      // Accepting makes this person's identity, so the page shows what they agree to first.
      registers: (await services.identity.getUserByEmail(invitation.email)) === null,
      accountName: invitation.account_display_name || "Chase Sets account",
      invitedByName: invitation.invited_by_display_name || "An account owner",
      roleLabel:
        invitation.role_key === "viewer"
          ? "Viewer"
          : invitation.role_key.replace(/(^|-)([a-z])/g, (_m, p, c) => `${p}${c.toUpperCase()}`),
    });
  });

  app.post("/invitations/acceptance-link/request", async (c) => {
    const body = await c.req.json();
    const identityMutations = createIdentityMutations(c);
    const invitationId = String(body.invitationId ?? "");
    const ipLimited = await invitationAcceptanceLinkIpRateLimiter.check(services.db, publicClientRequestKey(c.req.raw));
    if (ipLimited) return ipLimited;
    const invitationLimited = await invitationAcceptanceLinkIdentifierRateLimiter.check(
      services.db,
      `invitation:${invitationId || "unknown"}`,
    );
    if (invitationLimited) return invitationLimited;

    // The caller (Identity's invitation command) forwards a fresh-write receipt
    // so Auth's invitation projection can catch up before this read. The wait is
    // bounded; a pending invitation the projection already shows is emailed even
    // if the wait ran out, but a missing one is only unavailable once the
    // projection has reached the write. Until then the caller is told to ask again.
    const freshWriteReceipt = decodeFreshWriteReceipt(c.req.header(CHASE_SETS_READ_AFTER_WRITE_HEADER));
    const freshness =
      freshWriteReceipt && freshWriteReceipt.sources.length > 0
        ? await services.awaitInvitationProjectionFreshness?.(freshWriteReceipt)
        : undefined;

    const invitation = await services.identity.getInvitation(invitationId);
    if (!isPendingInvitationAvailable(invitation)) {
      if (freshness === "behind") return c.json(invitationNotReady(), 503);
      return c.json(invitationUnavailable(), 404);
    }
    const emailScreen = await screenRegistrationEmailDomain(services, invitation.email);
    if (!emailScreen.ok) {
      return c.json(emailScreen.failure.body, emailScreen.failure.status);
    }

    const token = services.auth.issueOpaqueToken("invite");
    const tokenId = createId("cmd");
    const expiresAt = invitationTokenExpiresAt(invitation.expires_at, authSecurityLifetimesOf(services).magicLinkTtlMs);
    let issued: Awaited<ReturnType<typeof identityMutations.issueInvitationAcceptanceToken>>;
    try {
      issued = await identityMutations.issueInvitationAcceptanceToken({
        invitationId,
        tokenHash: services.auth.hashSecret(token),
        expiresAt,
      });
    } catch (error) {
      const status = identityMutationStatus(error);
      if (status === 404) {
        return c.json(invitationUnavailable(), 404);
      }
      if (status === 403) {
        return c.json(invalidInvitationToken(), 403);
      }
      throw error;
    }

    await services.notificationOutbox.enqueueNotification({
      message: mapInvitationAcceptanceLinkRequestedToNotification({
        email: issued.email,
        accountName: invitation.account_display_name || "a Chase Sets account",
        roleLabel: invitation.role_key === "viewer" ? "Viewer" : invitation.role_key,
        invitationLink: buildInvitationAcceptanceLink(c.req.raw, {
          invitationId: issued.invitationId,
          token,
          landingPath: body.landingPath,
        }),
        correlationId: getBootstrapContext(c).trace?.traceId ?? tokenId,
        idempotencyKey: `auth:invitation-acceptance-link:${tokenId}`,
      }),
      source: {
        sourceEventId: tokenId,
        sourceGlobalPosition: "0",
        projectionName: INVITATION_ACCEPTANCE_LINK_NOTIFICATION_PROJECTION,
        occurredAt: new Date().toISOString(),
      },
      maxAttempts: 3,
    });

    return c.json({
      invitationId: issued.invitationId,
      expiresAt: issued.expiresAt,
    });
  });

  app.post("/invitations/accept", async (c) => {
    const body = await c.req.json();
    const idempotencyKey = c.req.header("Idempotency-Key");
    const hasAttempt = hasInvitationAttempt(body, idempotencyKey);
    if (hasAttempt && !readInvitationAttemptId(body, idempotencyKey)) {
      return c.json(
        { error: { code: "invitation_attempt_invalid", message: t("auth.invitationAttempt.invalid") } },
        400,
      );
    }
    const invitationId = String(body.invitationId ?? "");
    const ipLimited = await invitationAcceptIpRateLimiter.check(services.db, publicClientRequestKey(c.req.raw));
    if (ipLimited) return ipLimited;
    const invitationLimited = await invitationAcceptIdentifierRateLimiter.check(
      services.db,
      `invitation:${invitationId || "unknown"}`,
    );
    if (invitationLimited) return invitationLimited;
    // Only somebody with a good invitation gets this far, and choosing a better password is no guess at anything
    // unless it was compared with the one a first proof set aside.
    const refuseWeakPassword = async (weakness: PasswordWeakness, guessed = false) => {
      if (!guessed) {
        await invitationAcceptIpRateLimiter.uncount(services.db, publicClientRequestKey(c.req.raw));
        await invitationAcceptIdentifierRateLimiter.uncount(services.db, `invitation:${invitationId || "unknown"}`);
      }
      return c.json(weakPassword(weakness), 400);
    };
    if (hasAttempt) {
      try {
        const result = await acceptInvitationAttempt(
          services,
          createIdentityMutations(c),
          parseJourneyInput(body, idempotencyKey),
          c.req.raw,
          getBootstrapContext(c),
          c.var.actor,
        );
        if (result.type === "attempts-not-active")
          return c.json(
            {
              error: {
                code: "invitation_attempts_not_active",
                message: t("auth.invitationAttempt.notActive"),
              },
            },
            409,
          );
        if ("mutationSources" in result) {
          const { mutationSources, ...body } = result;
          return jsonWithMutationReceipts(c, body, 200, mutationSources);
        }
        return c.json(result);
      } catch (error) {
        if (error instanceof UserUnavailableError) return c.json(userUnavailable(), 403);
        if (error instanceof SignInEndedError) return c.json(signInEnded(), 401);
        if (error instanceof WeakPasswordError) return refuseWeakPassword(error.code, error.guessed);
        if (error instanceof RegistrationConsentNeededError)
          return c.json({ error: { code: error.code, message: t("auth.invitationAttempt.termsNeeded") } }, 400);
        if (error instanceof InvitationAttemptError)
          return c.json(
            { error: { code: error.code, message: t("auth.invitationAttempt.safeRecovery") } },
            error.code === "invitation_attempt_invalid"
              ? 400
              : error.code === "invitation_attempt_conflict"
                ? 409
                : 503,
          );
        const displayNameRejection = readIdentityDisplayNameRejection(error);
        if (displayNameRejection) return c.json(displayNameRejection, 400);
        const consent = readRegistrationConsentRejection(error);
        if (consent) return c.json(consent, 400);
        return c.json(
          {
            error: {
              code: "invitation_attempt_ambiguous",
              message: t("auth.invitationAttempt.safeRecovery"),
            },
          },
          503,
        );
      }
    }
    if (invitationAttemptRollout.requireAttempt)
      return c.json(
        { error: { code: "invitation_attempt_invalid", message: t("auth.invitationAttempt.required") } },
        400,
      );
    const identityMutations = createIdentityMutations(c);
    const token = String(body.token ?? "");

    if (!invitationId || !token) {
      return c.json(invalidInvitationToken(), 401);
    }

    const acceptanceTokenHash = services.auth.hashSecret(token);
    let invitation: Awaited<ReturnType<typeof identityMutations.verifyInvitationAcceptanceToken>>;
    try {
      invitation = await identityMutations.verifyInvitationAcceptanceToken({
        invitationId,
        acceptanceTokenHash,
      });
    } catch (error) {
      const status = identityMutationStatus(error);
      if (status === 404) {
        return c.json(invitationUnavailable(), 404);
      }
      if (status === 403) {
        return c.json(invalidInvitationToken(), 401);
      }
      throw error;
    }

    if (!(Date.parse(invitation.expiresAt) > Date.now())) {
      return c.json(invalidInvitationToken(), 401);
    }

    const hasPasskeyRegistration = Boolean(body.challengeId || body.webauthnResponse);
    if (!body.password && !hasPasskeyRegistration) {
      return c.json({ error: t("auth.support.apiSupport.invitationRoutes.choose.a.password.or.passkey") }, 400);
    }

    // Read before the passkey ceremony so a failed wave lookup cannot spend the challenge.
    const began = { since: await readSignInClock(services.db) };
    const existingUser = await services.identity.getUserByEmail(invitation.email);
    if (isUserUnavailable(existingUser)) return c.json(userUnavailable(), 403);
    const method = hasPasskeyRegistration ? "passkey" : "password";
    if (existingUser && (await isSignInMethodSwitchedOff(identityMutations, existingUser.user_id, method))) {
      return c.json(userUnavailable(), 403);
    }
    const hasPassword =
      body.password && existingUser
        ? (await getPasswordCredentialByUserId(services.db, existingUser.user_id)) !== null
        : false;
    const weakness = body.password && !hasPassword ? passwordWeakness(String(body.password)) : null;
    if (weakness) return refuseWeakPassword(weakness);
    const foundersBetaAccessStartedAt =
      !existingUser && (await qualifiesForFoundersWindow(services, invitation.email))
        ? new Date().toISOString()
        : undefined;

    let verifiedPasskey: Awaited<ReturnType<typeof verifyPasskeyRegistration>> = null;
    if (hasPasskeyRegistration) {
      const challenge = await consumeChallenge(services.db, {
        challengeId: String(body.challengeId ?? ""),
        purpose: "passkey-register",
        challengeValue: String(body.challenge ?? ""),
      });
      if (!challenge || challenge.email !== services.identity.normalizeEmail(invitation.email)) {
        return c.json(invalidInvitationToken(), 401);
      }
      verifiedPasskey = await verifyPasskeyRegistration(c.req.raw, {
        webauthnResponse: body.webauthnResponse,
        expectedChallenge: challenge.challenge_value,
        externalCredentialId: typeof body.externalCredentialId === "string" ? body.externalCredentialId : null,
      });
      if (!verifiedPasskey) return c.json(invalidInvitationToken(), 401);
    }

    let userId = existingUser?.user_id ?? null;
    let createdIdentity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>> | null = null;
    if (!userId) {
      try {
        createdIdentity = await identityMutations.createPersonalIdentity({
          email: invitation.email,
          displayName: createOwnedUserDisplayName(invitation.email),
          registrationConsent: await registrationConsentFrom(body.registrationConsent, identityMutations),
          ...(foundersBetaAccessStartedAt ? { foundersBetaAccessStartedAt } : {}),
        });
      } catch (error) {
        const displayNameRejection = readIdentityDisplayNameRejection(error);
        if (displayNameRejection) return c.json(displayNameRejection, 400);
        const consentRejection = readRegistrationConsentRejection(error);
        if (consentRejection) {
          return c.json(consentRejection, 400);
        }

        const conflict = readIdentityMutationConflict(error);
        if (conflict) {
          return c.json(conflict, 409);
        }

        throw error;
      }
      userId = createdIdentity.userId;
    }

    // The invitation proves the email, for a User made a moment ago as for one Auth already knows.
    const firstProof =
      existingUser || createdIdentity?.userExisted
        ? await applyFirstProof(services, identityMutations, {
            userId,
            contact: { type: "email", value: services.identity.normalizeEmail(invitation.email) },
            verified: existingUser ? isEmailVerified(existingUser, invitation.email) : false,
            actor: c.var.actor,
            context: getBootstrapContext(c),
          })
        : null;
    if (firstProof?.outcome === "refused") return c.json(userUnavailable(), 403);
    const evidence = firstProof ?? began;
    if (firstProof && body.password) {
      const setAsideWeakness = await answerSetAsidePassword(services, { userId, password: String(body.password) });
      if (setAsideWeakness) return refuseWeakPassword(setAsideWeakness, true);
    }

    const existingPasswordCredential = body.password ? await getPasswordCredentialByUserId(services.db, userId) : null;
    const existingPasswordVerification = existingPasswordCredential
      ? await services.auth.verifyPassword(String(body.password), existingPasswordCredential.secret_hash)
      : null;
    if (existingPasswordVerification && !existingPasswordVerification.valid) {
      return c.json({ error: t("auth.support.apiSupport.invitationRoutes.password.is.incorrect") }, 401);
    }

    const membership = await identityMutations.acceptInvitationForUser({
      invitationId,
      userId,
      acceptanceTokenHash,
    });
    const verifiedEmail = await identityMutations.verifyEmailContactMethod({
      userId,
      email: invitation.email,
    });

    // Somebody who had an account already is told that it can now be signed in to another way.
    const storeCredential = (change: SignInMethodChange, store: (db: PgQueryable) => Promise<void>) =>
      writeSignInCredential(services.pool, { userId, evidence }, async (db) => {
        await store(db);
        if (!existingUser) return;
        const pageOrigin = marketplacePageOrigin(c.req.raw);
        const context = getBootstrapContext(c);
        await enqueueSignInMethodChanged(db, { userId: existingUser.user_id, change, pageOrigin, context });
      });

    let credentialResult: unknown = null;
    if (body.password && !existingPasswordCredential) {
      const credentialId = createId("crd");
      credentialResult = await identityMutations.enablePasswordCredential({
        userId,
        credentialId,
      });
      const secretHash = await services.auth.hashPassword(String(body.password));
      await storeCredential("password-set", (db) => upsertPasswordCredential(db, { credentialId, userId, secretHash }));
    } else if (existingPasswordCredential && existingPasswordVerification?.upgradedHash) {
      // Transparent migration: strengthen a legacy/weak hash on this successful verify.
      await upgradePasswordCredentialHash(services.db, {
        credentialId: existingPasswordCredential.credential_id,
        verifiedHash: existingPasswordCredential.secret_hash,
        upgradedHash: existingPasswordVerification.upgradedHash,
      });
    }

    if (verifiedPasskey) {
      const credentialId = createId("crd");
      credentialResult = await identityMutations.registerPasskeyCredential({
        userId,
        credentialId,
      });
      const passkey = { ...verifiedPasskey, credentialId, userId, label: String(body.label ?? "") };
      await storeCredential("passkey-added", (db) => upsertPasskeyCredential(db, passkey));
    }

    const authResult = await startInteractiveAuth(services, {
      userId,
      evidence,
      accountId: invitation.accountId,
      authenticationMethod: verifiedPasskey ? "passkey" : "password",
      context: getBootstrapContext(c),
      membershipsOverride: [
        {
          membershipId: membership.membershipId,
          accountId: invitation.accountId,
          roleKey: invitation.roleKey,
          status: "active",
          rolePermissions: ROLE_PERMISSIONS[invitation.roleKey as keyof typeof ROLE_PERMISSIONS] ?? [],
        },
      ],
    });

    return jsonWithMutationReceipts(
      c,
      {
        ...withFirstProof(authResult, firstProof),
        invitationId,
        membershipId: membership.membershipId,
      },
      200,
      [createdIdentity, membership, verifiedEmail, credentialResult],
    );
  });

  app.post("/invitations/acceptance-status", async (c) => {
    try {
      const input = parseJourneyInput(await c.req.json(), c.req.header("Idempotency-Key"));
      const ipLimited = await invitationAcceptIpRateLimiter.check(services.db, publicClientRequestKey(c.req.raw));
      if (ipLimited) return ipLimited;
      const invitationLimited = await invitationAcceptIdentifierRateLimiter.check(
        services.db,
        `invitation:${input.invitationId}`,
      );
      if (invitationLimited) return invitationLimited;
      const attempt = await lookupInvitationAttempt(
        services,
        createIdentityMutations(c),
        input,
        getBootstrapContext(c),
      );
      // The same answer as a refused token, so that neither says whether the attempt exists.
      return c.json(attempt.type === "ambiguous" ? { type: attempt.type } : attempt);
    } catch (error) {
      if (error instanceof InvitationAttemptError || [403, 404].includes(identityMutationStatus(error) ?? 0))
        return c.json({ type: "ambiguous" as const });
      return c.json({ type: "ambiguous" as const }, 503);
    }
  });
}
