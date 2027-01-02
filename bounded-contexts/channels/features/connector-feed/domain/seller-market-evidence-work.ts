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

/** A condition, printing or language as TCGplayer writes it. A row with any other is refused. */
const MARKET_LABEL = /^[A-Za-z0-9 ()'&,./+-]{1,64}$/;
export const isMarketLabel = (value: unknown): value is string => typeof value === "string" && MARKET_LABEL.test(value);

/** The only printing and language a product's asks are read in. What is absent is read in all of them. */
export type MarketListingsOnly = Readonly<{ printing?: string; language?: string }>;
/** By product id. */
export type MarketListingsOnlyByProduct = Readonly<Record<string, MarketListingsOnly>>;

/** One issued request, and the seller digest the connection is bound to (null before the first report). */
export type SellerMarketEvidenceWork = Readonly<{
  request: TcgplayerMarketObservationRequest;
  seller: string | null;
  listingsOnly?: MarketListingsOnlyByProduct;
}>;

/**
 * Reads the claim's X-Channel-Market-Evidence-Listings header. It has its own header because an installed
 * extension refuses a request with a member it doesn't know. One that ignores it, or can't read it, reads
 * the asks of every printing and language, which holds the wanted ones too.
 */
export function parseMarketListingsOnly(header: string | null): MarketListingsOnlyByProduct {
  let value: unknown;
  try {
    value = JSON.parse(header ?? "null");
  } catch {
    return {};
  }
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).map(([productId, only]: [string, { printing?: unknown; language?: unknown } | null]) => [
      productId,
      {
        ...(isMarketLabel(only?.printing) && { printing: only.printing }),
        ...(isMarketLabel(only?.language) && { language: only.language }),
      },
    ]),
  );
}

export function parseSellerMarketEvidenceWork(value: unknown): SellerMarketEvidenceWork {
  assertClosedRecord(value, ["request", "seller"], "market evidence work");
  const { request, seller } = value;
  if (seller !== null && (typeof seller !== "string" || !/^[0-9a-f]{64}$/.test(seller)))
    throw new Error("market-evidence-work-refused");
  const parsed = parseTcgplayerMarketObservationRequest(request);
  if (parsed.phase !== "secondary" || parsed.posture === null) throw new Error("market-evidence-work-refused");
  return { request: parsed, seller };
}
