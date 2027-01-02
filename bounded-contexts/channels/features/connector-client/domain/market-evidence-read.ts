import {
  canonicalizeTcgplayerMarketObservationBatch,
  parseTcgplayerMarketObservationBatch,
  type HttpStatusClass,
  type Listing,
  type ListingsMetadata,
  type Sale,
  type SalesMetadata,
  type SecondaryProduct,
  type TcgplayerMarketObservationBatch,
} from "@chase-sets/tcgplayer-market-observations";
import {
  isMarketLabel,
  sellerMarketEvidenceClockToleranceMs,
  sellerMarketEvidenceCoverageReconciles,
  type SellerMarketEvidenceWork,
} from "../../connector-feed/domain/seller-market-evidence-work";
import type { SellerMarketEvidenceSubmission } from "../../connector-feed/domain/seller-market-evidence";
import { isChallenge, isRedirect } from "./tcgplayer-scheduler";
import { anonymizeListingsExcludingSeller, marketEvidenceSellerDigest, type ObservedListing } from "./market-evidence";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// Reads one issued request in the seller's own browser. Its TCGplayer session is used for two
// things: to learn which seller is signed in, and to read a card's latest sales, because TCGplayer
// shows fewer of them without a sign-in (salesShownSignedOut). Listings are read without it. The
// session itself never leaves the browser. Nothing read here is stored, logged or sent anywhere
// except the one answer to the request, and the seller's own listings are removed before any other
// seller is numbered.

export type MarketEvidenceEndpoint = "session" | "sales" | "listings";
type Ports = {
  /**
   * Every TCGplayer read goes through this port, and nothing else here touches the network.
   * The connector's per-connection request budget paces, orders and backs off each endpoint,
   * so the reader does no pacing of its own. `fence` runs inside the budget slot just before
   * the send and throws when the read may no longer happen; `build` makes the request only
   * then, so its timeout starts when it is sent rather than while it waits for a slot.
   */
  send(
    endpoint: MarketEvidenceEndpoint,
    signal: AbortSignal,
    build: () => Request,
    fence: () => Promise<void>,
  ): Promise<Response>;
  /** False once the connector is no longer paired and idle, or market access was withdrawn. */
  permitted(): Promise<boolean>;
  /** Server-aligned clock, so every capture time falls inside the request's admission window. */
  now(): number;
  /** Seller-local sign-in evidence from the session check: never the session, only signed in or out. */
  signedIn?(signedIn: boolean): Promise<void> | void;
};
export type MarketEvidenceReadResult =
  | Readonly<{ kind: "submission"; submission: SellerMarketEvidenceSubmission }>
  | Readonly<{ kind: "wrong-seller" | "sign-in" | "unavailable" }>;

const sessionUrl = "https://sp-api.tcgplayer.com/account/auth-detail?api-version=1.0";
const salesUrl = (productId: number) => `https://mpapi.tcgplayer.com/v2/product/${productId}/latestsales`;
const listingsUrl = (productId: number) => `https://mp-search-api.tcgplayer.com/v1/product/${productId}/listings`;
/** Requests live 15 minutes on the server. Stop reading with a minute to spare for the answer. */
const readWindowMs = 14 * 60_000;
const bodyCapBytes = 1_048_576;
const maxSaleQuantity = 100_000;
const maxMoneyCents = 999_999_999;

class SignIn extends Error {}
class Stop extends Error {}
type Read =
  | { ok: true; json: unknown }
  | { ok: false; httpStatusClass: Exclude<HttpStatusClass, "none">; turnedAway?: boolean; redirected?: boolean };

export async function readSellerMarketEvidence(
  work: SellerMarketEvidenceWork,
  connectionId: string,
  ports: Ports,
): Promise<MarketEvidenceReadResult> {
  const { request } = work;
  const posture = request.posture;
  if (!posture) return { kind: "unavailable" };
  // A request dated in the future is not one the server issued for now: read nothing.
  if (Date.parse(request.issuedAt) > ports.now() + sellerMarketEvidenceClockToleranceMs) return { kind: "unavailable" };
  const deadline = Date.parse(request.issuedAt) + readWindowMs;
  const instant = () => new Date(ports.now()).toISOString();

  async function read(
    endpoint: MarketEvidenceEndpoint,
    url: string,
    body: object | null,
    credentials: RequestCredentials,
  ): Promise<Read> {
    const remaining = deadline - ports.now();
    if (remaining <= 0) throw new Stop();
    // Waiting for a budget slot past the read window abandons the read rather than sending it late.
    const window = AbortSignal.timeout(remaining);
    let response: Response;
    try {
      response = await ports.send(
        endpoint,
        window,
        () =>
          new Request(url, {
            // Seen but never followed: a redirect leads to a sign-in or a check page.
            redirect: "manual",
            credentials,
            cache: "no-store",
            signal: AbortSignal.timeout(posture!.timeoutMs),
            ...(body
              ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
              : {}),
          }),
        async () => {
          if (!(await ports.permitted()) || ports.now() >= deadline) throw new Stop();
        },
      );
    } catch (error) {
      if (error instanceof Stop || window.aborted) throw new Stop();
      // A refused slot guard (for example the server no longer authorizes reads) ends the request.
      if (!(await ports.permitted())) throw new Stop();
      // A failed send or a cooling-down endpoint: this endpoint was not read.
      return { ok: false, httpStatusClass: "other" };
    }
    if (isRedirect(response)) return { ok: false, httpStatusClass: "other", redirected: true };
    if (response.status >= 400 && response.status < 500)
      return { ok: false, httpStatusClass: "4xx", turnedAway: response.status === 429 || isChallenge(response) };
    if (response.status >= 500 && response.status < 600) return { ok: false, httpStatusClass: "5xx" };
    if (
      response.status !== 200 ||
      response.redirected ||
      !response.body ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")
    )
      return { ok: false, httpStatusClass: "other" };
    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let bytes = 0;
      let text = "";
      for (let item = await reader.read(); !item.done; item = await reader.read()) {
        bytes += item.value.byteLength;
        if (bytes > bodyCapBytes) {
          await reader.cancel();
          return { ok: false, httpStatusClass: "other" };
        }
        text += decoder.decode(item.value, { stream: true });
      }
      return { ok: true, json: JSON.parse(text + decoder.decode()) };
    } catch {
      return { ok: false, httpStatusClass: "other" };
    }
  }

  async function readSales(productId: number): Promise<SecondaryProduct["sales"]> {
    const cap = Math.min(posture!.salesLimit, posture!.salesPageSize * posture!.salesPageBudget);
    const rows: Sale[] = [];
    const meta: { -readonly [K in keyof SalesMetadata]: SalesMetadata[K] } = {
      coverage: "unknown",
      pagesFetched: 0,
      returnedCount: 0,
      firstReportedTotal: null,
      lastReportedTotal: null,
      firstResultCount: null,
      lastResultCount: null,
      lastNextPage: null,
    };
    let rejectedRows = 0;
    let offset = 0;
    let requestedAt: string | null = null;
    let responseObservedAt: string | null = null;
    for (;;) {
      if (meta.pagesFetched === posture!.salesPageBudget) {
        meta.coverage = "page-budget-truncated";
        break;
      }
      const at = instant();
      const result = await read(
        "sales",
        salesUrl(productId),
        {
          conditions: posture!.salesConditions,
          languages: posture!.salesLanguages,
          variants: posture!.salesVariants,
          listingType: posture!.salesListingType,
          offset,
          limit: posture!.salesPageSize,
        },
        "include",
      );
      if (!result.ok && result.redirected) throw new SignIn();
      requestedAt ??= at;
      const page = result.ok ? salesPage(result.json) : null;
      if (!page) {
        if (meta.pagesFetched === 0)
          return {
            ...unavailable("include", result.ok ? "other" : result.httpStatusClass, requestedAt),
            pagesFetched: 0,
            returnedCount: 0,
            firstReportedTotal: null,
            lastReportedTotal: null,
            firstResultCount: null,
            lastResultCount: null,
            lastNextPage: null,
          };
        // A later page failed: keep what was read, and say coverage is unknown.
        meta.coverage = "unknown";
        break;
      }
      responseObservedAt = instant();
      meta.pagesFetched++;
      if (meta.firstReportedTotal === null) meta.firstReportedTotal = page.totalResults;
      if (meta.firstResultCount === null) meta.firstResultCount = page.resultCount;
      meta.lastReportedTotal = page.totalResults;
      meta.lastResultCount = page.resultCount;
      meta.lastNextPage = page.nextPage;
      offset += page.data.length;
      let capped = false;
      for (const raw of page.data.slice(0, posture!.salesPageSize)) {
        if (rows.length + rejectedRows >= cap) {
          capped = true;
          break;
        }
        const sale = toSale(raw);
        if (sale) rows.push(sale);
        else rejectedRows++;
      }
      if (capped || rows.length + rejectedRows >= cap) {
        meta.coverage = page.nextPage === "Yes" || capped ? "request-cap-truncated" : "complete";
        break;
      }
      if (page.nextPage !== "Yes" || page.data.length === 0) {
        meta.coverage = "complete";
        break;
      }
    }
    meta.returnedCount = rows.length + rejectedRows;
    // Complete means every reported sale was read; a reported total the rows don't reach is not.
    if (
      meta.coverage === "complete" &&
      (meta.firstReportedTotal !== meta.lastReportedTotal ||
        (meta.lastReportedTotal !== null && meta.returnedCount !== meta.lastReportedTotal))
    )
      meta.coverage = "inconsistent";
    return {
      status: "observed",
      httpStatusClass: "none",
      credentialsMode: "include",
      requestedAt,
      responseObservedAt,
      rejectedRows,
      rows,
      ...meta,
    };
  }

  async function readListings(productId: number, sellerKey: string): Promise<SecondaryProduct["listings"]> {
    const only = work.listingsOnly?.[String(productId)];
    const size = posture!.listingsPageSize;
    const ceiling = moneyCents(posture!.listingsDeliveredCeiling)!;
    const observed: ObservedListing[] = [];
    let coverage: ListingsMetadata["coverage"] = "unknown";
    let pagesFetched = 0;
    let rejectedRows = 0;
    let firstTotal: number | null = null;
    let reportedTotal: number | null = null;
    let requestedAt: string | null = null;
    let responseObservedAt: string | null = null;
    pages: for (;;) {
      if (pagesFetched === posture!.listingsPageBudget) {
        coverage = "page-budget-truncated";
        break;
      }
      const at = instant();
      const result = await read(
        "listings",
        listingsUrl(productId),
        {
          filters: {
            term: {
              sellerStatus: "Live",
              channelId: 0,
              // A listing with its own photo is often another card under this one's name.
              listingType: ["standard"],
              ...(only?.printing ? { printing: [only.printing] } : {}),
              ...(only?.language ? { language: [only.language] } : {}),
              ...(posture!.listingsVerifiedOnly ? { "verified-seller": true } : {}),
            },
            range: { quantity: { gte: 1 } },
            exclude: { channelExclusion: 0 },
          },
          from: pagesFetched * size,
          size,
          sort: { field: "price+shipping", order: "asc" },
          context: { shippingCountry: "US", cart: {} },
        },
        "omit",
      );
      requestedAt ??= at;
      const page = result.ok ? listingsPage(result.json) : null;
      if (!page) {
        if (pagesFetched === 0)
          return {
            ...unavailable("omit", result.ok ? "other" : result.httpStatusClass, requestedAt),
            pagesFetched: 0,
            returnedCount: 0,
            reportedTotal: null,
          };
        coverage = "unknown";
        break;
      }
      responseObservedAt = instant();
      pagesFetched++;
      if (firstTotal === null) firstTotal = page.totalResults;
      reportedTotal = page.totalResults;
      for (const raw of page.results.slice(0, size)) {
        const listing = toListing(raw);
        if (!listing) {
          rejectedRows++;
          continue;
        }
        // Asks arrive cheapest first. Past the ceiling the rest are left unread.
        if (moneyCents(listing.price)! + moneyCents(listing.sellerShippingPrice)! > ceiling) {
          coverage = "ceiling-truncated";
          break pages;
        }
        observed.push(listing);
      }
      const fetched = pagesFetched * size;
      if (page.results.length < size || (page.totalResults !== null && fetched >= page.totalResults)) {
        coverage =
          firstTotal === reportedTotal && (reportedTotal === null || observed.length + rejectedRows === reportedTotal)
            ? "complete"
            : "inconsistent";
        break;
      }
    }
    // The seller's own asks are dropped before any other seller is numbered.
    const rows: Listing[] = anonymizeListingsExcludingSeller(observed, sellerKey);
    return {
      status: "observed",
      httpStatusClass: "none",
      credentialsMode: "omit",
      requestedAt,
      responseObservedAt,
      rejectedRows,
      rows,
      coverage,
      pagesFetched,
      returnedCount: observed.length + rejectedRows,
      reportedTotal,
    };
  }

  let sellerKnown = false;
  try {
    const session = await read("session", sessionUrl, null, "include");
    if (!session.ok) {
      // A slow-down or a challenge says nothing about who is signed in.
      if (session.redirected || (session.httpStatusClass === "4xx" && !session.turnedAway)) throw new SignIn();
      return { kind: "unavailable" };
    }
    const sellerKey = (session.json as { seller?: { sellerKey?: unknown } } | null)?.seller?.sellerKey;
    if (typeof sellerKey !== "string" || !sellerKey.trim() || sellerKey.length > 512) throw new SignIn();
    const seller = await marketEvidenceSellerDigest(connectionId, sellerKey);
    // Another seller is signed in: read nothing more. The server would refuse the answer anyway.
    // That session is no recovery for the bound seller, and it replaces an earlier positive.
    if (work.seller !== null && seller !== work.seller) {
      await ports.signedIn?.(false);
      return { kind: "wrong-seller" };
    }
    // Signed in only once the session decoded to a seller and that seller is the bound one.
    await ports.signedIn?.(true);
    sellerKnown = true;
    const products: SecondaryProduct[] = [];
    for (const product of request.products)
      products.push({
        productId: product.productId,
        sales: await readSales(product.productId),
        listings: await readListings(product.productId, sellerKey),
        history: {
          status: "not-requested",
          httpStatusClass: "none",
          credentialsMode: null,
          requestedAt: null,
          responseObservedAt: null,
          rejectedRows: 0,
          rows: [],
          coverage: "unknown",
          resultCount: 0,
          bucketCount: 0,
        },
      });
    // An answer with nothing observed is not evidence; the request simply expires.
    if (!products.some((product) => product.sales.status === "observed" || product.listings.status === "observed"))
      return { kind: "unavailable" };
    if (!products.every(sellerMarketEvidenceCoverageReconciles)) return { kind: "unavailable" };
    const batch: TcgplayerMarketObservationBatch = {
      contractVersion: 1,
      requestId: request.requestId,
      phase: request.phase,
      posture,
      products,
    };
    const text = canonicalizeTcgplayerMarketObservationBatch(batch);
    // Never send what the server would refuse.
    parseTcgplayerMarketObservationBatch(text, request);
    return {
      kind: "submission",
      submission: {
        inboundKind: "seller-market-evidence/v1",
        requestId: request.requestId,
        seller,
        ownListingsExcluded: true,
        batch: text,
      },
    };
  } catch (error) {
    // Redirected sales ask for a sign-in, but the seller check just answered, so orders don't wait for one.
    if (error instanceof SignIn && !sellerKnown) await ports.signedIn?.(false);
    return { kind: error instanceof SignIn ? "sign-in" : "unavailable" };
  }
}

function unavailable(
  credentialsMode: "omit" | "include",
  httpStatusClass: Exclude<HttpStatusClass, "none">,
  requestedAt: string | null,
) {
  return {
    status: "unavailable" as const,
    httpStatusClass,
    credentialsMode,
    requestedAt,
    responseObservedAt: null,
    rejectedRows: 0,
    rows: [],
    coverage: "unknown" as const,
  };
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function salesPage(value: unknown): {
  nextPage: "Yes" | "";
  totalResults: number | null;
  resultCount: number | null;
  data: unknown[];
} | null {
  if (!value || typeof value !== "object") return null;
  const page = value as Record<string, unknown>;
  const nextPage = page.nextPage === "Yes" ? "Yes" : page.nextPage === "" ? "" : null;
  if (nextPage === null || !Array.isArray(page.data)) return null;
  return { nextPage, totalResults: count(page.totalResults), resultCount: count(page.resultCount), data: page.data };
}

function listingsPage(value: unknown) {
  const result = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(result) || result.length !== 1) return null;
  const page = result[0] as Record<string, unknown> | null;
  if (!page || typeof page !== "object" || !Array.isArray(page.results)) return null;
  return { totalResults: count(page.totalResults), results: page.results as unknown[] };
}

function label(value: unknown): string | null {
  return isMarketLabel(value) ? value : null;
}

/** A price as the contract's money text, or null when it is not a whole number of cents in range. */
function money(value: unknown): string | null {
  const cents =
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value * 100)
      : typeof value === "string" && /^\d{1,7}(?:\.\d{1,2})?$/.test(value)
        ? Math.round(Number(value) * 100)
        : null;
  if (cents === null || cents > maxMoneyCents) return null;
  if (typeof value === "number" && Math.abs(value * 100 - cents) > 1e-6) return null;
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function moneyCents(value: string): number | null {
  const match = /^(\d+)\.(\d{2})$/.exec(value);
  return match ? Number(match[1]) * 100 + Number(match[2]) : null;
}

function toSale(value: unknown): Sale | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const [condition, variant, language, listingType] = [
    label(raw.condition),
    label(raw.variant),
    label(raw.language),
    label(raw.listingType),
  ];
  const purchasePrice = money(raw.purchasePrice);
  const shippingPrice = money(raw.shippingPrice);
  const quantity = raw.quantity;
  const soldAt = typeof raw.orderDate === "string" ? Date.parse(raw.orderDate) : NaN;
  if (
    !condition ||
    !variant ||
    !language ||
    !listingType ||
    purchasePrice === null ||
    shippingPrice === null ||
    typeof quantity !== "number" ||
    !Number.isSafeInteger(quantity) ||
    quantity < 0 ||
    quantity > maxSaleQuantity ||
    !Number.isFinite(soldAt)
  )
    return null;
  return {
    condition,
    variant,
    language,
    listingType,
    quantity,
    purchasePrice,
    shippingPrice,
    orderDate: new Date(soldAt).toISOString(),
  };
}

function toListing(value: unknown): ObservedListing | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const [condition, printing, language] = [label(raw.condition), label(raw.printing), label(raw.language)];
  const price = money(raw.price);
  const sellerShippingPrice = money(raw.sellerShippingPrice);
  const sellerKey = raw.sellerKey;
  if (
    !condition ||
    !printing ||
    !language ||
    price === null ||
    sellerShippingPrice === null ||
    typeof sellerKey !== "string" ||
    !sellerKey.trim() ||
    sellerKey.length > 512
  )
    return null;
  return { sellerKey, condition, printing, language, price, sellerShippingPrice };
}
