import type { CollectionsApiEnv } from "../../../api";
import { t } from "./localization/translator";

/** The signed-in actor when it may view the account's Saved Lists, or the answer that refuses it. */
export function requireAccess(c: { get(key: "actor"): CollectionsApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: Response.json(
        {
          error: {
            code: "authentication_required",
            message: t("collections.features.savedLists.api.route.sign.in.required"),
          },
        },
        { status: 401 },
      ),
    };
  }
  if (!actor.permissions.includes("accounts.view")) {
    return {
      actor: null,
      response: Response.json(
        {
          error: {
            code: "authorization_forbidden",
            message: t("collections.features.savedLists.api.route.account.forbidden"),
          },
        },
        { status: 403 },
      ),
    };
  }
  return { actor, response: null };
}
