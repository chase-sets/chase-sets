import {
  parseTcgplayerMarketObservationRequest,
  type SecondaryProduct,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import { assertClosedRecord } from "../../connections/domain/validation";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// The claim hands the seller's connector one issued request. The connector reads it in the
// seller's own browser and answers it once; it never chooses products or policy itself.

/** Clock skew allowed between the seller's browser and the database. */
export const sellerMarketEvidenceClockToleranceMs = 120_000;

/**
 * "complete" means every reported result was read. When TCGplayer reported a total, the rows
 * read must account for all of it; otherwise the endpoint's coverage is not complete.
 */
export function sellerMarketEvidenceCoverageReconciles(product: SecondaryProduct): boolean {
  const { sales, listings } = product;
  if (
    sales.coverage === "complete" &&
    (sales.returnedCount !== sales.rows.length + sales.rejectedRows ||
      (sales.lastReportedTotal !== null && sales.returnedCount !== sales.lastReportedTotal))
  )
    return false;
  // The seller's own asks are removed after reading, so fewer rows than were returned is expected.
  if (
    listings.coverage === "complete" &&
    (listings.returnedCount < listings.rows.length + listings.rejectedRows ||
      (listings.reportedTotal !== null && listings.returnedCount !== listings.reportedTotal))
  )
    return false;
  return true;
}

/** One issued request, and the seller digest the connection is bound to (null before the first report). */
export type SellerMarketEvidenceWork = Readonly<{
  request: TcgplayerMarketObservationRequest;
  seller: string | null;
}>;

export function parseSellerMarketEvidenceWork(value: unknown): SellerMarketEvidenceWork {
  assertClosedRecord(value, ["request", "seller"], "market evidence work");
  const { request, seller } = value;
  if (seller !== null && (typeof seller !== "string" || !/^[0-9a-f]{64}$/.test(seller)))
    throw new Error("market-evidence-work-refused");
  const parsed = parseTcgplayerMarketObservationRequest(request);
  if (parsed.phase !== "secondary" || parsed.posture === null) throw new Error("market-evidence-work-refused");
  return { request: parsed, seller };
}
