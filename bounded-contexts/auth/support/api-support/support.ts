import { t } from "@chase-sets/localization";
import { hasPermission as hasActorPermission } from "@chase-sets/platform-runtime/auth";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  encodeCommitEventIds,
  encodeCommitReceipt,
  mergeCommitEventIds,
  getMutationResultCommandReceipt,
  type FreshWriteReceipt,
  type SourceCommitPosition,
} from "@chase-sets/http/responses";
import {
  createIdentityAuthRequestClient,
  isDisplayNameRejectionCode,
  isRegistrationConsentRejectionCode,
  type IdentityAuthMutationClient,
  type RegistrationConsentSubmission,
} from "@chase-sets/identity/server";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { PasswordWeakness } from "../../features/sign-in/domain/password-strength";

export type { IdentityAuthMutationClient, RegistrationConsentSubmission };
export {
  REGISTRATION_CONSENT_FRESHNESS_WINDOW_MS,
  REGISTRATION_CONSENT_CLOCK_SKEW_TOLERANCE_MS,
} from "@chase-sets/identity/server";

export function readIdentityDisplayNameRejection(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error) || error.status !== 400 || !("body" in error))
    return null;
  const body = error.body;
  if (!body || typeof body !== "object" || !("error" in body)) return null;
  const rejection = body.error;
  if (!rejection || typeof rejection !== "object" || !("code" in rejection)) return null;
  return isDisplayNameRejectionCode(rejection.code) ? { error: { code: rejection.code } } : null;
}

export type AuthApiEnv = {
  Variables: {
    context: EventStoreContext;
    actor: import("@chase-sets/auth-context").ResolvedActor | null;
  };
};

export type AuthApiApp = Hono<AuthApiEnv>;
export type AuthApiContext = Context<AuthApiEnv>;

export function getBootstrapContext(c: AuthApiContext) {
  return c.var.context;
}

export function getRequiredContext(c: AuthApiContext) {
  const context = c.var.context;
  if (!context) {
    throw new Error(t("auth.support.apiSupport.support.missing.auth.request.context"));
  }

  return context;
}

export function getRequiredActor(c: AuthApiContext) {
  const actor = c.var.actor;
  if (!actor) {
    throw new Error(t("auth.support.apiSupport.support.missing.auth.actor"));
  }

  return actor;
}

/** Whether a write says it was sent from a page of ours. One that names no origin does not. */
export function isFromOwnOrigin(request: Request) {
  return (
    request.headers.get("origin") === resolvePublicRequestOrigin(request) &&
    request.headers.get("sec-fetch-site") !== "cross-site"
  );
}

/**
 * Where the marketplace's pages are, for a link in an email. It has the invitation and Security pages,
 * so a link asked for from another site (admin) still opens there. Without a usable marketplace origin
 * the link stays on the site that asked for it.
 */
/** The refusal of a new password that is too easy to guess: the code the forms put beside the field. */
export function weakPassword(code: PasswordWeakness) {
  const message =
    code === "password_too_short"
      ? t("auth.support.apiSupport.passwordRules.tooShort")
      : t("auth.support.apiSupport.passwordRules.tooCommon");
  return { error: { code, message } };
}

export function marketplacePageOrigin(request: Request) {
  const marketplace = URL.parse(process.env.CHASE_SETS_MARKETPLACE_ORIGIN?.trim() ?? "");
  const usable =
    marketplace?.protocol === "https:" ||
    (marketplace?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(marketplace.hostname));
  return marketplace && usable ? marketplace.origin : resolvePublicRequestOrigin(request);
}

export function createIdentityMutations(c: AuthApiContext) {
  return createIdentityAuthRequestClient(c.req.raw);
}

/**
 * The unaffirmed server-minted submission, for a first use whose caller brought
 * no answer: a page that showed nothing to agree to, or an older one.
 *
 * It takes no affirmation from anybody: there is no parameter to pass one in,
 * so this can never become the shape that receives a detached boolean and
 * resolves a version afterwards. While the resolved requirement set is empty
 * there is nothing to affirm and registration proceeds. The moment the set is
 * non-empty these paths fail closed, because an unaffirmed submission carrying
 * requirements is rejected. The caller then shows the current resolution and
 * sends it back with the person's answer.
 */
export async function resolveUnaffirmedRegistrationConsent(
  identityMutations: Pick<IdentityAuthMutationClient, "resolveRegistrationConsent">,
): Promise<RegistrationConsentSubmission> {
  return {
    resolution: await identityMutations.resolveRegistrationConsent(),
    affirmed: false,
  };
}

/**
 * What the caller brought for a first use: the resolution its page showed, with the answer to it. Identity
 * verifies it, so it is handed on as it came. A caller that brought none gets the unaffirmed submission, never
 * a resolution fetched after somebody agreed.
 */
export async function registrationConsentFrom(
  brought: unknown,
  identityMutations: Pick<IdentityAuthMutationClient, "resolveRegistrationConsent">,
): Promise<RegistrationConsentSubmission> {
  return brought === undefined || brought === null
    ? resolveUnaffirmedRegistrationConsent(identityMutations)
    : (brought as RegistrationConsentSubmission);
}

/**
 * Relay Identity's registration-consent rejection to the caller unchanged.
 *
 * Identity is the single place that decides whether a submission was
 * server-minted, so Auth forwards the verdict rather than re-deciding it. That
 * is what makes an omitted submission, a destructured raw client, a
 * reconstructed URL, and a local impostor binder produce one error body for one
 * reason instead of four lookalike codes.
 */
export function readRegistrationConsentRejection(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error) || Number(error.status) !== 400) {
    return null;
  }

  const body = "body" in error ? error.body : null;
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }

  const rejection = (body as { error?: unknown }).error;
  if (!rejection || typeof rejection !== "object" || !("code" in rejection)) {
    return null;
  }

  return isRegistrationConsentRejectionCode((rejection as { code?: unknown }).code) ? body : null;
}

function maxCommitPosition(left: string | undefined, right: string | undefined) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return BigInt(right) > BigInt(left) ? right : left;
}

function mergeSourceCommitPositions(sources: readonly SourceCommitPosition[]) {
  const byContext = new Map<string, SourceCommitPosition>();

  for (const source of sources) {
    const current = byContext.get(source.sourceContextName);
    if (!current) {
      byContext.set(source.sourceContextName, source);
      continue;
    }

    byContext.set(source.sourceContextName, {
      sourceContextName: source.sourceContextName,
      maxGlobalPosition:
        maxCommitPosition(current.maxGlobalPosition, source.maxGlobalPosition) ?? source.maxGlobalPosition,
      eventIds: mergeCommitEventIds(current.eventIds, source.eventIds),
    });
  }

  return [...byContext.values()].sort((left, right) => left.sourceContextName.localeCompare(right.sourceContextName));
}

/** What these mutations committed, as one receipt to wait for. Null when none of them wrote anything. */
export function freshWriteReceiptFromMutations(mutations: readonly unknown[]): FreshWriteReceipt | null {
  const sources = mergeSourceCommitPositions(
    mutations.flatMap((mutation) => getMutationResultCommandReceipt(mutation)?.commitPositions ?? []),
  );
  return sources.length > 0 ? { observedAtMs: Date.now(), sources } : null;
}

export function mutationReceiptHeadersFromSources(sources: readonly unknown[]): Record<string, string> {
  let commitPosition: string | undefined;
  const commitEventIds = new Set<string>();
  const commitPositions: SourceCommitPosition[] = [];

  for (const source of sources) {
    const receipt = getMutationResultCommandReceipt(source);
    if (!receipt) {
      continue;
    }

    commitPosition = maxCommitPosition(commitPosition, receipt.commitPosition);
    for (const eventId of receipt.commitEventIds) {
      commitEventIds.add(eventId);
    }
    commitPositions.push(...receipt.commitPositions);
  }

  const mergedCommitPositions = mergeSourceCommitPositions(commitPositions);
  if (!commitPosition && commitEventIds.size === 0 && mergedCommitPositions.length === 0) {
    return {};
  }

  const encodedEventIds = encodeCommitEventIds(commitEventIds);
  return {
    "Chase-Sets-Consistency": "eventual",
    ...(commitPosition ? { "Chase-Sets-Commit-Position": commitPosition } : {}),
    ...(mergedCommitPositions.length > 0
      ? { [CHASE_SETS_COMMIT_RECEIPT_HEADER]: encodeCommitReceipt(mergedCommitPositions) }
      : {}),
    ...(encodedEventIds ? { "Chase-Sets-Commit-Event-Ids": encodedEventIds } : {}),
  };
}

export function jsonWithMutationReceipts(
  c: AuthApiContext,
  body: object,
  status: 200 | 201,
  sources: readonly unknown[],
) {
  return c.json(body, status, mutationReceiptHeadersFromSources(sources));
}

export function readIdentityMutationConflict(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error) || Number(error.status) !== 409) {
    return null;
  }

  const body = "body" in error ? error.body : null;
  const message = error instanceof Error ? error.message : "Identity mutation conflict.";

  return body && typeof body === "object"
    ? body
    : {
        error: {
          code: "identity_mutation_conflict",
          message,
        },
      };
}

export function createPermissionGuard(permission: string): MiddlewareHandler<AuthApiEnv> {
  return async (c, next) => {
    const actor = c.var.actor;
    if (!actor) {
      return c.json({ error: t("auth.support.apiSupport.support.authentication.required") }, 401);
    }

    if (!hasActorPermission(actor, permission)) {
      return c.json({ error: t("auth.support.apiSupport.support.forbidden") }, 403);
    }

    await next();
  };
}

/** The answer, on every way of signing in, once the caller has proved who they are and that User is suspended. */
export function userUnavailable() {
  return {
    error: { code: "user_unavailable", message: t("auth.support.apiSupport.socialLoginRoutes.user.unavailable") },
  };
}

/** The answer when an email that nobody proved here already belongs to a User. */
export function emailAlreadyTaken() {
  return {
    error: {
      code: "email_already_taken",
      message: t("auth.support.apiSupport.registerRoutes.a.user.already.exists.for.that"),
    },
  };
}

export function authenticationRequired() {
  return {
    error: { code: "authentication_required", message: t("auth.support.apiSupport.support.authentication.required") },
  };
}

/** The answer when what a sign-in rests on ended while it was under way. */
export function signInEnded() {
  return { error: { code: "sign_in_ended", message: t("auth.support.apiSupport.support.signInEnded") } };
}

export function createOwnedUserDisplayName(contactValue: string) {
  return contactValue.includes("@") ? contactValue.split("@")[0] : contactValue;
}
