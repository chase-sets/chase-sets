import { t } from "@chase-sets/localization";
import { isSignInMethodSwitchedOff } from "../../features/sign-in/api/switched-off-methods";
import type { Context } from "hono";
import type { AuthMethod } from "../../features/sessions/domain/auth-flow";
import { listAccountSelectionMemberships } from "../../features/account-selection/read-model/queries";
import { evidenceOf, getAccountSelectionTokenByHash } from "../auth-support/store";
import {
  AdminWorkspaceEligibilityError,
  listEligibleAdminWorkspaceMemberships,
  startAdminWorkspaceAuth,
  startInteractiveAuth,
  type AuthServices,
} from "../runtime-support/services";
import { isUserUnavailable } from "../runtime-support/user-availability";
import { readAdminSocialDestination } from "../social-login-support/admin-destination";
import {
  createIdentityMutations,
  getBootstrapContext,
  userUnavailable,
  type AuthApiApp,
  type AuthApiEnv,
} from "./support";

export function registerAccountSelectionRoutes(app: AuthApiApp, services: AuthServices) {
  app.post("/account-selection/resolve", async (c) => {
    const body = await c.req.json();
    const selectionToken = String(body.selectionToken ?? "");
    const selection = await getAccountSelectionTokenByHash(services.db, services.auth.hashSecret(selectionToken));

    if (!selection) {
      return c.json(
        { error: t("auth.support.apiSupport.accountSelectionRoutes.account.selection.is.invalid.or.has") },
        401,
      );
    }

    const memberships = await listAccountSelectionMemberships(services.db, selection.user_id);
    if (selection.admin_destination != null) {
      const destination = readAdminSocialDestination(selection.admin_destination);
      if (!destination || selection.authentication_method !== "google") return adminSelectionDenied(c);
      const eligible = await listEligibleAdminWorkspaceMemberships(services, selection.user_id, destination);
      const eligibleAccounts = new Set(eligible.map(({ accountId }) => accountId));
      const choices = memberships.filter(({ accountId }) => eligibleAccounts.has(accountId));
      if (choices.length === 0) return adminSelectionDenied(c);
      return c.json({ userId: selection.user_id, memberships: choices });
    }

    return c.json({
      userId: selection.user_id,
      memberships,
    });
  });

  app.post("/account-selection/complete", async (c) => {
    const body = await c.req.json();
    const selectionToken = String(body.selectionToken ?? "");
    const selectionTokenHash = services.auth.hashSecret(selectionToken);
    const selection = await getAccountSelectionTokenByHash(services.db, selectionTokenHash);

    const method = selection?.authentication_method as AuthMethod;
    if (!selection || (await isSignInMethodSwitchedOff(createIdentityMutations(c), selection.user_id, method))) {
      return c.json(
        { error: t("auth.support.apiSupport.accountSelectionRoutes.account.selection.is.invalid.or.has.2") },
        401,
      );
    }

    // Used up with the Session Token it leads to, so a selection that ended in the meantime leads to none.
    const evidence = { ...evidenceOf(selection), selectionTokenHash };
    const accountId = typeof body.accountId === "string" ? body.accountId : undefined;
    if (selection.admin_destination != null) {
      const destination = readAdminSocialDestination(selection.admin_destination);
      if (!destination || selection.authentication_method !== "google" || !accountId) return adminSelectionDenied(c);
      try {
        const authResult = await startAdminWorkspaceAuth(services, {
          userId: selection.user_id,
          evidence,
          accountId,
          context: getBootstrapContext(c),
          destination,
        });
        if (authResult.type !== "session-started") return adminSelectionDenied(c);
        return c.json({ ...authResult, returnTo: destination.returnTo });
      } catch (error) {
        if (error instanceof AdminWorkspaceEligibilityError) return adminSelectionDenied(c);
        throw error;
      }
    }

    if (isUserUnavailable(await services.identity.getUser(selection.user_id))) return c.json(userUnavailable(), 403);

    const authResult = await startInteractiveAuth(services, {
      userId: selection.user_id,
      evidence,
      accountId,
      authenticationMethod: method,
      context: getBootstrapContext(c),
    });

    if (authResult.type !== "session-started") {
      return c.json(
        { error: t("auth.support.apiSupport.accountSelectionRoutes.account.selection.could.not.be.completed") },
        400,
      );
    }

    return c.json(authResult);
  });
}

function adminSelectionDenied(c: Context<AuthApiEnv>) {
  return c.json(
    { error: t("auth.support.apiSupport.accountSelectionRoutes.account.selection.could.not.be.completed") },
    403,
  );
}
