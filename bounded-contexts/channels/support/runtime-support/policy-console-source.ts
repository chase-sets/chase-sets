import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { channelHealthPolicy } from "../../features/connection-health/domain/policy";
import { connectorTransportPolicy } from "../../features/connector-feed/domain/policy";
import { tcgplayerStagedImportDispatchPolicy } from "../../features/connector-feed/domain/staged-import-policy";
import { ebaySellerSetupReconciliationPolicy } from "../../features/ebay-connection/domain/setup-reconciliation";
import { tcgplayerManualClaimLeasePolicy } from "../../features/manual-sync/domain/policy";
import { outboundOperationBudgetPolicy } from "../../features/outbound-sync/domain/policy";
import {
  channelOutboundKillSwitchPolicy,
  channelReconciliationPolicy,
} from "../../features/reconciliation/domain/policy";
import { tcgplayerStagedImportPolicy } from "../../features/tcgplayer-csv/domain/policy";

export function createChannelsPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "channels",
    db,
    definitions: [
      tcgplayerStagedImportDispatchPolicy,
      channelOutboundKillSwitchPolicy,
      tcgplayerStagedImportPolicy,
      tcgplayerManualClaimLeasePolicy,
      connectorTransportPolicy,
      outboundOperationBudgetPolicy,
      channelReconciliationPolicy,
      channelHealthPolicy,
      ebaySellerSetupReconciliationPolicy,
    ],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
