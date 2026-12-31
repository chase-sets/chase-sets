import { publicClientRequestKey } from "@chase-sets/http/rate-limit";
import { createId } from "@chase-sets/primitives/typed-ids";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import {
  insertCreatedAuthIdentityAccountMirror,
  upsertActiveAuthIdentityMembershipMirror,
  upsertRegisteredAuthIdentityUserMirror,
} from "../auth-support/identity-projection";
import { createAuthRateLimit } from "../../features/sign-in/api/rate-limits";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import { passwordWeakness } from "../../features/sign-in/domain/password-strength";
import {
  getPasswordCredentialByUserId,
  readSignInClock,
  upsertPasswordCredential,
  writeSignInCredential,
} from "../auth-support/store";
import { startInteractiveAuth, type AuthServices } from "../runtime-support/services";
import {
  createIdentityMutations,
  emailAlreadyTaken,
  getBootstrapContext,
  jsonWithMutationReceipts,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  weakPassword,
  type AuthApiApp,
} from "./support";
import { requireRegistrationAdmission } from "./registration-gates";

const registrationIpRateLimiter = createAuthRateLimit("auth.register.ip", {
  max: 3,
  windowMs: 60 * 60 * 1000,
});

export function registerRegistrationRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/register", async (c) => {
    const body = await c.req.json();
    // Refused before the limit counts it: three tries an hour are few for someone choosing a password.
    const weakness = body.password ? passwordWeakness(String(body.password)) : null;
    if (weakness) return c.json(weakPassword(weakness), 400);

    const rateLimitResponse = await registrationIpRateLimiter.check(services.db, publicClientRequestKey(c.req.raw));
    if (rateLimitResponse) return rateLimitResponse;

    const email = services.identity.normalizeEmail(String(body.email ?? ""));
    const admission = await requireRegistrationAdmission(services, email);
    if (!admission.ok) {
      return c.json(admission.failure.body, admission.failure.status);
    }

    const identityMutations = createIdentityMutations(c);
    const existingUser = await services.identity.getUserByEmail(email);
    if (existingUser) {
      // The one conflict this route owns: the server-normalized email already
      // belongs to an account. Identity's display-name, operation and mutation
      // conflicts below keep their own codes.
      return c.json(emailAlreadyTaken(), 409);
    }
    const evidence = { since: await readSignInClock(services.db) };

    let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>>;
    try {
      identity = await identityMutations.createPersonalIdentity({
        email,
        displayName: String(body.displayName ?? ""),
        givenName: body.givenName ? String(body.givenName) : undefined,
        familyName: body.familyName ? String(body.familyName) : undefined,
        // The submission the caller brought, forwarded verbatim. This route is
        // the one that takes identity fields straight from an arbitrary client,
        // so it never mints on the caller's behalf -- a registration that
        // arrives without a resolution is rejected, whatever expression form
        // built the request.
        registrationConsent: body.registrationConsent,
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

    let passwordCredentialId: string | null = null;
    let passwordCredentialResult: Awaited<ReturnType<typeof identityMutations.enablePasswordCredential>> | null = null;
    if (identity.userExisted) {
      // Somebody registered this email a moment ago. Only the password they chose shows that it is the same person.
      const stored = await getPasswordCredentialByUserId(services.db, identity.userId);
      const { valid } = await services.auth.verifyPassword(String(body.password ?? ""), stored?.secret_hash ?? null);
      if (!stored || stored.set_aside_at || !valid) return c.json(emailAlreadyTaken(), 409);
      if (await isSignInMethodSwitchedOff(identityMutations, identity.userId, "password")) {
        return c.json(emailAlreadyTaken(), 409);
      }
      passwordCredentialId = stored.credential_id;
    } else if (body.password) {
      passwordCredentialId = createId("crd");
      passwordCredentialResult = await identityMutations.enablePasswordCredential({
        userId: identity.userId,
        credentialId: passwordCredentialId,
      });
      const credential = {
        credentialId: passwordCredentialId,
        userId: identity.userId,
        secretHash: await services.auth.hashPassword(String(body.password)),
      };
      await writeSignInCredential(services.pool, { userId: identity.userId, evidence }, (db) =>
        upsertPasswordCredential(db, credential),
      );
    }

    const registeredAt = new Date().toISOString();
    await insertCreatedAuthIdentityAccountMirror(services.db, {
      accountId: identity.accountId,
      displayName: String(body.displayName ?? "").trim() || email,
    });
    await upsertRegisteredAuthIdentityUserMirror(services.db, {
      userId: identity.userId,
      displayName: String(body.displayName ?? ""),
      givenName: body.givenName ? String(body.givenName) : "",
      familyName: body.familyName ? String(body.familyName) : "",
      email,
      authMethods: body.password ? ["password"] : [],
      passwordCredentialId,
      updatedAt: registeredAt,
    });

    await upsertActiveAuthIdentityMembershipMirror(services.db, {
      membershipId: identity.membershipId,
      userId: identity.userId,
      accountId: identity.accountId,
      roleKey: "owner",
      updatedAt: registeredAt,
    });

    const authResult = await startInteractiveAuth(services, {
      userId: identity.userId,
      evidence,
      accountId: identity.accountId,
      authenticationMethod: body.password ? "password" : "magic-link",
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

    return jsonWithMutationReceipts(
      c,
      {
        ...authResult,
        accountId: identity.accountId,
      },
      201,
      [identity, passwordCredentialResult],
    );
  });
}
