import { currentAuthSessionIdOf } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import { endStartedSignIn } from "../../features/sign-in/api/other-sign-ins";
import {
  changePassword,
  confirmPassword,
  type PasswordChangeRefusal,
} from "../../features/sign-in/api/password-change";
import { createAuthRateLimitPair } from "../../features/sign-in/api/rate-limits";
import { getPasswordCredentialByUserId, readSignInClock, upgradePasswordCredentialHash } from "../auth-support/store";
import { startInteractiveAuth, type AuthServices } from "../runtime-support/services";
import { isUserUnavailable } from "../runtime-support/user-availability";
import {
  authenticationRequired,
  createIdentityMutations,
  getBootstrapContext,
  getRequiredContext,
  isFromOwnOrigin,
  jsonWithMutationReceipts,
  marketplacePageOrigin,
  userUnavailable,
  weakPassword,
  type AuthApiApp,
} from "./support";

const passwordSignInFailureRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.sign-in.identifier-failures",
    rule: { max: 5, windowMs: 5 * 60 * 1000 },
  },
  ip: {
    surface: "auth.sign-in.ip-failures",
    rule: { max: 5, windowMs: 5 * 60 * 1000 },
  },
});

const passwordChangeFailureRateLimits = createAuthRateLimitPair({
  identifier: {
    surface: "auth.password-change.user-failures",
    rule: { max: 5, windowMs: 5 * 60 * 1000 },
  },
  ip: {
    surface: "auth.password-change.ip-failures",
    rule: { max: 5, windowMs: 5 * 60 * 1000 },
  },
});

function passwordChangeRefusal(code: PasswordChangeRefusal) {
  switch (code) {
    case "session_required":
      return { status: 403, message: t("auth.support.apiSupport.passwordRoutes.change.sessionRequired") } as const;
    case "new_password_required":
      return { status: 400, message: t("auth.support.apiSupport.passwordRoutes.change.newRequired") } as const;
    case "recent_sign_in_required":
      return { status: 403, message: t("auth.support.apiSupport.passwordRoutes.change.recentRequired") } as const;
    case "current_password_required":
      return { status: 403, message: t("auth.support.apiSupport.passwordRoutes.change.currentRequired") } as const;
    case "current_password_incorrect":
      return { status: 403, message: t("auth.support.apiSupport.passwordRoutes.change.currentIncorrect") } as const;
    case "new_password_unchanged":
      return { status: 400, message: t("auth.support.apiSupport.passwordRoutes.change.unchanged") } as const;
    case "password_change_conflict":
      return { status: 409, message: t("auth.support.apiSupport.passwordRoutes.change.conflict") } as const;
    case "password_too_short":
    case "password_too_common":
      return { status: 400, message: weakPassword(code).error.message } as const;
  }
}

function passwordNeedsConfirmation() {
  return {
    error: {
      code: "password_needs_confirmation",
      message: t("auth.support.apiSupport.passwordRoutes.needsConfirmation"),
    },
  };
}

function signInIdentifierKey(email: string) {
  return `email:${email || "unknown"}`;
}

export function registerPasswordRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/password-sign-in", async (c) => {
    const body = await c.req.json();
    const email = services.identity.normalizeEmail(String(body.email ?? ""));
    const identifierKey = signInIdentifierKey(email);
    const rateLimitResponse = await passwordSignInFailureRateLimits.check(services.db, c.req.raw, identifierKey);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const { evidence, user, passwordCredential, verification, switchedOff } =
      await passwordSignInFailureRateLimits.judge(
        services.db,
        c.req.raw,
        identifierKey,
        async () => {
          const evidence = { since: await readSignInClock(services.db) };
          const user = await services.identity.getUserByEmail(email);
          const passwordCredential = user ? await getPasswordCredentialByUserId(services.db, user.user_id) : null;
          const verification = await services.auth.verifyPassword(
            String(body.password ?? ""),
            passwordCredential?.secret_hash ?? null,
          );
          const switchedOff =
            user !== null &&
            verification.valid &&
            (await isSignInMethodSwitchedOff(createIdentityMutations(c), user.user_id, "password"));
          return { evidence, user, passwordCredential, verification, switchedOff };
        },
        // A right password that is switched off counts as a wrong one, so that the limit does not tell them apart.
        (outcome) => !outcome.user || !outcome.passwordCredential || !outcome.verification.valid || outcome.switchedOff,
      );
    if (!user || !passwordCredential || !verification.valid || switchedOff) {
      return c.json({ error: t("auth.support.apiSupport.passwordRoutes.invalid.email.or.password") }, 401);
    }

    if (isUserUnavailable(user)) return c.json(userUnavailable(), 403);
    // Told only to somebody who knows the password: a first proof set it aside until its person confirms it.
    if (passwordCredential.set_aside_at) return c.json(passwordNeedsConfirmation(), 403);

    // Transparent migration: a successful verify against a legacy SHA-256 (or
    // older scrypt-cost) hash yields an upgraded, salted hash to persist so the
    // credential strengthens on this sign-in with no user-visible reset.
    if (verification.upgradedHash) {
      await upgradePasswordCredentialHash(services.db, {
        credentialId: passwordCredential.credential_id,
        verifiedHash: passwordCredential.secret_hash,
        upgradedHash: verification.upgradedHash,
      });
    }

    const authResult = await startInteractiveAuth(services, {
      userId: user.user_id,
      evidence,
      accountId: typeof body.accountId === "string" ? body.accountId : undefined,
      authenticationMethod: "password",
      context: getBootstrapContext(c),
    });

    // A password change ends the Sessions it can see. If the password changed
    // while this sign-in was starting its own, this sign-in ends it itself.
    const current = await getPasswordCredentialByUserId(services.db, user.user_id);
    const unchanged =
      current !== null &&
      !current.set_aside_at &&
      (current.secret_hash === passwordCredential.secret_hash ||
        (await services.auth.verifyPassword(String(body.password), current.secret_hash)).valid);
    if (!unchanged) {
      await endStartedSignIn(services, authResult, getBootstrapContext(c));
      return c.json({ error: t("auth.support.apiSupport.passwordRoutes.invalid.email.or.password") }, 401);
    }

    return c.json(authResult);
  });

  app.get("/password", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = c.var.actor;
    if (!actor) return c.json(authenticationRequired(), 401);
    if (!currentAuthSessionIdOf(actor) || actor.agentGrant) {
      const { status, message } = passwordChangeRefusal("session_required");
      return c.json({ error: { code: "session_required", message } }, status);
    }
    const stored = await getPasswordCredentialByUserId(services.db, actor.userId);
    return c.json({ status: !stored ? "none" : stored.set_aside_at ? "needs-confirmation" : "active" });
  });

  app.post("/password/confirm", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!isFromOwnOrigin(c.req.raw)) {
      const message = t("auth.support.apiSupport.passwordRoutes.change.crossSite");
      return c.json({ error: { code: "cross_site_request", message } }, 403);
    }
    const actor = c.var.actor;
    if (!actor) return c.json(authenticationRequired(), 401);
    // The same budget as a password change: both answer whether a password is right.
    const userKey = `user:${actor.userId}`;
    const rateLimitResponse = await passwordChangeFailureRateLimits.check(services.db, c.req.raw, userKey);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await c.req.json().catch(() => null);
    const outcome = await passwordChangeFailureRateLimits.judge(
      services.db,
      c.req.raw,
      userKey,
      () => confirmPassword(services, { actor, password: typeof body?.password === "string" ? body.password : "" }),
      (it) => it === "current_password_incorrect",
    );
    if (outcome !== "confirmed") {
      const { status, message } = passwordChangeRefusal(outcome);
      return c.json({ error: { code: outcome, message } }, status);
    }
    return c.json({ status: "active" });
  });

  app.post("/password", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!isFromOwnOrigin(c.req.raw)) {
      return c.json(
        {
          error: {
            code: "cross_site_request",
            message: t("auth.support.apiSupport.passwordRoutes.change.crossSite"),
          },
        },
        403,
      );
    }

    const actor = c.var.actor;
    if (!actor) return c.json(authenticationRequired(), 401);

    const userKey = `user:${actor.userId}`;
    const rateLimitResponse = await passwordChangeFailureRateLimits.check(services.db, c.req.raw, userKey);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    const body = await c.req.json().catch(() => null);
    const result = await passwordChangeFailureRateLimits.judge(
      services.db,
      c.req.raw,
      userKey,
      () =>
        changePassword(services, {
          actor,
          currentPassword:
            typeof body?.currentPassword === "string" && body.currentPassword ? body.currentPassword : null,
          newPassword: typeof body?.newPassword === "string" ? body.newPassword : "",
          pageOrigin: marketplacePageOrigin(c.req.raw),
          context: getRequiredContext(c),
          identity: createIdentityMutations(c),
        }),
      (it) => it.kind === "refused" && it.code === "current_password_incorrect",
    );
    if (result.kind === "refused") {
      const { status, message } = passwordChangeRefusal(result.code);
      return c.json({ error: { code: result.code, message } }, status);
    }

    return jsonWithMutationReceipts(c, { endedSessionCount: result.endedSessionCount }, 200, [result.credential]);
  });
}
