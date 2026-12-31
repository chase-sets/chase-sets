/** Who may give an account what it may do beyond its role, as both hosts are told. Nothing here is loaded with it. */
export const instance = JSON.stringify(["support-deployment-instance/v1", "parity", "platform"]);
export const release = "5e".repeat(20);
/** The setting, for a revision of it. A platform administrator and an owner are named, in no order. */
export const authorityOf = (revision: number, change: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({
    version: 1,
    environment: "test",
    deploymentInstance: instance,
    authorityId: "parity",
    revision,
    adminUserIds: ["usr_01H00000000000000000000009", "usr_01H00000000000000000000001"],
    ...change,
  });
export const authoritySetting = "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON";
export const administration = {
  [authoritySetting]: authorityOf(1),
  CHASE_SETS_DEPLOYMENT_INSTANCE: instance,
  CHASE_SETS_IMPLEMENTATION_SHA: release,
} as const;
