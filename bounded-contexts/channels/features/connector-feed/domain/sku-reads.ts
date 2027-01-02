import {
  readTcgplayerSkuFacts,
  type TcgplayerSkuObservation,
} from "@chase-sets/tcgplayer-market-observations/sku-facts";
import { assertClosedRecord } from "../../connections/domain/validation";

/**
 * SKU reads let the seller's paired connector observe what TCGplayer's own product detail says
 * about each listed SKU (condition, printing, language), so Inventory can link the SKU to an exact
 * Catalog Product. Chase Sets never reads TCGplayer itself: the server only hands out bounded work
 * and admits closed results. A claim carries the SKUs of exactly one product, at most
 * `skuReadsPerClaim` of them, so it costs the connector one provider request. Claims share the
 * connection's provider dispatch window with order history, so one read is out at a time. The
 * connector's request budget spaces them for each TCGplayer host; a read that was not answered
 * also holds the window for `skuReadCooldownMs`, or longer when TCGplayer asks for it.
 */
export const skuReadsPerClaim = 20;
export const skuReadLeaseSeconds = 120;
export const skuReadCooldownMs = 10_000;
/** The longest backoff a connector's report of TCGplayer's Retry-After may impose on the connection. */
export const skuReadMaxRetryAfterSeconds = 3_600;

export type SkuReadWork = Readonly<{ skuId: string; productId: string; evidenceDigest: string; claim: number }>;
/**
 * One claim's work and its deadline, in server epoch milliseconds: the end of the SKUs' lease. The
 * connector makes no provider request once the deadline is near, however late the claim arrived
 * or however long it waited for its turn.
 */
export type SkuReadClaim = Readonly<{ expiresAt: number; items: readonly SkuReadWork[] }>;
/** `incomplete` covers throttles, refusals, timeouts and anything else that is not an answer. */
export type SkuReadOutcome = TcgplayerSkuObservation | Readonly<{ kind: "incomplete" }>;
export type SkuReadResult = Readonly<{ skuId: string; evidenceDigest: string; claim: number; outcome: SkuReadOutcome }>;
/**
 * Whether TCGplayer answered this read about any of its SKUs. The connector then asks for its next
 * read right away; anything else waits, so a failing read is never repeated in a tight loop.
 */
export function skuReadsAnswered(results: readonly SkuReadResult[]): boolean {
  return results.some(({ outcome: { kind } }) => kind === "observed" || kind === "sku-absent");
}
export type SkuListing = Readonly<{
  productLine: string;
  setName: string;
  productName: string;
  number: string;
  condition: string;
}>;

/** Inventory's channel SKU links, as Channels' connector transport uses them, and their stock's last count. */
export type ChannelSkuReadPort = Readonly<{
  noteListed(
    input: Readonly<{
      accountId: string;
      connectionId: string;
      /** `inStock` SKUs are read first. */
      listings: readonly Readonly<{ skuId: string; listing: SkuListing; inStock: boolean }>[];
      /** The export's admission order: an export older than one already noted opens nothing. */
      exportSequence: string;
    }>,
  ): Promise<unknown>;
  pending(accountId: string): Promise<boolean>;
  /** Whether the account has any SKU link yet. */
  linked(accountId: string): Promise<boolean>;
  claim(
    input: Readonly<{ accountId: string; limit: number; leaseSeconds: number }>,
  ): Promise<readonly Readonly<{ skuId: string; evidenceDigest: string; claim: number; productId: string | null }>[]>;
  record(input: Readonly<{ accountId: string; results: readonly SkuReadResult[] }>): Promise<unknown>;
  /**
   * The exact product each SKU is matched to, or null when the seller ignored it, and what TCGplayer
   * calls its printing and language. A SKU that is not settled yet is left out.
   */
  products(input: Readonly<{ accountId: string; skuIds: readonly string[] }>): Promise<
    readonly Readonly<{
      skuId: string;
      product: SkuProduct | null;
      printing?: string | null;
      language?: string | null;
    }>[]
  >;
  /**
   * When an item's stock was last counted: `countedAt` by a file or by coming into stock,
   * `correctedAt` by the seller's own correction. Null while Inventory does not show the item yet.
   */
  stockCount(
    input: Readonly<{ accountId: string; inventoryItemId: string }>,
  ): Promise<Readonly<{ countedAt: string; correctedAt: string | null }> | null>;
}>;
export type SkuProduct = Readonly<{
  catalogItemId: string;
  selectedOptions: readonly Readonly<{ dimensionId: string; optionId: string }>[];
}>;

const ID = /^[1-9]\d{0,15}$/;
const DIGEST = /^[0-9a-f]{64}$/;

function invalid(): never {
  throw new Error("sku-reads-invalid");
}

function identity(value: Record<string, unknown>) {
  const { skuId, evidenceDigest, claim } = value;
  if (
    typeof skuId !== "string" ||
    !ID.test(skuId) ||
    typeof evidenceDigest !== "string" ||
    !DIGEST.test(evidenceDigest) ||
    typeof claim !== "number" ||
    !Number.isSafeInteger(claim) ||
    claim < 1
  )
    invalid();
  return { skuId, evidenceDigest, claim };
}

function bounded<T extends { skuId: string }>(value: unknown, read: (entry: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > skuReadsPerClaim) invalid();
  const entries = value.map(read);
  if (new Set(entries.map((entry) => entry.skuId)).size !== entries.length) invalid();
  return entries;
}

/** The claim's work list: closed records, one per SKU of a single product, at most one claim's worth. */
export function parseSkuReadWork(value: unknown): readonly SkuReadWork[] {
  const work = bounded(value, (entry) => {
    assertClosedRecord(entry, ["skuId", "productId", "evidenceDigest", "claim"], "SKU read work");
    const { productId } = entry;
    if (typeof productId !== "string" || !ID.test(productId)) invalid();
    return { ...identity(entry), productId };
  });
  if (new Set(work.map((item) => item.productId)).size !== 1) invalid();
  return work;
}

/** A claim as the connector receives it: its deadline and its work list. */
export function parseSkuReadClaim(value: unknown): SkuReadClaim {
  assertClosedRecord(value, ["expiresAt", "items"], "SKU read claim");
  const { expiresAt } = value;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 1) invalid();
  return { expiresAt, items: parseSkuReadWork(value.items) };
}

function outcome(value: unknown, skuId: string): SkuReadOutcome {
  assertClosedRecord(value, ["kind", "facts"], "SKU read outcome");
  const { kind } = value;
  if (kind === "observed") {
    const facts = readTcgplayerSkuFacts(value.facts);
    if (!facts || facts.skuId !== skuId) invalid();
    return { kind, facts };
  }
  if ((kind !== "sku-absent" && kind !== "unreadable" && kind !== "incomplete") || Object.hasOwn(value, "facts"))
    invalid();
  return { kind };
}

export type SkuReadAdmission = Readonly<{ results: readonly SkuReadResult[]; retryAfterSeconds: number | null }>;

/**
 * A connector's report: its results, and the backoff TCGplayer asked for when it throttled the
 * read (whole seconds from its Retry-After), which the server applies to the whole connection.
 */
export function parseSkuReadAdmission(value: unknown): SkuReadAdmission {
  assertClosedRecord(value, ["inboundKind", "results", "retryAfterSeconds"], "SKU read admission");
  if (value.inboundKind !== "sku-facts/v1") invalid();
  const { retryAfterSeconds } = value;
  if (
    retryAfterSeconds !== undefined &&
    (typeof retryAfterSeconds !== "number" ||
      !Number.isSafeInteger(retryAfterSeconds) ||
      retryAfterSeconds < 1 ||
      retryAfterSeconds > 86_400)
  )
    invalid();
  return { results: parseSkuReadResults(value.results), retryAfterSeconds: retryAfterSeconds ?? null };
}

/** A connector's results: closed records naming the claimed SKU, one per SKU, at most one claim's worth. */
export function parseSkuReadResults(value: unknown): readonly SkuReadResult[] {
  return bounded(value, (entry) => {
    assertClosedRecord(entry, ["skuId", "evidenceDigest", "claim", "outcome"], "SKU read result");
    const read = identity(entry);
    return { ...read, outcome: outcome(entry.outcome, read.skuId) };
  });
}
