import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { BETA_WAVE_LAUNCH_POLICY_VALUE, betaWavePolicy } from "../domain/wave-policy";

const seedContext: EventStoreContext = {
  tenantId: "tnt_public_presence" as TenantId,
  audit: {
    performedByUserId: "usr_public_presence" as UserId,
    forAccountId: "acc_public_presence" as AccountId,
  },
};

/** Puts the launch wave in force when the policy never had a document. */
export async function seedFirstBetaWavePolicy(services: Readonly<{ policies: PolicyRuntime }>) {
  await services.policies.createFirstPolicyDocument(
    betaWavePolicy,
    {
      value: BETA_WAVE_LAUNCH_POLICY_VALUE,
      effectiveFrom: "2026-07-12T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: "usr_public_presence",
    },
    seedContext,
  );
}
