import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { reserveReadyToShipCanary } from "../../outbound-sync/api/ready-to-ship-canary";
import { canarySalePullId, type CanaryHandoff } from "../../outbound-sync/domain/ready-to-ship-canary";

// What the connector extension's whole-loop test needs from this context: the TCGplayer stand-in and the
// server's own encodings. It is test support, exported apart from the client and server entries.
export { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
export { marketEvidenceSellerDigest } from "../domain/market-evidence";
export {
  header,
  privateSentinel,
  row,
  standInProvider,
  standInSellerKey,
  storedLiveBasis,
} from "./staged-import-executor-test-support";

/** One sealed Ready to Ship sale, reserved by the server's own reservation code over a synthetic database answer. */
export async function reserveSyntheticCanary(
  input: Readonly<{ connectionId: string; pairingId: string; now: number }>,
) {
  const pageClaim = crypto.randomUUID();
  const reservedAt = new Date(input.now).toISOString();
  const handoff: CanaryHandoff = {
    pageClaim,
    target: { connectionId: input.connectionId, pairingId: input.pairingId },
    sealDigest: "a".repeat(64),
    finishedAt: reservedAt,
    expiresAt: new Date(input.now + 300_000).toISOString(),
    sales: [
      {
        version: 1,
        kind: "order",
        pullId: canarySalePullId(pageClaim),
        orderNumber: "SYNTHETIC-CANARY-ORDER",
        soldAt: reservedAt,
        cancelled: false,
        lines: [{ productId: "1", skuId: "2", quantity: 1, unitPriceAmount: "1.00" }],
      },
    ],
  };
  const answers: unknown[][] = [[{ handoff }], [{ page_claim: pageClaim }]];
  const db = {
    query: async () => {
      const rows = answers.shift();
      if (!rows) throw new Error("synthetic-canary-query-refused");
      return { rows, rowCount: rows.length };
    },
  } as unknown as PgQueryable;
  const reservation = await reserveReadyToShipCanary(db, {
    connectionId: input.connectionId,
    claimant: { claimantKind: "connector", claimantId: input.pairingId },
    grantId: "synthetic-grant",
    providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
    reservedAt,
    leaseExpiresAt: new Date(input.now + 1_800_000).toISOString(),
  });
  if (!reservation) throw new Error("synthetic-canary-refused");
  return reservation;
}
