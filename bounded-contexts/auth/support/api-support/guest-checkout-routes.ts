import { publicClientRequestKey } from "@chase-sets/http/rate-limit";
import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import { applyFirstProof, withFirstProof } from "../../features/sign-in/api/first-proof";
import { createAuthRateLimit } from "../../features/sign-in/api/rate-limits";
import { createId } from "@chase-sets/primitives/typed-ids";
import {
  AUTH_GUEST_CHECKOUT_COOKIE_NAME,
  parseCookieHeader,
  ROLE_PERMISSIONS,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import { authSecurityLifetimesOf, createExpiryTimestamp } from "../../features/sessions/domain/auth-flow";
import { mapGuestCheckoutClaimLinkRequestedToNotification } from "../../features/sessions/integrations/notifications/notification-intents";
import {
  bindGuestCheckoutContact,
  consumeChallenge,
  consumeGuestCheckoutClaimContinuationToken,
  consumeGuestCheckoutClaimToken,
  getGuestCheckoutTokenByHash,
  insertGuestCheckoutClaimToken,
  readSignInClock,
  revokeGuestCheckoutTokenByHash,
  revokeGuestCheckoutTokensForAccount,
  upsertGuestCheckoutToken,
  upsertPasskeyCredential,
  writeSignInCredential,
  type SignInEvidence,
} from "../auth-support/store";
import { verifyPasskeyRegistration } from "../auth-support/webauthn";
import { isEmailVerified, startInteractiveAuth, type AuthServices } from "../runtime-support/services";
import { isUserUnavailable } from "../runtime-support/user-availability";
import { isGuestCheckoutActor } from "../runtime-support/runtime";
import {
  createIdentityMutations,
  createOwnedUserDisplayName,
  getBootstrapContext,
  jsonWithMutationReceipts,
  readIdentityDisplayNameRejection,
  userUnavailable,
  type AuthApiApp,
} from "./support";

// A visitor starts one guest checkout for each cart or Buy; people behind one address share the count.
const guestCheckoutStartIpRateLimit = createAuthRateLimit("auth.guest-checkout.start.ip", {
  max: 30,
  windowMs: 5 * 60 * 1000,
});
const GUEST_CHECKOUT_CLAIM_LINK_NOTIFICATION_PROJECTION = "auth-guest-checkout-claim-link-notification-intent";
const guestCheckoutClaimIpRateLimiter = createAuthRateLimit("auth.guest-checkout.claim.ip", {
  max: 20,
  windowMs: 60 * 60 * 1000,
});
const guestCheckoutClaimAccountRateLimiter = createAuthRateLimit("auth.guest-checkout.claim.account", {
  max: 5,
  windowMs: 60 * 60 * 1000,
});
// A checkout reads its own contact on every render and once more as it confirms, so the read has
// limiters of its own, sized for a real checkout and apart from the claim flow's.
const guestCheckoutContactReadSessionRateLimiter = createAuthRateLimit("auth.guest-checkout.contact-read.session", {
  max: 60,
  windowMs: 60 * 60 * 1000,
});
const guestCheckoutContactReadIpRateLimiter = createAuthRateLimit("auth.guest-checkout.contact-read.ip", {
  max: 300,
  windowMs: 60 * 60 * 1000,
});

function normalizeDisplayName(value: unknown, email: string) {
  const text = String(value ?? "").trim();
  return text || createOwnedUserDisplayName(email);
}

function guestContactError(code: "guest_contact_required" | "guest_contact_locked") {
  const messageKey =
    code === "guest_contact_required"
      ? "auth.support.apiSupport.guestCheckoutRoutes.guest.contact.is.required"
      : "auth.support.apiSupport.guestCheckoutRoutes.guest.contact.is.locked";
  return {
    error: {
      code,
      message: t(messageKey),
    },
  };
}

function accountSignInRequired() {
  return {
    error: {
      code: "account_sign_in_required",
      message: t("auth.support.apiSupport.guestCheckoutRoutes.sign.in.to.continue.checkout.with.this.email"),
    },
  };
}

function readBoundGuestContact(
  services: AuthServices,
  tokenRecord: Readonly<{ contact_email: string | null; contact_name: string | null }>,
) {
  const contactEmail = services.identity.normalizeEmail(String(tokenRecord.contact_email ?? ""));
  const contactName = String(tokenRecord.contact_name ?? "").trim();
  return contactEmail && contactName ? { contactEmail, contactName } : null;
}

function buildClaimContinuationLink(origin: unknown, paymentId: string, continuation: string) {
  const fallbackOrigin = "https://chasesets.com";
  let baseOrigin = fallbackOrigin;
  if (typeof origin === "string" && origin.trim()) {
    try {
      const parsedOrigin = new URL(origin.trim());
      if (parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "http:") {
        baseOrigin = parsedOrigin.origin;
      }
    } catch {
      baseOrigin = fallbackOrigin;
    }
  }
  const url = new URL(`/checkout/payments/${encodeURIComponent(paymentId)}`, baseOrigin);
  url.searchParams.set("claimContinuation", continuation);
  return url.toString();
}

function requireGuestCheckoutActor(actor: ResolvedActor | null) {
  if (!isGuestCheckoutActor(actor)) {
    return null;
  }

  return actor;
}

function readGuestCheckoutToken(request: Request) {
  return parseCookieHeader(request.headers.get("cookie")).get(AUTH_GUEST_CHECKOUT_COOKIE_NAME) ?? null;
}

function enforceGuestCheckoutClaimIpLimit(db: AuthServices["db"], request: Request) {
  return guestCheckoutClaimIpRateLimiter.check(db, publicClientRequestKey(request));
}

function enforceGuestCheckoutClaimAccountLimit(db: AuthServices["db"], accountId: string, qualifier = "account") {
  return guestCheckoutClaimAccountRateLimiter.check(db, `${qualifier}:${accountId || "unknown"}`);
}

function enforceGuestCheckoutContactReadIpLimit(db: AuthServices["db"], request: Request) {
  return guestCheckoutContactReadIpRateLimiter.check(db, publicClientRequestKey(request));
}

function enforceGuestCheckoutContactReadSessionLimit(db: AuthServices["db"], tokenHash: string) {
  return guestCheckoutContactReadSessionRateLimiter.check(db, tokenHash);
}

async function requireGuestCheckoutContext(services: AuthServices, request: Request, actor: ResolvedActor | null) {
  const guestActor = requireGuestCheckoutActor(actor);
  if (!guestActor) {
    return null;
  }

  const guestToken = readGuestCheckoutToken(request);
  if (!guestToken) {
    return null;
  }

  const tokenRecord = await getGuestCheckoutTokenByHash(services.db, services.auth.hashSecret(guestToken));
  if (!tokenRecord || tokenRecord.account_id !== guestActor.accountId) {
    return null;
  }

  return { actor: guestActor, guestToken, tokenRecord };
}

/**
 * The claiming person, and the Identity write that made them when the email had
 * no account yet. Null when that person is suspended.
 */
async function resolveClaimUser(
  services: AuthServices,
  identityMutations: ReturnType<typeof createIdentityMutations>,
  params: Readonly<{
    email: string;
    displayName: string;
  }>,
) {
  const existingUser = await services.identity.getUserByEmail(params.email);
  if (existingUser) {
    if (isUserUnavailable(existingUser)) return null;
    return { userId: existingUser.user_id, created: null, existingUser };
  }

  const created = await identityMutations.createUser({
    email: params.email,
    displayName: params.displayName,
  });
  return { userId: created.userId, created, existingUser: null };
}

/** The session, and the Identity write that made the person the account's owner. */
async function claimGuestAccountAndStartSession(
  services: AuthServices,
  identityMutations: ReturnType<typeof createIdentityMutations>,
  params: Readonly<{
    accountId: string;
    userId: string;
    evidence: SignInEvidence;
    authenticationMethod: "magic-link" | "passkey";
    context: ReturnType<typeof getBootstrapContext>;
  }>,
) {
  const membership = await identityMutations.claimGuestAccount({
    accountId: params.accountId,
    userId: params.userId,
    roleKey: "owner",
  });

  const authResult = await startInteractiveAuth(services, {
    userId: params.userId,
    evidence: params.evidence,
    accountId: params.accountId,
    authenticationMethod: params.authenticationMethod,
    context: params.context,
    membershipsOverride: [
      {
        membershipId: membership.membershipId,
        accountId: params.accountId,
        roleKey: "owner",
        status: "active",
        rolePermissions: ROLE_PERMISSIONS.owner,
      },
    ],
  });
  return { authResult, membership };
}

export function registerGuestCheckoutRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/guest-checkout/start", async (c) => {
    const limited = await guestCheckoutStartIpRateLimit.check(services.db, publicClientRequestKey(c.req.raw));
    if (limited) return limited;
    const identityMutations = createIdentityMutations(c);
    let account: Awaited<ReturnType<typeof identityMutations.createGuestAccount>>;
    try {
      account = await identityMutations.createGuestAccount({
        email: "",
        displayName: "Guest",
      });
    } catch (error) {
      const displayNameRejection = readIdentityDisplayNameRejection(error);
      if (displayNameRejection) return c.json(displayNameRejection, 400);
      throw error;
    }
    const tokenId = createId("cmd");
    const guestToken = services.auth.issueOpaqueToken("guest");
    const expiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).guestCheckoutTtlMs);

    await upsertGuestCheckoutToken(services.db, {
      tokenId,
      accountId: account.accountId,
      contactEmail: null,
      contactName: null,
      tokenHash: services.auth.hashSecret(guestToken),
      expiresAt,
    });

    return c.json(
      {
        accountId: account.accountId,
        guestToken,
        expiresAt,
      },
      201,
    );
  });

  app.post("/guest-checkout/contact", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const accountLimited = await enforceGuestCheckoutClaimAccountLimit(services.db, context.actor.accountId, "contact");
    if (accountLimited) {
      return accountLimited;
    }

    const body = await c.req.json();
    const contactEmail = services.identity.normalizeEmail(String(body.email ?? ""));
    const contactName = String(body.displayName ?? "").trim();
    if (!contactEmail || !contactName) {
      return c.json(guestContactError("guest_contact_required"), 400);
    }

    const requestedContact = { contactEmail, contactName };
    const currentContact = readBoundGuestContact(services, context.tokenRecord);
    if (currentContact) {
      if (currentContact.contactEmail === contactEmail && currentContact.contactName === contactName) {
        return c.json({ accountId: context.actor.accountId, ...requestedContact });
      }
      return c.json(guestContactError("guest_contact_locked"), 409);
    }

    const existingUser = await services.identity.getUserByEmail(contactEmail);
    if (existingUser) {
      return c.json(accountSignInRequired(), 409);
    }

    const tokenHash = services.auth.hashSecret(context.guestToken);
    const boundRecord = await bindGuestCheckoutContact(services.db, {
      tokenHash,
      accountId: context.actor.accountId,
      contactEmail,
      contactName,
    });
    if (boundRecord) {
      return c.json({ accountId: context.actor.accountId, ...requestedContact });
    }

    const latestRecord = await getGuestCheckoutTokenByHash(services.db, tokenHash);
    if (!latestRecord) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const latestContact = readBoundGuestContact(services, latestRecord);
    if (
      latestContact?.contactEmail === requestedContact.contactEmail &&
      latestContact.contactName === requestedContact.contactName
    ) {
      return c.json({ accountId: context.actor.accountId, ...requestedContact });
    }

    return c.json(guestContactError("guest_contact_locked"), 409);
  });

  // The checkout's own read of its Guest Contact. It answers only from the caller's own guest
  // checkout token record: the bound email and name, or nulls. It never looks up an email or
  // another account, so it reveals nothing the caller did not bind itself.
  app.get("/guest-checkout/contact", async (c) => {
    const ipLimited = await enforceGuestCheckoutContactReadIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const sessionLimited = await enforceGuestCheckoutContactReadSessionLimit(
      services.db,
      services.auth.hashSecret(context.guestToken),
    );
    if (sessionLimited) {
      return sessionLimited;
    }

    const contact = readBoundGuestContact(services, context.tokenRecord);
    return c.json({
      contactEmail: contact?.contactEmail ?? null,
      contactName: contact?.contactName ?? null,
    });
  });

  app.post("/guest-checkout/exit", async (c) => {
    const guestToken = readGuestCheckoutToken(c.req.raw);
    if (guestToken) {
      await revokeGuestCheckoutTokenByHash(services.db, services.auth.hashSecret(guestToken));
    }

    return c.json({ status: "guest-checkout-ended" });
  });

  app.post("/guest-checkout/claim-context", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const accountLimited = await enforceGuestCheckoutClaimAccountLimit(services.db, context.actor.accountId, "context");
    if (accountLimited) {
      return accountLimited;
    }

    const body = await c.req.json().catch(() => ({}));
    const contact = readBoundGuestContact(services, context.tokenRecord);
    return c.json({
      accountId: context.actor.accountId,
      paymentId: String(body.paymentId ?? ""),
      contactEmail: contact?.contactEmail ?? null,
      contactName: contact?.contactName ?? null,
    });
  });

  app.post("/guest-checkout/claim-link/request", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const body = await c.req.json();
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const accountLimited = await enforceGuestCheckoutClaimAccountLimit(services.db, context.actor.accountId, "link");
    if (accountLimited) {
      return accountLimited;
    }

    const contact = readBoundGuestContact(services, context.tokenRecord);
    if (!contact) {
      return c.json(guestContactError("guest_contact_required"), 400);
    }
    const email = contact.contactEmail;
    const displayName = contact.contactName;
    const tokenId = createId("cmd");
    const token = services.auth.issueOpaqueToken("claim");
    const continuation = services.auth.issueOpaqueToken("claim-continuation");
    const expiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).magicLinkTtlMs);
    const paymentId = String(body.paymentId ?? "").trim();
    const claimLink = buildClaimContinuationLink(body.origin, paymentId, continuation);

    await insertGuestCheckoutClaimToken(services.db, {
      tokenId,
      accountId: context.actor.accountId,
      paymentId,
      email,
      displayName,
      tokenHash: services.auth.hashSecret(token),
      continuationHash: services.auth.hashSecret(continuation),
      expiresAt,
    });

    await services.notificationOutbox.enqueueNotification({
      message: mapGuestCheckoutClaimLinkRequestedToNotification({
        email,
        claimLink,
        correlationId: getBootstrapContext(c).trace?.traceId ?? tokenId,
        idempotencyKey: `auth:guest-checkout-claim-link:${tokenId}`,
      }),
      source: {
        sourceEventId: tokenId,
        sourceGlobalPosition: "0",
        projectionName: GUEST_CHECKOUT_CLAIM_LINK_NOTIFICATION_PROJECTION,
        occurredAt: new Date().toISOString(),
      },
      maxAttempts: 3,
    });

    return c.json({ tokenId, token, expiresAt });
  });

  app.post("/guest-checkout/claim-with-magic-link", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const body = await c.req.json();
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const accountLimited = await enforceGuestCheckoutClaimAccountLimit(
      services.db,
      context.actor.accountId,
      "magic-link",
    );
    if (accountLimited) {
      return accountLimited;
    }

    const contact = readBoundGuestContact(services, context.tokenRecord);
    if (!contact) {
      return c.json(guestContactError("guest_contact_required"), 400);
    }
    // Only the emailed continuation proves the mailbox, so only it may claim for somebody who has a User.
    if (await services.identity.getUserByEmail(contact.contactEmail)) return c.json(accountSignInRequired(), 409);
    const identityMutations = createIdentityMutations(c);
    const record = await consumeGuestCheckoutClaimToken(services.db, {
      tokenHash: services.auth.hashSecret(String(body.token ?? "")),
      accountId: context.actor.accountId,
      paymentId: String(body.paymentId ?? "").trim(),
      email: contact.contactEmail,
    });
    if (!record) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.claim.link.is.invalid.or.expired") }, 401);
    }

    const displayName = normalizeDisplayName(body.displayName, record.email);
    const evidence = { since: await readSignInClock(services.db) };
    const claimant = await resolveClaimUser(services, identityMutations, {
      email: record.email,
      displayName,
    });
    if (!claimant) return c.json(userUnavailable(), 403);
    const { userId, created } = claimant;
    // Somebody became a User with this email since the check above.
    if (!created) return c.json(accountSignInRequired(), 409);

    const { authResult, membership } = await claimGuestAccountAndStartSession(services, identityMutations, {
      accountId: context.actor.accountId,
      userId,
      evidence,
      authenticationMethod: "magic-link",
      context: getBootstrapContext(c),
    });
    await revokeGuestCheckoutTokenByHash(services.db, services.auth.hashSecret(context.guestToken));

    return jsonWithMutationReceipts(c, authResult, 200, [created, membership]);
  });

  app.post("/guest-checkout/claim-with-continuation", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const body = await c.req.json();
    const paymentId = String(body.paymentId ?? "").trim();
    const continuation = String(body.continuation ?? "").trim();
    const continuationLimited = await enforceGuestCheckoutClaimAccountLimit(
      services.db,
      `${paymentId}:${continuation}`,
      "continuation",
    );
    if (continuationLimited) {
      return continuationLimited;
    }
    const identityMutations = createIdentityMutations(c);
    const record = await consumeGuestCheckoutClaimContinuationToken(services.db, {
      continuationHash: services.auth.hashSecret(continuation),
      paymentId,
    });
    if (!record) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.claim.link.is.invalid.or.expired") }, 401);
    }

    const claimant = await resolveClaimUser(services, identityMutations, {
      email: record.email,
      displayName: normalizeDisplayName(record.display_name, record.email),
    });
    if (!claimant) return c.json(userUnavailable(), 403);
    const { userId, created, existingUser } = claimant;
    if (existingUser && (await isSignInMethodSwitchedOff(identityMutations, userId, "magic-link"))) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.claim.link.is.invalid.or.expired") }, 401);
    }
    const began = { since: await readSignInClock(services.db) };
    // The emailed link proves the address, for a person who has a User as for one just made.
    const firstProof = existingUser
      ? await applyFirstProof(services, identityMutations, {
          userId,
          contact: { type: "email", value: services.identity.normalizeEmail(record.email) },
          verified: isEmailVerified(existingUser, record.email),
          actor: c.var.actor,
          context: getBootstrapContext(c),
        })
      : null;
    if (firstProof?.outcome === "refused") return c.json(userUnavailable(), 403);
    const verifiedEmail = await identityMutations.verifyEmailContactMethod({ userId, email: record.email });

    const { authResult, membership } = await claimGuestAccountAndStartSession(services, identityMutations, {
      accountId: record.account_id,
      userId,
      evidence: firstProof ?? began,
      authenticationMethod: "magic-link",
      context: getBootstrapContext(c),
    });
    await revokeGuestCheckoutTokensForAccount(services.db, record.account_id);

    return jsonWithMutationReceipts(c, withFirstProof(authResult, firstProof), 200, [
      created,
      verifiedEmail,
      membership,
    ]);
  });

  app.post("/guest-checkout/claim-with-passkey", async (c) => {
    const ipLimited = await enforceGuestCheckoutClaimIpLimit(services.db, c.req.raw);
    if (ipLimited) {
      return ipLimited;
    }
    const body = await c.req.json();
    const context = await requireGuestCheckoutContext(services, c.req.raw, c.var.actor);
    if (!context) {
      return c.json({ error: t("auth.support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required") }, 401);
    }
    const accountLimited = await enforceGuestCheckoutClaimAccountLimit(services.db, context.actor.accountId, "passkey");
    if (accountLimited) {
      return accountLimited;
    }

    const contact = readBoundGuestContact(services, context.tokenRecord);
    if (!contact) {
      return c.json(guestContactError("guest_contact_required"), 400);
    }
    const identityMutations = createIdentityMutations(c);
    const email = contact.contactEmail;
    const displayName = normalizeDisplayName(body.displayName, email);
    if (await services.identity.getUserByEmail(email)) return c.json(accountSignInRequired(), 409);
    const challenge = await consumeChallenge(services.db, {
      challengeId: String(body.challengeId ?? ""),
      purpose: "passkey-register",
      challengeValue: String(body.challenge ?? ""),
    });
    if (!challenge || challenge.email !== email) {
      return c.json(
        { error: t("auth.support.apiSupport.guestCheckoutRoutes.passkey.challenge.is.invalid.or.expired") },
        401,
      );
    }

    const verifiedPasskey = await verifyPasskeyRegistration(c.req.raw, {
      webauthnResponse: body.webauthnResponse,
      expectedChallenge: challenge.challenge_value,
      externalCredentialId: typeof body.externalCredentialId === "string" ? body.externalCredentialId : null,
    });
    if (!verifiedPasskey) {
      return c.json(
        { error: t("auth.support.apiSupport.guestCheckoutRoutes.passkey.challenge.is.invalid.or.expired") },
        401,
      );
    }

    const evidence = { since: await readSignInClock(services.db) };
    const claimant = await resolveClaimUser(services, identityMutations, {
      email,
      displayName,
    });
    if (!claimant) return c.json(userUnavailable(), 403);
    const { userId, created } = claimant;
    // Somebody became a User with this email since the check above.
    if (!created) return c.json(accountSignInRequired(), 409);
    if (challenge.user_id && challenge.user_id !== userId) {
      return c.json(
        { error: t("auth.support.apiSupport.guestCheckoutRoutes.passkey.challenge.does.not.match.this.email") },
        401,
      );
    }

    const credentialId = createId("crd");
    const passkeyCredential = await identityMutations.registerPasskeyCredential({
      userId,
      credentialId,
    });
    await writeSignInCredential(services.pool, { userId, evidence }, (db) =>
      upsertPasskeyCredential(db, {
        credentialId,
        userId,
        externalCredentialId: verifiedPasskey.externalCredentialId,
        label: String(body.label ?? "Passkey"),
        publicKey: verifiedPasskey.publicKey,
        signCount: verifiedPasskey.signCount,
        credentialDeviceType: verifiedPasskey.credentialDeviceType,
        credentialBackedUp: verifiedPasskey.credentialBackedUp,
      }),
    );

    const { authResult, membership } = await claimGuestAccountAndStartSession(services, identityMutations, {
      accountId: context.actor.accountId,
      userId,
      evidence,
      authenticationMethod: "passkey",
      context: getBootstrapContext(c),
    });
    await revokeGuestCheckoutTokenByHash(services.db, services.auth.hashSecret(context.guestToken));

    return jsonWithMutationReceipts(c, authResult, 200, [created, passkeyCredential, membership]);
  });
}
