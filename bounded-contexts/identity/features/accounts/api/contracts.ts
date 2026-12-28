import type { AccountEnforcementReference } from "@chase-sets/event-core";

export type AccountEnforcementRequest<Reason extends string> = Readonly<{
  reason: Reason;
  reference: AccountEnforcementReference | null;
}>;
