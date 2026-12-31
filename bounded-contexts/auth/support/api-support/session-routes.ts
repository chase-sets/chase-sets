import { isSyntheticAuthSessionId } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { sessionRoutes } from "../../features/sessions/api/route";
import { revokeSession, type AuthServices } from "../runtime-support/services";
import {
  resolveActorFromRequest,
  resolveAdminActorFromRequest,
  resolveOwnSessionToEnd,
} from "../runtime-support/runtime";
import { createPermissionGuard, getRequiredContext, type AuthApiApp } from "./support";

export function registerSessionApiRoutes(app: AuthApiApp, services: AuthServices) {
  app.get("/session", async (c) => {
    // The host resolves `c.var.actor` before the read-consistency middleware
    // waits on this route's declared projection dependencies (`identity_sessions`,
    // the membership tables and `auth_identity_users`). That pre-wait actor may
    // therefore carry permissions computed from a stale Identity user
    // projection, so the session (or guest checkout) actor is resolved again
    // here, after the wait, and the pre-wait value is never returned in its
    // place. A failed fresh resolution (expired or revoked session, inactive or
    // missing membership) fails closed instead of falling back to the cached
    // pre-wait success.
    //
    // Linked-platform (UCP OAuth) actors are the exception: their scope-attenuated
    // permissions come from the host resolver's authorization lookup, which this
    // route does not hold, so re-resolving them here could only substitute
    // role permissions for the scoped grant. They keep the host-resolved actor.
    const preWaitActor = c.var.actor;
    const actor = preWaitActor?.agentGrant ? preWaitActor : await resolveActorFromRequest(services, c.req.raw);
    if (!actor) {
      return c.json({ error: t("auth.support.apiSupport.sessionRoutes.authentication.required") }, 401);
    }

    // `sessionProvenance` stays server-side: in-process readers decide current
    // Session eligibility through `currentAuthSessionIdOf`, and the public
    // `/session` actor keeps its existing shape.
    const { sessionProvenance: _sessionProvenance, ...publicActor } = actor;
    return c.json({ actor: publicActor });
  });

  app.get("/admin/session", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolveAdminActorFromRequest(services, c.req.raw);
    if (!actor) {
      return c.json({ error: t("auth.support.apiSupport.sessionRoutes.authentication.required") }, 401);
    }
    const { sessionProvenance: _sessionProvenance, ...publicActor } = actor;
    return c.json({ actor: publicActor });
  });

  app.post("/sign-out", async (c) => {
    // An agent and a guest at checkout act without a Session of their own. A Session whose person can no longer act
    // resolves to no actor, and still ends.
    const actor = c.var.actor;
    let session = null;
    if (actor && !isSyntheticAuthSessionId(actor.sessionId)) {
      session = { sessionId: actor.sessionId, context: getRequiredContext(c) };
    } else if (!actor?.agentGrant) {
      session = await resolveOwnSessionToEnd(services, c.req.raw);
    }
    if (!session) {
      return c.json({ error: t("auth.support.apiSupport.sessionRoutes.authentication.required.2") }, 401);
    }

    return c.json(await revokeSession(services, session));
  });

  const securityManageGuard = createPermissionGuard("security.manage");
  app.use("/sessions", securityManageGuard);
  app.use("/sessions/*", securityManageGuard);
  app.route("/sessions", sessionRoutes(services.sessions));
}
