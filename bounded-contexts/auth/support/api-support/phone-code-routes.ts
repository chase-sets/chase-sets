import { t } from "@chase-sets/localization";
import { applyFirstProof, withFirstProof } from "../../features/sign-in/api/first-proof";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import { createId } from "@chase-sets/primitives/typed-ids";
import { randomInt } from "node:crypto";
import { authSecurityLifetimesOf, createExpiryTimestamp } from "../../features/sessions/domain/auth-flow";
import { createAuthRateLimitPair } from "../../features/sign-in/api/rate-limits";
import { mapPhoneCodeRequestedToNotification } from "../../features/sessions/integrations/notifications/notification-intents";
import { insertCreatedAuthIdentityAccountMirror, normalizeAuthPhoneNumber } from "../auth-support/identity-projection";
import {
  insertPhoneCodeToken,
  readSignInClock,
  restorePhoneCodeToken,
  verifyPhoneCodeToken,
} from "../auth-support/store";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import { startInteractiveAuth, type AuthServices } from "../runtime-support/services";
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
} from "./support";
import { requireRegistrationAdmission } from "./registration-gates";
import { missingPhoneResponse } from "./phone-code-errors";

const PHONE_CODE_NOTIFICATION_PROJECTION = "auth-phone-code-notification-intent";
const PHONE_CODE_MAX_FAILED_ATTEMPTS = 5;

const phoneCodeRequestRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.phone-code.request.identifier",
    rule: { max: 3, windowMs: 60 * 60 * 1000 },
  },
  ip: {
    surface: "auth.phone-code.request.ip",
    rule: { max: 10, windowMs: 60 * 60 * 1000 },
  },
});

const phoneCodeConsumeRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.phone-code.consume.identifier",
    rule: { max: PHONE_CODE_MAX_FAILED_ATTEMPTS, windowMs: 10 * 60 * 1000 },
  },
  ip: {
    surface: "auth.phone-code.consume.ip",
    rule: { max: 10, windowMs: 10 * 60 * 1000 },
  },
});

function normalizePhoneCode(value: unknown) {
  return String(value ?? "")
    .trim()
    .replace(/[\s-]+/g, "");
}

export function registerPhoneCodeRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/phone-code/request", async (c) => {
    const body = await c.req.json();
    const phone = normalizeAuthPhoneNumber(String(body.phone ?? ""));
    if (!phone) {
      return c.json(missingPhoneResponse(), 400);
    }
    const rateLimitResponse = await phoneCodeRequestRateLimits.check(services.db, c.req.raw, `phone:${phone}`);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const user = await services.identity.getUserByPhone(phone);
    if (!user) {
      const admission = await requireRegistrationAdmission(services, null);
      if (!admission.ok) {
        return c.json(admission.failure.body, admission.failure.status);
      }
    }

    const tokenId = createId("cmd");
    const code = createPhoneCode();
    const expiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).challengeTtlMs);

    await insertPhoneCodeToken(services.db, {
      tokenId,
      userId: user?.user_id ?? null,
      phone,
      codeHash: services.auth.hashSecret(createPhoneCodeSecret(phone, code)),
      deliveryCode: code,
      expiresAt,
    });

    await services.notificationOutbox.enqueueNotification({
      message: mapPhoneCodeRequestedToNotification({
        phone,
        code,
        correlationId: getBootstrapContext(c).trace?.traceId ?? tokenId,
        idempotencyKey: `auth:phone-code:${tokenId}`,
      }),
      source: {
        sourceEventId: tokenId,
        sourceGlobalPosition: "0",
        projectionName: PHONE_CODE_NOTIFICATION_PROJECTION,
        occurredAt: new Date().toISOString(),
      },
      maxAttempts: 3,
    });

    return c.json({ tokenId, phone, expiresAt });
  });

  app.post("/phone-code/consume", async (c) => {
    const body = await c.req.json();
    const identityMutations = createIdentityMutations(c);
    const tokenId = String(body.tokenId ?? "").trim();
    const phone = normalizeAuthPhoneNumber(String(body.phone ?? ""));
    const code = normalizePhoneCode(body.code);
    if (!phone || !code) {
      if (!phone) return c.json(missingPhoneResponse(), 400);
      return c.json({ error: t("auth.support.apiSupport.phoneCodeRoutes.phone.and.code.are.required") }, 400);
    }
    const rateLimitResponse = await phoneCodeConsumeRateLimits.check(services.db, c.req.raw, `phone:${phone}`);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const verification = await verifyPhoneCodeToken(services.db, {
      tokenId,
      phone,
      codeHash: services.auth.hashSecret(createPhoneCodeSecret(phone, code)),
      maxFailedAttempts: PHONE_CODE_MAX_FAILED_ATTEMPTS,
    });
    const refuseCode = () =>
      c.json({ error: t("auth.support.apiSupport.phoneCodeRoutes.phone.code.is.invalid.or.has") }, 401);
    if (verification.status === "rejected") return refuseCode();
    const record = verification.token;

    // The code proves the phone, whether the person is new, known, or made a moment ago.
    const provePhone = (userId: string, verified: boolean) =>
      applyFirstProof(services, identityMutations, {
        userId,
        contact: { type: "phone", value: record.phone },
        verified,
        actor: c.var.actor,
        context: getBootstrapContext(c),
      });

    const user = record.user_id
      ? await services.identity.getUser(record.user_id)
      : await services.identity.getUserByPhone(record.phone);

    if (!user) {
      const began = { since: await readSignInClock(services.db) };
      const admission = await requireRegistrationAdmission(services, null);
      if (!admission.ok) {
        return c.json(admission.failure.body, admission.failure.status);
      }

      let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>>;
      try {
        identity = await identityMutations.createPersonalIdentity({
          phone: record.phone,
          displayName:
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName.trim()
              : createOwnedUserDisplayName(record.phone),
          registrationConsent: await registrationConsentFrom(body.registrationConsent, identityMutations),
        });
      } catch (error) {
        const displayNameRejection = readIdentityDisplayNameRejection(error);
        if (displayNameRejection) return c.json(displayNameRejection, 400);
        const consentRejection = readRegistrationConsentRejection(error);
        if (consentRejection) {
          // Nothing was made: the same code works again once the person has seen and answered the terms.
          await restorePhoneCodeToken(services.db, record.token_id);
          return c.json(consentRejection, 400);
        }

        const conflict = readIdentityMutationConflict(error);
        if (conflict) {
          return c.json(conflict, 409);
        }

        throw error;
      }
      if (identity.userExisted && (await isSignInMethodSwitchedOff(identityMutations, identity.userId, "sms-code"))) {
        return refuseCode();
      }
      const firstProof = identity.userExisted ? await provePhone(identity.userId, false) : null;
      if (firstProof?.outcome === "refused") return c.json(userUnavailable(), 403);
      await insertCreatedAuthIdentityAccountMirror(services.db, {
        accountId: identity.accountId,
        displayName:
          typeof body.displayName === "string" && body.displayName.trim()
            ? body.displayName.trim()
            : createOwnedUserDisplayName(record.phone),
      });
      const authResult = await startInteractiveAuth(services, {
        userId: identity.userId,
        evidence: firstProof ?? began,
        accountId: identity.accountId,
        authenticationMethod: "sms-code",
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

      return jsonWithMutationReceipts(c, withFirstProof(authResult, firstProof), 200, [identity]);
    }

    if (isUserUnavailable(user)) return c.json(userUnavailable(), 403);
    if (await isSignInMethodSwitchedOff(identityMutations, user.user_id, "sms-code")) return refuseCode();

    const phoneContact = (
      user.contact_methods as readonly { type?: unknown; value?: unknown; verifiedAt?: unknown }[]
    ).find((method) => method.type === "phone" && method.value === record.phone);
    const firstProof = await provePhone(user.user_id, Boolean(phoneContact?.verifiedAt));
    if (firstProof.outcome === "refused") return c.json(userUnavailable(), 403);
    if (!phoneContact?.verifiedAt) {
      await identityMutations.verifyPhoneContactMethod({ userId: user.user_id, phone: record.phone });
    }

    if (!user.auth_methods.includes("sms-code")) {
      await identityMutations.enableSmsCode({ userId: user.user_id });
    }

    const authResult = await startInteractiveAuth(services, {
      userId: user.user_id,
      evidence: firstProof,
      accountId: typeof body.accountId === "string" ? body.accountId : undefined,
      authenticationMethod: "sms-code",
      context: getBootstrapContext(c),
    });

    return c.json(withFirstProof(authResult, firstProof));
  });
}

function createPhoneCode() {
  return String(randomInt(100000, 1000000));
}

function createPhoneCodeSecret(phone: string, code: string) {
  return `${phone}:${code}`;
}
