import type { ResolvedActor } from "@chase-sets/auth-context";

export function evidenceActor(
  role: string,
  permissions: readonly string[],
  granted = false,
  accountId = "acc_buyer",
): ResolvedActor {
  return {
    sessionId: "ses_operator",
    tenantId: "tnt_identity",
    userId: "usr_operator",
    accountId,
    membershipId: "mbr_operator",
    roleKey: role,
    permissions,
    ...(granted
      ? { capabilityAssignments: [{ key: "support.evidence.any-case", assignmentId: "acap_current", version: 3 }] }
      : {}),
  };
}

/** Support staff as platform-admin holds the permissions: the account ones and the platform ones. */
export function staffEvidenceActor(granted = true, accountId = "acc_operator"): ResolvedActor {
  return evidenceActor(
    "platform-admin",
    ["support.view", "support.manage", "support.platform.view", "support.platform.manage"],
    granted,
    accountId,
  );
}
