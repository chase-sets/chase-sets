export type FeedbackAttentionCapability = "view" | "manage" | "notify" | "export";

export type FeedbackAttentionApiActor = Readonly<{
  permissions: readonly string[];
  roleKey?: string | null;
}>;

export function canAccessFeedbackAttention(
  actor: FeedbackAttentionApiActor | null | undefined,
  capability: FeedbackAttentionCapability,
): boolean {
  if (!actor) return false;
  if (capability === "view")
    return [
      "support.platform.view",
      "support.platform.manage",
      "support.notify",
      "customer-feedback.privacy.export-sensitive-feedback",
    ].some((permission) => actor.permissions.includes(permission));
  if (capability === "export") return actor.permissions.includes("customer-feedback.privacy.export-sensitive-feedback");
  if (capability === "notify")
    return actor.permissions.includes("support.notify") || actor.permissions.includes("support.platform.manage");
  if (capability === "manage") return actor.permissions.includes("support.platform.manage");
  return false;
}

export function feedbackAttentionRoutePermission(capability: FeedbackAttentionCapability): string {
  if (capability === "view") return "support.platform.view";
  if (capability === "notify") return "support.notify";
  if (capability === "export") return "customer-feedback.privacy.export-sensitive-feedback";
  return "support.platform.manage";
}

export function feedbackAttentionExportAllowed(actor: FeedbackAttentionApiActor | null | undefined): boolean {
  return canAccessFeedbackAttention(actor, "export");
}
