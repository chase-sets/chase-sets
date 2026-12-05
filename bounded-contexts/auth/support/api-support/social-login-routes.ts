import { t } from "@chase-sets/localization";
import { isSocialLoginProviderKey } from "@chase-sets/auth-context";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import {
  authSecurityLifetimesOf,
  createExpiryTimestamp,
  type AuthMethod,
} from "../../features/sessions/domain/auth-flow";
import {
  appendAccountSelectionCookie,
  appendSessionCookie,
  clearAccountSelectionCookie,
  createRedirectResponse,
} from "../auth-support/http";
import { consumeSocialLoginState, insertSocialLoginState } from "../auth-support/store";
import { getSafeSameSitePath } from "../auth-support/same-site-path";
import {
  AdminWorkspaceEligibilityError,
  listEligibleAdminWorkspaceMemberships,
  startAdminWorkspaceAuth,
  startInteractiveAuth,
  type AuthServices,
} from "../runtime-support/services";
import type { SocialLoginProviderName } from "../social-login-support/providers";
import {
  createIdentityMutations,
  createOwnedUserDisplayName,
  getBootstrapContext,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  resolveUnaffirmedRegistrationConsent,
  type AuthApiApp,
  type AuthApiEnv,
} from "./support";
import type { Context } from "hono";
import type { SocialLoginSubjectResolution } from "@chase-sets/identity/server";
import { requireRegistrationAdmission } from "./registration-gates";
import type { SocialLoginErrorCode } from "../route-support/social-login-errors";
import {
  readAdminSocialDestination,
  resolveAdminSocialDestination,
  type AdminSocialSurface,
} from "../social-login-support/admin-destination";

const SOCIAL_LOGIN_SIGN_IN_FALLBACK_PATH = "/sign-in";
const SOCIAL_LOGIN_REGISTRATION_FALLBACK_PATH = "/register";
const SOCIAL_LOGIN_SUCCESS_PATH = "/account";
const SOCIAL_LOGIN_ACCOUNT_SELECTION_PATH = "/account/select";
const ADMIN_SIGN_IN_FALLBACK_PATH = "/access/sign-in";
const ADMIN_ACCOUNT_SELECTION_PATH = "/access/account-select";

type SocialLoginJourney = "sign-in" | "registration" | "admin" | "link";

const isSocialLoginProviderName = isSocialLoginProviderKey satisfies (
  value: string,
) => value is SocialLoginProviderName;

function ordinaryJourney(value: string | null): Exclude<SocialLoginJourney, "admin"> {
  return value === "registration" || value === "link" ? value : "sign-in";
}

function getSocialLoginProvider(services: AuthServices, providerName: string) {
  return services.socialLoginProviders.find((provider) => provider.providerName === providerName);
}

function buildPublicOrigin(request: Request) {
  return resolvePublicRequestOrigin(request);
}

function buildSocialRedirectUri(request: Request, providerName: string) {
  return new URL(`/api/auth/social/${providerName}/callback`, buildPublicOrigin(request)).toString();
}

function getFallbackPath(journey: SocialLoginJourney) {
  if (journey === "admin") {
    return ADMIN_SIGN_IN_FALLBACK_PATH;
  }
  return journey === "registration" ? SOCIAL_LOGIN_REGISTRATION_FALLBACK_PATH : SOCIAL_LOGIN_SIGN_IN_FALLBACK_PATH;
}

function getAccountSelectionPath(journey: SocialLoginJourney) {
  if (journey === "admin") {
    return ADMIN_ACCOUNT_SELECTION_PATH;
  }

  return SOCIAL_LOGIN_ACCOUNT_SELECTION_PATH;
}

function redirectToFallback(code: SocialLoginErrorCode, journey: SocialLoginJourney = "sign-in", returnTo?: string) {
  const url = new URL(getFallbackPath(journey), "https://chase-sets.local");
  url.searchParams.set("socialLoginError", code);
  if (returnTo) {
    url.searchParams.set("returnTo", returnTo);
  }
  return createRedirectResponse(`${url.pathname}${url.search}`);
}

function buildSocialLoginLinkStartPath(providerName: SocialLoginProviderName, returnTo: string) {
  const url = new URL(`/api/auth/social/${providerName}/start`, "https://chase-sets.local");
  url.searchParams.set("journey", "link");
  url.searchParams.set("returnTo", returnTo);
  return `${url.pathname}${url.search}`;
}

function completeSocialLoginAuthentication(
  request: Request,
  result: Awaited<ReturnType<typeof startInteractiveAuth>>,
  returnTo: string,
  journey: SocialLoginJourney,
) {
  const headers = new Headers();
  clearAccountSelectionCookie(headers, request);

  if (result.type === "account-selection-required") {
    appendAccountSelectionCookie(headers, result.selectionToken, result.selectionExpiresAt, request);
    return createRedirectResponse(
      `${getAccountSelectionPath(journey)}?returnTo=${encodeURIComponent(returnTo)}`,
      headers,
    );
  }

  appendSessionCookie(headers, result.sessionToken, result.session.expires_at, request);
  return createRedirectResponse(returnTo, headers);
}

function getErrorStatus(error: unknown) {
  return error && typeof error === "object" && "status" in error ? Number((error as { status: unknown }).status) : null;
}

function socialLoginLinkFailureCode(error: unknown): SocialLoginErrorCode {
  if (getErrorStatus(error) !== 409) return "provider_failed";
  const body = error && typeof error === "object" && "body" in error ? (error as { body: unknown }).body : null;
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return code === "social_login_repair_required" ? "provider_link_repair_required" : "provider_already_linked";
}

function normalizeHostedDomain(value: string) {
  return value.trim().toLowerCase();
}

function getAdminWorkspaceDomains(services: AuthServices) {
  return new Set(
    (services.adminGoogleWorkspaceSso?.allowedHostedDomains ?? []).map(normalizeHostedDomain).filter(Boolean),
  );
}

function getHostedDomainHint(services: AuthServices, journey: SocialLoginJourney) {
  if (journey !== "admin") {
    return undefined;
  }

  const domains = [...getAdminWorkspaceDomains(services)];
  if (domains.length === 0) {
    return undefined;
  }

  return domains.length === 1 ? domains[0] : "*";
}

export function registerSocialLoginRoutes(app: AuthApiApp, services: AuthServices) {
  app.get("/social/providers", (c) =>
    c.json({
      providers: services.socialLoginProviders.map((provider) => ({
        providerName: provider.providerName,
      })),
    }),
  );

  async function start(
    c: Context<AuthApiEnv>,
    providerName: SocialLoginProviderName,
    journey: Exclude<SocialLoginJourney, "admin"> | Readonly<{ adminSurface: AdminSocialSurface }>,
  ) {
    const adminSurface = typeof journey === "object" ? journey.adminSurface : undefined;
    const selectedJourney = typeof journey === "object" ? "admin" : journey;
    const provider = getSocialLoginProvider(services, providerName);
    if (!provider) {
      return c.json({ error: t("auth.support.apiSupport.socialLoginRoutes.provider.not.configured") }, 404);
    }

    if (selectedJourney === "link" && !c.var.actor) {
      return redirectToFallback("authentication_required");
    }
    if (adminSurface && getAdminWorkspaceDomains(services).size === 0) {
      return c.json({ error: t("auth.support.apiSupport.socialLoginRoutes.admin.workspace.not.configured") }, 404);
    }
    const hint = new URL(c.req.url).searchParams.get("returnTo");
    const adminDestination = adminSurface ? resolveAdminSocialDestination(hint, adminSurface) : undefined;
    const state = services.auth.issueOpaqueToken("social");
    await insertSocialLoginState(services.db, {
      stateHash: services.auth.hashSecret(state),
      providerName,
      journey: selectedJourney,
      returnTo: adminDestination?.returnTo ?? getSafeSameSitePath(hint) ?? SOCIAL_LOGIN_SUCCESS_PATH,
      adminDestination,
      expiresAt: createExpiryTimestamp(authSecurityLifetimesOf(services).socialLoginStateTtlMs),
    });

    return createRedirectResponse(
      provider.createAuthorizationUrl({
        state,
        redirectUri: buildSocialRedirectUri(c.req.raw, providerName),
        hostedDomain: getHostedDomainHint(services, selectedJourney),
      }),
    );
  }

  app.get("/admin/social/google/start", (c) => start(c, "google", { adminSurface: "web" }));
  app.get("/admin/pilot/social/google/start", (c) => start(c, "google", { adminSurface: "pilot" }));
  app.get("/social/:provider/start", async (c) => {
    const providerName = c.req.param("provider");
    if (!isSocialLoginProviderName(providerName)) {
      return c.json({ error: t("auth.support.apiSupport.socialLoginRoutes.unsupported.provider") }, 404);
    }
    return start(c, providerName, ordinaryJourney(new URL(c.req.url).searchParams.get("journey")));
  });

  app.get("/social/:provider/callback", async (c) => {
    const providerName = c.req.param("provider");
    if (!isSocialLoginProviderName(providerName)) {
      return redirectToFallback("unsupported_provider");
    }

    const provider = getSocialLoginProvider(services, providerName);
    if (!provider) {
      return redirectToFallback("provider_not_configured");
    }

    const requestUrl = new URL(c.req.url);
    const state = requestUrl.searchParams.get("state") ?? "";
    const code = requestUrl.searchParams.get("code") ?? "";
    const stateRecord = await consumeSocialLoginState(services.db, {
      stateHash: services.auth.hashSecret(state),
      providerName,
    });
    if (!stateRecord || !code) {
      return redirectToFallback("invalid_state");
    }

    const journey = stateRecord.journey === "admin" ? "admin" : ordinaryJourney(stateRecord.journey);
    const adminDestination = journey === "admin" ? readAdminSocialDestination(stateRecord.admin_destination) : null;
    if (journey === "admin" && (providerName !== "google" || !adminDestination)) {
      return redirectToFallback("invalid_state", journey);
    }
    let profile: Awaited<ReturnType<typeof provider.exchangeCallback>>;
    try {
      profile = await provider.exchangeCallback({
        code,
        redirectUri: buildSocialRedirectUri(c.req.raw, providerName),
      });
    } catch {
      return redirectToFallback("provider_failed", journey);
    }

    if (
      adminDestination &&
      !getAdminWorkspaceDomains(services).has(normalizeHostedDomain(profile.hostedDomain ?? ""))
    ) {
      return redirectToFallback("workspace_domain_required", journey);
    }

    const linkActor = journey === "link" ? c.var.actor : null;
    if (journey === "link" && !linkActor) {
      return redirectToFallback(
        "authentication_required",
        "sign-in",
        buildSocialLoginLinkStartPath(providerName, stateRecord.return_to),
      );
    }

    // Identity's ownership claim is the only owner decision; Auth's link projection never authorizes.
    const identityMutations = createIdentityMutations(c);
    let ownership: SocialLoginSubjectResolution;
    try {
      ownership = await identityMutations.resolveSocialLoginSubject({
        providerName,
        providerSubject: profile.providerSubject,
      });
    } catch {
      return redirectToFallback("provider_failed", journey);
    }
    if (ownership.status === "repair-required") {
      return redirectToFallback("provider_link_repair_required", journey);
    }
    const ownerUserId = ownership.status === "owned" ? ownership.userId : null;
    if (linkActor && ownerUserId && ownerUserId !== linkActor.userId) {
      return redirectToFallback("provider_already_linked");
    }

    let user: Awaited<ReturnType<AuthServices["identity"]["getUser"]>> | null = null;
    let accountId: string | undefined;
    let emailForNewLink: string | undefined;

    if (adminDestination) {
      if (!profile.email || !profile.emailVerified) return redirectToFallback("verified_email_required", journey);
      const email = services.identity.normalizeEmail(profile.email);
      user = await services.identity.getUserByEmail(email);
      if (!user) return redirectToFallback("admin_user_required", journey);
      if (ownerUserId && ownerUserId !== user.user_id) return redirectToFallback("provider_already_linked", journey);
      if (!ownerUserId) emailForNewLink = email;
    } else if (ownerUserId) {
      user = await services.identity.getUser(ownerUserId);
    } else {
      if (linkActor) {
        if (!profile.email) {
          return redirectToFallback("verified_email_required");
        }
        user = await services.identity.getUser(linkActor.userId);
        emailForNewLink = services.identity.normalizeEmail(profile.email);
      } else {
        if (!profile.email) {
          return redirectToFallback("verified_email_required", journey);
        }
        if (!profile.emailVerified) {
          return redirectToFallback(
            "verified_email_required",
            "sign-in",
            buildSocialLoginLinkStartPath(providerName, stateRecord.return_to),
          );
        }

        const email = services.identity.normalizeEmail(profile.email);
        user = await services.identity.getUserByEmail(email);
        emailForNewLink = email;

        if (!user) {
          const admission = await requireRegistrationAdmission(services, email);
          if (!admission.ok) {
            return redirectToFallback(admission.failure.body.error.code, journey);
          }

          let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>>;
          try {
            identity = await identityMutations.createPersonalIdentity({
              email,
              displayName: profile.displayName?.trim() || createOwnedUserDisplayName(email),
              givenName: profile.givenName?.trim() || undefined,
              familyName: profile.familyName?.trim() || undefined,
              registrationConsent: await resolveUnaffirmedRegistrationConsent(identityMutations),
              foundersBetaAccessStartedAt: admission.foundersBetaAccessStartedAt,
            });
          } catch (error) {
            const displayNameRejection = readIdentityDisplayNameRejection(error);
            if (displayNameRejection) return c.json(displayNameRejection, 400);
            const consentRejection = readRegistrationConsentRejection(error);
            if (consentRejection) {
              return redirectToFallback("registration_consent_unavailable", journey);
            }

            const conflict = readIdentityMutationConflict(error);
            if (conflict) {
              return redirectToFallback("identity_conflict", journey);
            }

            throw error;
          }
          accountId = identity.accountId;
          user = await services.identity.getUser(identity.userId);
        }
      }
    }

    if (!user || user.status !== "active") {
      return redirectToFallback("user_unavailable", journey);
    }

    if (
      adminDestination &&
      emailForNewLink &&
      (await listEligibleAdminWorkspaceMemberships(services, user.user_id, adminDestination)).length === 0
    ) {
      return redirectToFallback("admin_permission_required", journey);
    }

    if (emailForNewLink) {
      try {
        await identityMutations.linkSocialLogin({
          userId: user.user_id,
          providerName,
          providerSubject: profile.providerSubject,
          email: emailForNewLink,
        });
        if (profile.emailVerified) {
          await identityMutations.verifyEmailContactMethod({
            userId: user.user_id,
            email: emailForNewLink,
          });
        }
      } catch (error) {
        return redirectToFallback(socialLoginLinkFailureCode(error), journey);
      }
    }

    try {
      const authResult = adminDestination
        ? await startAdminWorkspaceAuth(services, {
            userId: user.user_id,
            context: getBootstrapContext(c),
            destination: adminDestination,
          })
        : await startInteractiveAuth(services, {
            userId: user.user_id,
            accountId,
            authenticationMethod: providerName as AuthMethod,
            context: getBootstrapContext(c),
          });

      return completeSocialLoginAuthentication(
        c.req.raw,
        authResult,
        adminDestination?.returnTo ?? stateRecord.return_to,
        journey,
      );
    } catch (error) {
      if (error instanceof AdminWorkspaceEligibilityError)
        return redirectToFallback("admin_permission_required", journey);
      throw error;
    }
  });
}
