import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import { boundStep, withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { createId } from "@chase-sets/primitives/typed-ids";
import { SessionClosureRequired, type AuthSessionEpochs } from "../../features/sessions/api/owner-epochs";
import { authSecurityLifetimesOf, createExpiryTimestamp } from "../../features/sessions/domain/auth-flow";
import { applyFirstProof, withFirstProof, type FirstProofDecision } from "../../features/sign-in/api/first-proof";
import { createAuthRateLimitPair } from "../../features/sign-in/api/rate-limits";
import {
  consumeMagicLinkToken,
  finishPendingMagicLinkRegistration,
  hasPendingMagicLinkRegistration,
  insertMagicLinkToken,
  restoreMagicLinkToken,
  insertPasskeyCredentialIfAbsent,
  insertPasswordCredentialIfAbsent,
  lockPendingMagicLinkRegistration,
  readSignInClock,
  recordPendingRegistrationAdmission,
  writeSignInCredential,
  type PendingMagicLinkRegistration,
} from "../auth-support/store";
import { getSafeSameSitePath } from "../auth-support/same-site-path";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import {
  insertActiveAuthIdentityMembershipMirror,
  insertCreatedAuthIdentityAccountMirror,
  insertRegisteredAuthIdentityUserMirror,
} from "../auth-support/identity-projection";
import {
  startInteractiveAuth,
  startOrResumeReservedAuth,
  type AuthServices,
  type InteractiveAuthResult,
} from "../runtime-support/services";
import { isUserUnavailable } from "../runtime-support/user-availability";
import {
  createIdentityMutations,
  createOwnedUserDisplayName,
  getBootstrapContext,
  jsonWithMutationReceipts,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  registrationConsentFrom,
  userUnavailable,
  type AuthApiApp,
  type AuthApiContext,
  type IdentityAuthMutationClient,
} from "./support";
import { requireRegistrationAdmission } from "./registration-gates";

function buildPublicOrigin(request: Request) {
  return resolvePublicRequestOrigin(request);
}

function safeLandingPath(value: unknown) {
  return getSafeSameSitePath(value, { trim: true }) ?? "/sign-in/magic";
}

function safeReturnTo(value: unknown) {
  return getSafeSameSitePath(value, { trim: true });
}

const magicLinkRequestRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.magic-link.request.identifier",
    rule: { max: 3, windowMs: 60 * 60 * 1000 },
  },
  ip: {
    surface: "auth.magic-link.request.ip",
    rule: { max: 10, windowMs: 60 * 60 * 1000 },
  },
});

const magicLinkConsumeRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.magic-link.consume.token",
    rule: { max: 5, windowMs: 10 * 60 * 1000 },
  },
  ip: {
    surface: "auth.magic-link.consume.ip",
    rule: { max: 10, windowMs: 10 * 60 * 1000 },
  },
});

export function registerMagicLinkRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/magic-link/request", async (c) => {
    const body = await c.req.json();
    const email = services.identity.normalizeEmail(String(body.email ?? ""));
    const rateLimitResponse = await magicLinkRequestRateLimits.check(
      services.db,
      c.req.raw,
      `email:${email || "unknown"}`,
    );
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const user = await services.identity.getUserByEmail(email);
    if (!user) {
      const admission = await requireRegistrationAdmission(services, email);
      if (!admission.ok) {
        return c.json(admission.failure.body, admission.failure.status);
      }
    }

    const tokenId = createId("cmd");
    const token = services.auth.issueOpaqueToken("magic");
    const expiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).magicLinkTtlMs);

    await insertMagicLinkToken(services.db, {
      tokenId,
      userId: user?.user_id ?? null,
      email,
      tokenHash: services.auth.hashSecret(token),
      deliveryToken: token,
      expiresAt,
    });

    await services.eventStore.appendToStream({
      streamId: `auth.magic-link-${tokenId}`,
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "auth.magic-link.requested",
          payload: {
            tokenId,
            userId: user?.user_id ?? null,
            email,
            expiresAt,
            origin: buildPublicOrigin(c.req.raw),
            landingPath: safeLandingPath(body.landingPath),
            returnTo: safeReturnTo(body.returnTo),
          },
        },
      ],
      context: getBootstrapContext(c),
    });

    return c.json({ tokenId, expiresAt });
  });

  app.post("/magic-link/consume", async (c) => {
    const body = await c.req.json();
    const tokenHash = services.auth.hashSecret(String(body.token ?? ""));
    const rateLimitResponse = await magicLinkConsumeRateLimits.check(services.db, c.req.raw, tokenHash);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const identityMutations = createIdentityMutations(c);
    const refuseLink = () =>
      c.json({ error: t("auth.support.apiSupport.magicLinkRoutes.magic.link.is.invalid.or.has") }, 401);
    const record = await consumeMagicLinkToken(services.db, tokenHash);
    if (!record) {
      if (await hasPendingMagicLinkRegistration(services.db, tokenHash)) {
        return finishPendingRegistration(c, services, identityMutations, {
          tokenHash,
          accountId: typeof body.accountId === "string" ? body.accountId : undefined,
        });
      }
      return refuseLink();
    }

    // The link proves the address, whether the person is new, known, or made by somebody else a moment ago.
    const proveEmail = (userId: string) =>
      applyFirstProof(services, identityMutations, {
        userId,
        contact: { type: "email", value: services.identity.normalizeEmail(record.email) },
        actor: c.var.actor,
        context: getBootstrapContext(c),
      });

    const user = record.user_id
      ? await services.identity.getUser(record.user_id)
      : await services.identity.getUserByEmail(record.email);

    if (!user) {
      const began = { since: await readSignInClock(services.db) };
      const admission = await requireRegistrationAdmission(services, record.email);
      if (!admission.ok) {
        return c.json(admission.failure.body, admission.failure.status);
      }

      let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>>;
      try {
        identity = await identityMutations.createPersonalIdentity({
          email: record.email,
          displayName: createOwnedUserDisplayName(record.email),
          // A form answers for this link directly. A browser's saved answer is for exactly one request.
          registrationConsent: await registrationConsentFrom(
            body.registrationConsentTokenId === undefined || body.registrationConsentTokenId === record.token_id
              ? body.registrationConsent
              : undefined,
            identityMutations,
          ),
          foundersBetaAccessStartedAt: admission.foundersBetaAccessStartedAt,
        });
      } catch (error) {
        const displayNameRejection = readIdentityDisplayNameRejection(error);
        if (displayNameRejection) return c.json(displayNameRejection, 400);
        const consentRejection = readRegistrationConsentRejection(error);
        if (consentRejection) {
          // Nothing was made: the same link works again once the person has seen and answered the terms.
          await restoreMagicLinkToken(services.db, record.token_id);
          return c.json(consentRejection, 400);
        }

        const conflict = readIdentityMutationConflict(error);
        if (conflict) {
          return c.json(conflict, 409);
        }

        throw error;
      }
      if (identity.userExisted && (await isSignInMethodSwitchedOff(identityMutations, identity.userId, "magic-link"))) {
        return refuseLink();
      }
      const firstProof = identity.userExisted ? await proveEmail(identity.userId) : null;
      if (firstProof?.outcome === "refused") return c.json(userUnavailable(), 403);
      const verifiedEmail = await identityMutations.verifyEmailContactMethod({
        userId: identity.userId,
        email: record.email,
      });
      await insertCreatedAuthIdentityAccountMirror(services.db, {
        accountId: identity.accountId,
        displayName: createOwnedUserDisplayName(record.email),
      });
      const authResult = await startInteractiveAuth(services, {
        userId: identity.userId,
        evidence: firstProof ?? began,
        accountId: identity.accountId,
        authenticationMethod: "magic-link",
        context: getBootstrapContext(c),
        membershipsOverride: [
          {
            membershipId: identity.membershipId,
            accountId: identity.accountId,
            roleKey: "owner",
            status: "active",
            rolePermissions: ROLE_PERMISSIONS.owner,
          },
        ],
      });

      return jsonWithMutationReceipts(c, withFirstProof(authResult, firstProof), 200, [identity, verifiedEmail]);
    }

    if (isUserUnavailable(user)) return c.json(userUnavailable(), 403);
    if (await isSignInMethodSwitchedOff(identityMutations, user.user_id, "magic-link")) return refuseLink();

    const firstProof = await proveEmail(user.user_id);
    if (firstProof.outcome === "refused") return c.json(userUnavailable(), 403);

    const verifiedEmail = await identityMutations.verifyEmailContactMethod({
      userId: user.user_id,
      email: record.email,
    });

    const authResult = await startInteractiveAuth(services, {
      userId: user.user_id,
      evidence: firstProof,
      accountId: typeof body.accountId === "string" ? body.accountId : undefined,
      authenticationMethod: "magic-link",
      context: getBootstrapContext(c),
    });

    return jsonWithMutationReceipts(c, withFirstProof(authResult, firstProof), 200, [verifiedEmail]);
  });
}

type PendingRegistrationOutcome =
  | Readonly<{ kind: "signed-in"; result: InteractiveAuthResult; receipts: readonly unknown[] }>
  | Readonly<{ kind: "refused"; status: 400 | 401 | 403 | 409; body: object }>;

const invalidLink = (): PendingRegistrationOutcome => ({
  kind: "refused",
  status: 401,
  body: { error: t("auth.support.apiSupport.magicLinkRoutes.magic.link.is.invalid.or.has") },
});

const unavailableUser = (): PendingRegistrationOutcome => ({ kind: "refused", status: 403, body: userUnavailable() });

const findVisibleUser = (services: AuthServices, link: PendingMagicLinkRegistration) =>
  link.userId ? services.identity.getUser(link.userId) : services.identity.getUserByEmail(link.email);

/**
 * Finishes a Pending Registration link. Its row lock is held on the capped
 * direct lock pool; Identity, Auth reads and the Session start use the
 * ordinary pools. A short first lock transaction commits the link's admission
 * before any Identity write, so a retry after Identity committed reuses that
 * decision instead of deciding again against a lagging projection. The
 * finalizing lock transaction commits the link's consumption together with
 * whichever bearer it issues, and the response is sent only after that commit.
 * Every refusal except a terminal consent or admission refusal leaves the link
 * unconsumed and retryable.
 */
async function finishPendingRegistration(
  c: AuthApiContext,
  services: AuthServices,
  identityMutations: IdentityAuthMutationClient,
  request: Readonly<{ tokenHash: string; accountId?: string }>,
) {
  const locks = services.pendingRegistrationLocks;
  const epochs = services.sessionEpochs;
  if (!locks || !epochs) {
    return c.json({ error: t("auth.support.routeSupport.authHost.sign.in.temporarily.unavailable") }, 503);
  }

  const inLockTransaction = <T>(work: (lockClient: PgQueryable) => Promise<T>) =>
    withPgTransaction(locks, work, { isolationLevel: "read committed" });
  const attempt = async (): Promise<PendingRegistrationOutcome> =>
    (await inLockTransaction((lockClient) => admitPendingRegistration(services, lockClient, request.tokenHash))) ??
    (await inLockTransaction((lockClient) =>
      finalizePendingRegistration({ c, services, identityMutations, epochs, lockClient, ...request }),
    ));
  let outcome: PendingRegistrationOutcome;
  try {
    outcome = await attempt();
  } catch (error) {
    if (!(error instanceof SessionClosureRequired)) throw error;
    // The lock transaction rolled back and released its client; close on the
    // ordinary pool, then retry from the claim.
    await epochs.settleClosure(error.keys);
    outcome = await attempt();
  }

  return outcome.kind === "signed-in"
    ? jsonWithMutationReceipts(c, outcome.result, 200, outcome.receipts)
    : c.json(outcome.body, outcome.status);
}

/**
 * Claims the link and, unless it already carries an admission or its email
 * already belongs to another User (signed in without admission), decides
 * admission once: a refusal consumes the link, a success is recorded on it.
 * Returns null when finalization may proceed.
 */
async function admitPendingRegistration(
  services: AuthServices,
  lockClient: PgQueryable,
  tokenHash: string,
): Promise<PendingRegistrationOutcome | null> {
  await boundStep(lockClient);
  const link = await lockPendingMagicLinkRegistration(lockClient, tokenHash);
  if (!link) {
    return invalidLink();
  }
  if (link.admission) {
    return null;
  }
  const visibleUser = await findVisibleUser(services, link);
  if (visibleUser && visibleUser.user_id !== link.pendingRegistration.reservedUserId) {
    return null;
  }
  const admission = await requireRegistrationAdmission(services, link.email);
  if (!admission.ok) {
    await finishPendingMagicLinkRegistration(lockClient, link.tokenId);
    return { kind: "refused", status: admission.failure.status, body: admission.failure.body };
  }
  await recordPendingRegistrationAdmission(lockClient, link.tokenId, {
    foundersBetaAccessStartedAt: admission.foundersBetaAccessStartedAt ?? null,
  });
  return null;
}

async function finalizePendingRegistration(
  input: Readonly<{
    c: AuthApiContext;
    services: AuthServices;
    identityMutations: IdentityAuthMutationClient;
    epochs: AuthSessionEpochs;
    lockClient: PgQueryable;
    tokenHash: string;
    accountId?: string;
  }>,
): Promise<PendingRegistrationOutcome> {
  const { c, services, identityMutations, epochs, lockClient } = input;
  await boundStep(lockClient);
  const link = await lockPendingMagicLinkRegistration(lockClient, input.tokenHash);
  if (!link) {
    return invalidLink();
  }
  const pending = link.pendingRegistration;
  const began = { since: await readSignInClock(services.db) };
  const context = getBootstrapContext(c);
  // Both bearers, the Session Token and the Account Selection token, commit only with the link's consumption.
  const tokens = { client: lockClient, epochs };

  const proveEmail = (userId: string): Promise<FirstProofDecision> =>
    applyFirstProof(services, identityMutations, {
      userId,
      contact: { type: "email", value: services.identity.normalizeEmail(link.email) },
      actor: c.var.actor,
      context,
    });

  // Ordinary verified-link sign-in: no staged details, credentials or registration mirrors.
  const signInExistingUser = async (
    user: Readonly<{ user_id: string; contact_methods?: unknown }>,
  ): Promise<PendingRegistrationOutcome> => {
    const userId = user.user_id;
    if (await isSignInMethodSwitchedOff(identityMutations, userId, "magic-link")) return invalidLink();
    const firstProof = await proveEmail(userId);
    if (firstProof.outcome === "refused") return unavailableUser();
    const verifiedEmail = await identityMutations.verifyEmailContactMethod({ userId, email: link.email });
    const result = await startOrResumeReservedAuth(
      services,
      {
        userId,
        evidence: firstProof,
        sessionId: pending.reservedSessionId,
        accountId: input.accountId,
        authenticationMethod: "magic-link",
        context,
      },
      tokens,
    );
    return result ? finish(link, lockClient, withFirstProof(result, firstProof), [verifiedEmail]) : invalidLink();
  };

  const visibleUser = await findVisibleUser(services, link);
  if (isUserUnavailable(visibleUser)) return unavailableUser();
  if (visibleUser && visibleUser.user_id !== pending.reservedUserId) {
    return signInExistingUser(visibleUser);
  }
  // Registration runs only on the admission this link committed before its first Identity write.
  if (!link.admission) {
    throw new Error("Pending Registration admission was not recorded before finalization.");
  }

  let identity: Awaited<ReturnType<IdentityAuthMutationClient["createPersonalIdentity"]>>;
  try {
    // Identity's registration claim decides which writes are still missing for the reserved User.
    identity = await identityMutations.createPersonalIdentity({
      email: link.email,
      displayName: pending.displayName,
      givenName: pending.givenName || undefined,
      familyName: pending.familyName || undefined,
      registrationConsent: pending.registrationConsent,
      foundersBetaAccessStartedAt: link.admission.foundersBetaAccessStartedAt ?? undefined,
      reservedUserId: pending.reservedUserId,
    });
  } catch (error) {
    const consentRejection = readRegistrationConsentRejection(error);
    if (consentRejection) {
      await finishPendingMagicLinkRegistration(lockClient, link.tokenId);
      return { kind: "refused", status: 400, body: consentRejection };
    }
    const conflict = readIdentityMutationConflict(error);
    if (!conflict) {
      throw error;
    }
    // Another User holds the contact claim. Sign that User in once the
    // projection shows it; until then nothing is written and the link stays retryable.
    const winner = await services.identity.getUserByEmail(link.email);
    if (isUserUnavailable(winner)) return unavailableUser();
    return winner && winner.user_id !== pending.reservedUserId
      ? signInExistingUser(winner)
      : { kind: "refused", status: 409, body: conflict };
  }

  const userId = identity.userId;
  const verifiedEmail = await identityMutations.verifyEmailContactMethod({ userId, email: link.email });
  const receipts: unknown[] = [identity, verifiedEmail];
  if (pending.password) {
    receipts.push(
      await identityMutations.enablePasswordCredential({ userId, credentialId: pending.password.credentialId }),
    );
    const { password } = pending;
    await writeSignInCredential(services.pool, { userId, evidence: began }, (db) =>
      insertPasswordCredentialIfAbsent(db, { ...password, userId }),
    );
  }
  if (pending.passkey) {
    receipts.push(
      await identityMutations.registerPasskeyCredential({ userId, credentialId: pending.passkey.credentialId }),
    );
    const { passkey } = pending;
    await writeSignInCredential(services.pool, { userId, evidence: began }, (db) =>
      insertPasskeyCredentialIfAbsent(db, { ...passkey, userId }),
    );
  }

  const registeredAt = new Date().toISOString();
  // A short ordinary-pool transaction: an interrupted attempt leaves no User
  // mirror without its email lookup, and a retry inserts whatever is absent.
  await withPgTransaction(services.pool, async (db) => {
    await insertCreatedAuthIdentityAccountMirror(db, {
      accountId: identity.accountId,
      displayName: pending.displayName,
    });
    await insertRegisteredAuthIdentityUserMirror(db, {
      userId,
      displayName: pending.displayName,
      givenName: pending.givenName,
      familyName: pending.familyName,
      email: link.email,
      emailVerifiedAt: registeredAt,
      authMethods: [...(pending.password ? ["password"] : []), ...(pending.passkey ? ["passkey"] : [])],
      passwordCredentialId: pending.password?.credentialId ?? null,
      passkeyCredentialIds: pending.passkey ? [pending.passkey.credentialId] : [],
      updatedAt: registeredAt,
    });
    await insertActiveAuthIdentityMembershipMirror(db, {
      membershipId: identity.membershipId,
      userId,
      accountId: identity.accountId,
      roleKey: "owner",
      updatedAt: registeredAt,
    });
  });

  const result = await startOrResumeReservedAuth(
    services,
    {
      userId,
      evidence: began,
      sessionId: pending.reservedSessionId,
      accountId: identity.accountId,
      authenticationMethod: "magic-link",
      context,
      membershipsOverride: [
        {
          membershipId: identity.membershipId,
          accountId: identity.accountId,
          roleKey: "owner",
          status: "active",
          rolePermissions: ROLE_PERMISSIONS.owner,
        },
      ],
    },
    tokens,
  );
  return result ? finish(link, lockClient, result, receipts) : invalidLink();
}

async function finish(
  link: PendingMagicLinkRegistration,
  lockClient: PgQueryable,
  result: InteractiveAuthResult,
  receipts: readonly unknown[],
): Promise<PendingRegistrationOutcome> {
  await finishPendingMagicLinkRegistration(lockClient, link.tokenId);
  return { kind: "signed-in", result, receipts };
}
