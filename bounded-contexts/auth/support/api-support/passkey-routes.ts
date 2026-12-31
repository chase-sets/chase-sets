import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff, readMethodAddition } from "../../features/sign-in/api/switched-off-methods";
import { publicClientRequestKey } from "@chase-sets/http/rate-limit";
import { createId } from "@chase-sets/primitives/typed-ids";
import { authSecurityLifetimesOf, createExpiryTimestamp } from "../../features/sessions/domain/auth-flow";
import {
  currentAuthSessionIdOf,
  resolveRecentAuthenticationStatus,
  ROLE_PERMISSIONS,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { endStartedSignIn } from "../../features/sign-in/api/other-sign-ins";
import { listOwnPasskeys, removePasskey, type PasskeyRemovalRefusal } from "../../features/sign-in/api/passkey-removal";
import { PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES } from "../../features/sign-in/api/password-change";
import { createAuthRateLimit } from "../../features/sign-in/api/rate-limits";
import { enqueueSignInMethodChanged } from "../../features/sign-in/api/sign-in-method-notice";
import { insertCreatedAuthIdentityAccountMirror } from "../auth-support/identity-projection";
import {
  consumeChallenge,
  getPasskeyCredentialByExternalId,
  evidenceOf,
  readSignInClock,
  SignInEndedError,
  writeSignInCredential,
  insertChallenge,
  updatePasskeySignCount,
  upsertPasskeyCredential,
} from "../auth-support/store";
import {
  readWebAuthnCredentialId,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "../auth-support/webauthn";
import { startInteractiveAuth, type AuthServices } from "../runtime-support/services";
import { isUserUnavailable } from "../runtime-support/user-availability";
import {
  authenticationRequired,
  createIdentityMutations,
  createOwnedUserDisplayName,
  getBootstrapContext,
  getRequiredContext,
  isFromOwnOrigin,
  jsonWithMutationReceipts,
  marketplacePageOrigin,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  resolveUnaffirmedRegistrationConsent,
  emailAlreadyTaken,
  userUnavailable,
  type AuthApiApp,
} from "./support";
import { requireRegistrationAdmission } from "./registration-gates";

const CHALLENGE_PURPOSES: readonly unknown[] = ["passkey-register", "passkey-sign-in"];
const MAX_EMAIL_LENGTH = 320;
const challengeIpRateLimit = createAuthRateLimit("auth.passkey.challenge.ip", { max: 30, windowMs: 5 * 60 * 1000 });

export function passkeyMatchesChallengeUser(challengeUserId: string | null, passkeyUserId: string) {
  return challengeUserId !== null && challengeUserId === passkeyUserId;
}

export function resolvePasskeyRegistrationUserId(
  params: Readonly<{
    actorUserId: string | null;
    bodyUserId: string | null;
    challengeUserId: string | null;
  }>,
) {
  if (params.actorUserId && params.bodyUserId && params.bodyUserId !== params.actorUserId) {
    return { status: "forbidden" as const };
  }

  return {
    status: "resolved" as const,
    userId: params.actorUserId ?? params.challengeUserId,
  };
}

/**
 * Why `actor` may not add a passkey to the User it acts for. A passkey signs in
 * as that User, so it takes the person's own recent sign-in, as a password set
 * without the current one does: a guest checkout or a linked agent has none.
 */
function passkeyAdditionRefusal(request: Request, actor: ResolvedActor) {
  const origin = request.headers.get("origin");
  if (
    (origin !== null && origin !== resolvePublicRequestOrigin(request)) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  ) {
    return { code: "cross_site_request", message: t("auth.support.apiSupport.passkeyRoutes.add.crossSite") };
  }
  if (!currentAuthSessionIdOf(actor) || actor.agentGrant) {
    return { code: "session_required", message: t("auth.support.apiSupport.passkeyRoutes.add.sessionRequired") };
  }
  const { recentlyAuthenticated } = resolveRecentAuthenticationStatus(actor, {
    maxAgeMinutes: PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES,
  });
  return recentlyAuthenticated ? null : recentSignInRequired();
}

function recentSignInRequired() {
  return { code: "recent_sign_in_required", message: t("auth.support.apiSupport.passkeyRoutes.add.recentRequired") };
}

function passkeyRemovalRefusal(code: PasskeyRemovalRefusal) {
  switch (code) {
    case "session_required":
      return { status: 403, message: t("auth.support.apiSupport.passkeyRoutes.remove.sessionRequired") } as const;
    case "recent_sign_in_required":
      return { status: 403, message: t("auth.support.apiSupport.passkeyRoutes.remove.recentRequired") } as const;
    case "last_sign_in_method":
      return { status: 409, message: t("auth.support.apiSupport.passkeyRoutes.remove.onlyWay") } as const;
  }
}

/**
 * Why a passkey was refused. Whether Auth has it is checked before whose it is, and neither answer
 * depends on whether the email that was typed has an account.
 */
const passkeyRefused = (
  code: "passkey_challenge_expired" | "passkey_unknown" | "passkey_refused",
  message: string,
) => ({ error: { code, message } });

export function registerPasskeyRoutes(app: AuthApiApp, services: AuthServices) {
  app.get("/passkeys", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = c.var.actor;
    if (!actor) return c.json(authenticationRequired(), 401);
    if (!currentAuthSessionIdOf(actor) || actor.agentGrant) {
      const { status, message } = passkeyRemovalRefusal("session_required");
      return c.json({ error: { code: "session_required", message } }, status);
    }
    return c.json(await listOwnPasskeys(services, createIdentityMutations(c), actor.userId));
  });

  app.post("/passkeys/:id/remove", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!isFromOwnOrigin(c.req.raw)) {
      const message = t("auth.support.apiSupport.passkeyRoutes.remove.crossSite");
      return c.json({ error: { code: "cross_site_request", message } }, 403);
    }
    const actor = c.var.actor;
    if (!actor) return c.json(authenticationRequired(), 401);

    const result = await removePasskey(services, {
      actor,
      passkeyId: c.req.param("id"),
      pageOrigin: marketplacePageOrigin(c.req.raw),
      context: getRequiredContext(c),
      identity: createIdentityMutations(c),
    });
    if (result.kind === "refused") {
      const { status, message } = passkeyRemovalRefusal(result.code);
      return c.json({ error: { code: result.code, message } }, status);
    }
    return jsonWithMutationReceipts(c, { endedSessionCount: result.endedSessionCount }, 200, result.identityWrites);
  });

  app.post("/passkeys/challenge", async (c) => {
    const limited = await challengeIpRateLimit.check(services.db, publicClientRequestKey(c.req.raw));
    if (limited) return limited;
    const body = await c.req.json();
    if (
      !CHALLENGE_PURPOSES.includes(body.purpose) ||
      (typeof body.email === "string" && body.email.length > MAX_EMAIL_LENGTH)
    ) {
      const message = t("auth.support.apiSupport.passkeyRoutes.challenge.invalid");
      return c.json({ error: { code: "validation_failed", message } }, 400);
    }
    const challengeId = createId("cmd");
    const challengeValue = services.auth.issueChallenge();
    const email = typeof body.email === "string" ? services.identity.normalizeEmail(body.email) : null;
    const user = email ? await services.identity.getUserByEmail(email) : null;

    await insertChallenge(services.db, {
      challengeId,
      purpose: body.purpose,
      email,
      userId: user?.user_id ?? null,
      challengeValue,
      expiresAt: createExpiryTimestamp(authSecurityLifetimesOf(services).challengeTtlMs),
    });

    return c.json({ challengeId, challenge: challengeValue });
  });

  app.post("/passkeys/register", async (c) => {
    const body = await c.req.json();
    // Registering makes a new person whoever the browser acts for: a guest
    // checkout or somebody signed in may be there, and gets nothing added.
    const adding = body.addToSignedInUser === true;
    const actor = adding ? c.var.actor : null;
    if (adding && !actor) {
      return c.json({ error: t("auth.support.apiSupport.passkeyRoutes.sign.in.before.adding.a.passkey") }, 409);
    }
    const refusal = actor ? passkeyAdditionRefusal(c.req.raw, actor) : null;
    if (refusal) {
      return c.json({ error: refusal }, 403);
    }

    const identityMutations = createIdentityMutations(c);
    const challenge = await consumeChallenge(services.db, {
      challengeId: String(body.challengeId ?? ""),
      purpose: "passkey-register",
      challengeValue: String(body.challenge ?? ""),
    });
    if (!challenge) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.challenge.is.invalid.or.expired");
      return c.json(passkeyRefused("passkey_challenge_expired", message), 401);
    }

    const verifiedPasskey = await verifyPasskeyRegistration(c.req.raw, {
      webauthnResponse: body.webauthnResponse,
      expectedChallenge: challenge.challenge_value,
      externalCredentialId: typeof body.externalCredentialId === "string" ? body.externalCredentialId : null,
    });
    if (!verifiedPasskey) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.challenge.is.invalid.or.expired");
      return c.json(passkeyRefused("passkey_challenge_expired", message), 401);
    }

    if (!actor && challenge.user_id) {
      return c.json({ error: t("auth.support.apiSupport.passkeyRoutes.sign.in.before.adding.a.passkey") }, 409);
    }

    const resolvedUser = resolvePasskeyRegistrationUserId({
      actorUserId: actor?.userId ?? null,
      bodyUserId: typeof body.userId === "string" ? body.userId : null,
      challengeUserId: challenge.user_id,
    });
    if (resolvedUser.status === "forbidden") {
      return c.json({ error: t("auth.support.apiSupport.passkeyRoutes.passkeys.can.only.be.linked.to") }, 403);
    }

    // Adding rests on the sign-in the person is in; registering rests on nothing earlier.
    const evidence = { since: actor ? (actor.authenticatedAt ?? null) : await readSignInClock(services.db) };
    let userId = resolvedUser.userId;
    let accountId: string | undefined;
    let membershipId: string | undefined;
    let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>> | null = null;
    if (!userId && challenge.email) {
      const admission = await requireRegistrationAdmission(services, challenge.email);
      if (!admission.ok) {
        return c.json(admission.failure.body, admission.failure.status);
      }

      try {
        identity = await identityMutations.createPersonalIdentity({
          email: challenge.email,
          displayName:
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName
              : createOwnedUserDisplayName(challenge.email),
          registrationConsent: await resolveUnaffirmedRegistrationConsent(identityMutations),
          foundersBetaAccessStartedAt: admission.foundersBetaAccessStartedAt,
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
      // A passkey here proves nothing about somebody who already is a User.
      if (identity.userExisted) return c.json(emailAlreadyTaken(), 409);
      userId = identity.userId;
      accountId = identity.accountId;
      membershipId = identity.membershipId;
      await insertCreatedAuthIdentityAccountMirror(services.db, {
        accountId: identity.accountId,
        displayName:
          typeof body.displayName === "string" && body.displayName.trim()
            ? body.displayName.trim()
            : createOwnedUserDisplayName(challenge.email),
      });
    }

    if (!userId) {
      return c.json({ error: t("auth.support.apiSupport.passkeyRoutes.passkey.registration.requires.a.user") }, 400);
    }
    if (actor && userId !== actor.userId) {
      return c.json({ error: t("auth.support.apiSupport.passkeyRoutes.passkeys.can.only.be.linked.to") }, 403);
    }

    const sessionId = actor ? currentAuthSessionIdOf(actor) : null;
    const addition = actor
      ? await readMethodAddition(services, identityMutations, { userId, sessionId, method: "passkey" })
      : "on";
    if (addition === "refused") return c.json({ error: recentSignInRequired() }, 403);
    const credentialId = createId("crd");
    const passkeyCredential = await identityMutations.registerPasskeyCredential({
      userId,
      credentialId,
      ...(addition === "turns-on" ? { addedWhileSignedIn: true } : {}),
    });
    const passkey = { ...verifiedPasskey, credentialId, userId, label: String(body.label ?? "") };
    try {
      await writeSignInCredential(services.pool, { userId, evidence, sessionId }, async (db) => {
        await upsertPasskeyCredential(db, passkey);
        if (!actor) return;
        const pageOrigin = marketplacePageOrigin(c.req.raw);
        const context = getRequiredContext(c);
        await enqueueSignInMethodChanged(db, { userId: actor.userId, change: "passkey-added", pageOrigin, context });
      });
    } catch (error) {
      // The person proved the address elsewhere since this sign-in, which ended it.
      if (!actor || !(error instanceof SignInEndedError)) throw error;
      return c.json({ error: recentSignInRequired() }, 403);
    }

    const authResult =
      !actor && accountId
        ? await startInteractiveAuth(services, {
            userId,
            evidence,
            accountId,
            authenticationMethod: "passkey",
            context: getBootstrapContext(c),
            membershipsOverride: membershipId
              ? [
                  {
                    membershipId,
                    accountId,
                    roleKey: "owner",
                    status: "active",
                    rolePermissions: ROLE_PERMISSIONS.owner,
                  },
                ]
              : undefined,
          })
        : null;

    return jsonWithMutationReceipts(c, { credentialId, userId, authResult }, 201, [identity, passkeyCredential]);
  });

  app.post("/passkeys/sign-in", async (c) => {
    const body = await c.req.json();
    const challenge = await consumeChallenge(services.db, {
      challengeId: String(body.challengeId ?? ""),
      purpose: "passkey-sign-in",
      challengeValue: String(body.challenge ?? ""),
    });
    if (!challenge) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.challenge.is.invalid.or.expired.2");
      return c.json(passkeyRefused("passkey_challenge_expired", message), 401);
    }

    const externalCredentialId =
      typeof body.externalCredentialId === "string" && body.externalCredentialId
        ? body.externalCredentialId
        : readWebAuthnCredentialId(body.webauthnResponse);
    const passkey = externalCredentialId
      ? await getPasskeyCredentialByExternalId(services.db, externalCredentialId)
      : null;
    if (!passkey) {
      const message = t("auth.support.apiSupport.passkeyRoutes.unknown.passkey.credential");
      return c.json(passkeyRefused("passkey_unknown", message), 401);
    }
    if (!passkeyMatchesChallengeUser(challenge.user_id, passkey.user_id)) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.does.not.match.the.requested");
      return c.json(passkeyRefused("passkey_refused", message), 401);
    }

    const verifiedPasskey = await verifyPasskeyAuthentication(c.req.raw, {
      webauthnResponse: body.webauthnResponse,
      expectedChallenge: challenge.challenge_value,
      externalCredentialId: passkey.external_credential_id,
      publicKey: passkey.public_key,
      signCount: Number(passkey.sign_count),
    });
    if (!verifiedPasskey) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.does.not.match.the.requested");
      return c.json(passkeyRefused("passkey_refused", message), 401);
    }

    if (await isSignInMethodSwitchedOff(createIdentityMutations(c), passkey.user_id, "passkey")) {
      const message = t("auth.support.apiSupport.passkeyRoutes.passkey.does.not.match.the.requested");
      return c.json(passkeyRefused("passkey_refused", message), 401);
    }
    if (isUserUnavailable(await services.identity.getUser(passkey.user_id))) return c.json(userUnavailable(), 403);

    await updatePasskeySignCount(services.db, {
      externalCredentialId: verifiedPasskey.externalCredentialId,
      signCount: verifiedPasskey.newSignCount,
      credentialDeviceType: verifiedPasskey.credentialDeviceType,
      credentialBackedUp: verifiedPasskey.credentialBackedUp,
    });

    const authResult = await startInteractiveAuth(services, {
      userId: passkey.user_id,
      evidence: evidenceOf(challenge),
      accountId: typeof body.accountId === "string" ? body.accountId : undefined,
      authenticationMethod: "passkey",
      context: getBootstrapContext(c),
    });

    // Removing a passkey ends the Sessions it can see. If this one was removed
    // while the sign-in was starting its own, the sign-in ends it itself.
    const current = await getPasskeyCredentialByExternalId(services.db, passkey.external_credential_id);
    if (current?.credential_id !== passkey.credential_id) {
      await endStartedSignIn(services, authResult, getBootstrapContext(c));
      const message = t("auth.support.apiSupport.passkeyRoutes.unknown.passkey.credential");
      return c.json(passkeyRefused("passkey_unknown", message), 401);
    }

    return c.json(authResult);
  });
}
