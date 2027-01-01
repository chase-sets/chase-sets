import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff, readMethodAddition } from "../../features/sign-in/api/switched-off-methods";
import { currentAuthSessionIdOf, isSocialLoginProviderKey, ROLE_PERMISSIONS } from "@chase-sets/auth-context";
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
  clearRegistrationConsentCookie,
  createRedirectResponse,
  readRegistrationConsentCookie,
} from "../auth-support/http";
import { applyFirstProof, isEndedSocialLogin, type FirstProofDecision } from "../../features/sign-in/api/first-proof";
import {
  consumeSocialLoginState,
  evidenceOf,
  insertSocialLoginState,
  isEndedByFirstProof,
  readSignInClock,
  SignInEndedError,
  type SignInEvidence,
} from "../auth-support/store";
import { insertCreatedAuthIdentityAccountMirror } from "../auth-support/identity-projection";
import { getSafeSameSitePath } from "../auth-support/same-site-path";
import {
  AdminWorkspaceEligibilityError,
  findEmailContactMethod,
  listEligibleAdminWorkspaceMemberships,
  startAdminWorkspaceAuth,
  startInteractiveAuth,
  type AuthServices,
} from "../runtime-support/services";
import type { SocialLoginProviderName } from "../social-login-support/providers";
import {
  createIdentityMutations,
  createOwnedUserDisplayName,
  freshWriteReceiptFromMutations,
  getBootstrapContext,
  readIdentityMutationConflict,
  readRegistrationConsentRejection,
  readIdentityDisplayNameRejection,
  registrationConsentFrom,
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
import { resolveLegacyAdminSocialDestination } from "../social-login-support/legacy-admin-destination";

const SOCIAL_LOGIN_SIGN_IN_FALLBACK_PATH = "/sign-in";
const SOCIAL_LOGIN_REGISTRATION_FALLBACK_PATH = "/register";
const SOCIAL_LOGIN_SUCCESS_PATH = "/account";
const SOCIAL_LOGIN_ACCOUNT_SELECTION_PATH = "/account/select";
const ADMIN_SIGN_IN_FALLBACK_PATH = "/access/sign-in";
const ADMIN_ACCOUNT_SELECTION_PATH = "/access/account-select";
const ADMIN_PILOT_WORKSPACE_HEADER = "X-Auth-Admin-Pilot-Workspace";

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

/** The marketplace page that asks for the password again and shows the details from before the first proof. */
function buildCheckDetailsPath(returnTo: string) {
  return `/account/check-details?returnTo=${encodeURIComponent(returnTo)}`;
}

function completeSocialLoginAuthentication(
  request: Request,
  result: Awaited<ReturnType<typeof startInteractiveAuth>>,
  returnTo: string,
  journey: SocialLoginJourney,
) {
  const headers = new Headers();
  clearAccountSelectionCookie(headers, request);
  clearRegistrationConsentCookie(headers, request);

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
    journey: Exclude<SocialLoginJourney, "admin"> | Readonly<{ adminSurface: AdminSocialSurface | "legacy" }>,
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
    const adminDestination =
      adminSurface === "legacy"
        ? resolveLegacyAdminSocialDestination(hint)
        : adminSurface
          ? resolveAdminSocialDestination(hint, adminSurface)
          : undefined;
    const state = services.auth.issueOpaqueToken("social");
    await insertSocialLoginState(services.db, {
      stateHash: services.auth.hashSecret(state),
      providerName,
      journey: selectedJourney,
      returnTo: adminDestination?.returnTo ?? getSafeSameSitePath(hint) ?? SOCIAL_LOGIN_SUCCESS_PATH,
      adminDestination,
      expiresAt: createExpiryTimestamp(authSecurityLifetimesOf(services).socialLoginStateTtlMs),
    });

    const redirect = createRedirectResponse(
      provider.createAuthorizationUrl({
        state,
        redirectUri: buildSocialRedirectUri(c.req.raw, providerName),
        hostedDomain: getHostedDomainHint(services, selectedJourney),
      }),
    );
    // Starting a new sign-in ends any previous browser handoff. A registration form that
    // supplied an agreement writes its own cookie for the state in this redirect.
    clearRegistrationConsentCookie(redirect.headers, c.req.raw);
    return redirect;
  }

  app.get("/admin/social/google/start", (c) => start(c, "google", { adminSurface: "web" }));
  app.get("/admin/pilot/social/google/start", (c) => start(c, "google", { adminSurface: "pilot" }));
  app.get("/social/:provider/start", async (c) => {
    const providerName = c.req.param("provider");
    if (!isSocialLoginProviderName(providerName)) {
      return c.json({ error: t("auth.support.apiSupport.socialLoginRoutes.unsupported.provider") }, 404);
    }
    const requestedJourney = new URL(c.req.url).searchParams.get("journey");
    if (requestedJourney === "admin") {
      if (providerName !== "google") {
        return c.json({ error: t("auth.support.apiSupport.socialLoginRoutes.unsupported.admin.provider") }, 404);
      }
      return start(c, providerName, { adminSurface: "legacy" });
    }
    return start(c, providerName, ordinaryJourney(requestedJourney));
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
    if (!stateRecord) {
      return redirectToFallback("invalid_state");
    }

    const journey = stateRecord.journey === "admin" ? "admin" : ordinaryJourney(stateRecord.journey);
    const adminDestination =
      journey !== "admin"
        ? null
        : stateRecord.admin_destination === null
          ? resolveLegacyAdminSocialDestination(stateRecord.return_to)
          : readAdminSocialDestination(stateRecord.admin_destination);
    if (journey === "admin" && (providerName !== "google" || !adminDestination)) {
      return redirectToFallback("invalid_state", journey);
    }
    // This is a relay instruction, not a permission or cookie. Only a state
    // written by Auth's fixed pilot start can select it on the shared callback.
    const callbackResponse = (response: Response) => {
      if (adminDestination?.surface === "pilot") {
        response.headers.set(ADMIN_PILOT_WORKSPACE_HEADER, "1");
        response.headers.set("Cache-Control", "no-store");
      }
      return response;
    };
    const fallback = (reason: SocialLoginErrorCode) => callbackResponse(redirectToFallback(reason, journey));
    if (!code) {
      const surface = adminDestination?.surface;
      return surface === "pilot" || surface === "web" ? fallback("invalid_state") : redirectToFallback("invalid_state");
    }
    let profile: Awaited<ReturnType<typeof provider.exchangeCallback>>;
    try {
      profile = await provider.exchangeCallback({
        code,
        redirectUri: buildSocialRedirectUri(c.req.raw, providerName),
      });
    } catch {
      return fallback("provider_failed");
    }

    if (
      adminDestination &&
      !getAdminWorkspaceDomains(services).has(normalizeHostedDomain(profile.hostedDomain ?? ""))
    ) {
      return fallback("workspace_domain_required");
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
      return fallback("provider_failed");
    }
    if (ownership.status === "repair-required") {
      return fallback("provider_link_repair_required");
    }
    const ownerUserId = ownership.status === "owned" ? ownership.userId : null;
    if (linkActor && ownerUserId && ownerUserId !== linkActor.userId) {
      return redirectToFallback("provider_already_linked");
    }

    type SocialUser = NonNullable<Awaited<ReturnType<AuthServices["identity"]["getUser"]>>>;
    let user: (Pick<SocialUser, "user_id" | "status"> & Partial<Pick<SocialUser, "contact_methods">>) | null = null;
    let created: Readonly<{
      accountId: string;
      membershipId: string;
      displayName: string;
      userExisted: boolean;
    }> | null = null;
    const identityWrites: unknown[] = [];
    let emailForNewLink: string | undefined;

    if (adminDestination && adminDestination.surface !== "legacy") {
      if (!profile.email || !profile.emailVerified) return fallback("verified_email_required");
      const email = services.identity.normalizeEmail(profile.email);
      user = await services.identity.getUserByEmail(email);
      if (!user) return fallback("admin_user_required");
      if (ownerUserId && ownerUserId !== user.user_id) return fallback("provider_already_linked");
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

        if (adminDestination && !user) return fallback("admin_user_required");
        if (!user) {
          const admission = await requireRegistrationAdmission(services, email);
          if (!admission.ok) {
            return redirectToFallback(admission.failure.body.error.code, journey);
          }

          const displayName = profile.displayName?.trim() || createOwnedUserDisplayName(email);
          let identity: Awaited<ReturnType<typeof identityMutations.createPersonalIdentity>>;
          try {
            identity = await identityMutations.createPersonalIdentity({
              email,
              displayName,
              givenName: profile.givenName?.trim() || undefined,
              familyName: profile.familyName?.trim() || undefined,
              registrationConsent: await registrationConsentFrom(
                journey === "registration" ? readRegistrationConsentCookie(c.req.raw, providerName, state) : null,
                identityMutations,
              ),
              foundersBetaAccessStartedAt: admission.foundersBetaAccessStartedAt,
            });
          } catch (error) {
            const displayNameRejection = readIdentityDisplayNameRejection(error);
            if (displayNameRejection) return c.json(displayNameRejection, 400);
            const consentRejection = readRegistrationConsentRejection(error);
            if (consentRejection) {
              // Whichever page they came from, the registration page is the one that shows the terms.
              const refused = redirectToFallback(
                "registration_consent_unavailable",
                "registration",
                stateRecord.return_to,
              );
              clearRegistrationConsentCookie(refused.headers, c.req.raw);
              return refused;
            }

            const conflict = readIdentityMutationConflict(error);
            if (conflict) {
              return redirectToFallback("identity_conflict", journey);
            }

            throw error;
          }
          // Identity's answer, not Auth's copy: that copy may not have the new person yet.
          identityWrites.push(identity);
          const { accountId, membershipId, userExisted } = identity;
          created = { accountId, membershipId, displayName, userExisted };
          user = { user_id: identity.userId, status: "active" };
        }
      }
    }

    if (!user || user.status !== "active") {
      return fallback("user_unavailable");
    }

    if (
      adminDestination &&
      emailForNewLink &&
      (await listEligibleAdminWorkspaceMemberships(services, user.user_id, adminDestination)).length === 0
    ) {
      return fallback("admin_permission_required");
    }

    // Only a link that its person asks for while signed in another way turns a switched off method on.
    let turnsOn = false;
    try {
      if (linkActor && emailForNewLink) {
        const sessionId = currentAuthSessionIdOf(linkActor);
        const addition = await readMethodAddition(services, identityMutations, {
          userId: user.user_id,
          sessionId,
          method: providerName,
        });
        if (addition === "refused") return fallback("authentication_required");
        turnsOn = addition === "turns-on";
      } else if (await isSignInMethodSwitchedOff(identityMutations, user.user_id, providerName)) {
        return fallback("user_unavailable");
      }
    } catch {
      return fallback("provider_failed");
    }

    // The provider's word proves an address, so it follows the same first-proof rule as an emailed link.
    let firstProof: FirstProofDecision | null = null;
    const isNew = created !== null && !created.userExisted;
    const provenEmail =
      profile.email && profile.emailVerified && !isNew ? services.identity.normalizeEmail(profile.email) : null;
    // Identity just answered that the email is this User's, so Auth's copy is not asked for somebody it may not have.
    const ownEmail = created
      ? { verifiedAt: null }
      : provenEmail
        ? findEmailContactMethod(user, provenEmail)
        : undefined;
    if (provenEmail && ownEmail) {
      try {
        firstProof = await applyFirstProof(services, identityMutations, {
          userId: user.user_id,
          contact: { type: "email", value: provenEmail },
          actor: c.var.actor,
          context: getBootstrapContext(c),
        });
      } catch {
        return fallback("provider_failed");
      }
      if (firstProof.outcome === "refused") return fallback("user_unavailable");
    } else if (
      ownerUserId &&
      (await isEndedSocialLogin(services.db, user, { providerName, providerSubject: profile.providerSubject }))
    ) {
      return fallback("authentication_required");
    }

    // Without a proof of its own, a link rests on the sign-in that asks for it and a sign-in on when it was started.
    const evidence: SignInEvidence =
      firstProof ?? (linkActor ? { since: linkActor.authenticatedAt ?? null } : evidenceOf(stateRecord));
    if (emailForNewLink) {
      // Read before the check: a link that a first proof overtakes is then dated before that proof, which ends it.
      const linkedAt = new Date(await readSignInClock(services.db)).toISOString();
      if (await isEndedByFirstProof(services.db, user.user_id, evidence.since)) {
        return fallback("authentication_required");
      }
      try {
        identityWrites.push(
          await identityMutations.linkSocialLogin({
            userId: user.user_id,
            providerName,
            providerSubject: profile.providerSubject,
            email: emailForNewLink,
            linkedAt,
            ...(turnsOn ? { addedWhileSignedIn: true } : {}),
          }),
        );
        if (profile.emailVerified) {
          identityWrites.push(
            await identityMutations.verifyEmailContactMethod({
              userId: user.user_id,
              email: emailForNewLink,
            }),
          );
        }
      } catch (error) {
        return fallback(socialLoginLinkFailureCode(error));
      }
    } else if (provenEmail && ownEmail && !ownEmail.verifiedAt) {
      // Already linked: the provider's word still proves the address when it is one of the person's own.
      try {
        identityWrites.push(
          await identityMutations.verifyEmailContactMethod({ userId: user.user_id, email: provenEmail }),
        );
      } catch {
        return fallback("provider_failed");
      }
    }

    if (created) {
      await insertCreatedAuthIdentityAccountMirror(services.db, {
        accountId: created.accountId,
        displayName: created.displayName,
      });
    }

    try {
      const authResult = adminDestination
        ? await startAdminWorkspaceAuth(services, {
            userId: user.user_id,
            evidence,
            context: getBootstrapContext(c),
            destination: adminDestination,
          })
        : await startInteractiveAuth(services, {
            userId: user.user_id,
            evidence,
            accountId: created?.accountId,
            authenticationMethod: providerName as AuthMethod,
            context: getBootstrapContext(c),
            membershipsOverride: created
              ? [
                  {
                    membershipId: created.membershipId,
                    accountId: created.accountId,
                    roleKey: "owner",
                    status: "active",
                    rolePermissions: ROLE_PERMISSIONS.owner,
                  },
                ]
              : undefined,
          });

      // The next page reads Auth's copy of the person, and no web app sits in front of this
      // callback to wait for it. The wait is bounded, and running out never stops the sign-in.
      const freshWriteReceipt = freshWriteReceiptFromMutations(identityWrites);
      if (freshWriteReceipt) await services.awaitSocialSignInProjectionFreshness?.(freshWriteReceipt);

      return callbackResponse(
        completeSocialLoginAuthentication(
          c.req.raw,
          authResult,
          adminDestination?.returnTo ??
            (firstProof?.outcome === "ended" ? buildCheckDetailsPath(stateRecord.return_to) : stateRecord.return_to),
          journey,
        ),
      );
    } catch (error) {
      if (error instanceof AdminWorkspaceEligibilityError) return fallback("admin_permission_required");
      if (error instanceof SignInEndedError) return fallback("authentication_required");
      throw error;
    }
  });
}
