import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";

/**
 * The Live result of one Move to Live, proven only by a fresh Live export read after the move. A Staged
 * readback is never Live evidence, and a move acknowledgement is never proof that a listing changed.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */

/** Ceilings any recorded qualification's Live readback limits must stay within. */
export const tcgplayerLiveMoveReadbackCeilings = Object.freeze({ maxBytes: 33_554_432, maxRecords: 200_000 });
export const tcgplayerLiveMoveMaxMembers = 500;

/** What a bound run's member must look like on Live after the move, as the extension declares it. */
export type TcgplayerLiveMoveMember = Readonly<{
  operationId: string;
  /** The bound member's listing identity: its SKU key and condition, as the server composed it. */
  externalListingId: string;
  basisTotalQuantity: number;
  basisPriceAmountMinor: number;
  targetQuantity: number;
  targetPriceAmountMinor: number;
}>;

/**
 * The post-state a move must leave, journaled before the move is sent, sorted by operation. It names
 * each member's listing identity and Chase Sets' own targets, never a seller column, so a reconciliation
 * after a restart can settle every member without the bound run.
 */
export type TcgplayerLiveMoveExpectedState = Readonly<{ members: readonly TcgplayerLiveMoveMember[] }>;

/** One member's Live row, as the Live export reports it. */
export type TcgplayerLiveMoveRow = Readonly<{
  externalKey: string;
  conditionText: string | null;
  totalQuantity: number;
  priceAmountMinor: number | null;
}>;

export type TcgplayerLiveMoveRead =
  | Readonly<{ kind: "read"; rows: readonly TcgplayerLiveMoveRow[] }>
  | Readonly<{ kind: "unread"; reason: "authority-unavailable" | "unreadable-readback" | "overflow-readback" }>;

export type TcgplayerLiveMoveReadbackAuthority = Readonly<{
  origin: "worker" | "page";
  method: "GET";
  /**
   * True only when the caller judged the request it actually sent to be exactly the Live export authority
   * (its path and query). The verdict stays free of the provider authority so the server can decode it.
   */
  liveExport: boolean;
  status: number;
  contentType: string;
}>;

/**
 * Units the seller sold of each member (by external listing id) between the last Staged read that proved
 * the basis and the Live readback, from an order ledger that is complete for that whole window. Null when
 * no complete ledger covers the window; a quantity a sale could explain then stays unknown.
 */
export type TcgplayerLiveMoveSales = ReadonlyMap<string, number> | null;

export type TcgplayerLiveMoveCounts = Readonly<{ postRows: number; members: number; soldUnits: number }>;

export type TcgplayerLiveMoveReadbackVerdict =
  | Readonly<{ kind: "applied"; counts: TcgplayerLiveMoveCounts }>
  | Readonly<{
      kind: "outcome-unknown";
      reason: (typeof liveMoveUnknownReasons)[number];
      counts: TcgplayerLiveMoveCounts;
    }>;

const liveMoveUnknownReasons = [
  "authority-unavailable",
  "unreadable-readback",
  "overflow-readback",
  "member-absent",
  "price-mismatch",
  "quantity-mismatch",
  "sales-unaccounted",
] as const;

const listingIdentity = /^tcgplayer:\d+:product:\d+:\d+:/;
const operationIdentity = /^[A-Za-z0-9_.:-]{1,200}$/;

const quantity = (value: unknown, max = 1_000_000) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const memberKeys = [
  "operationId",
  "externalListingId",
  "basisTotalQuantity",
  "basisPriceAmountMinor",
  "targetQuantity",
  "targetPriceAmountMinor",
] as const;

function wellFormedMember(member: unknown): member is TcgplayerLiveMoveMember {
  return (
    closed(member, memberKeys) &&
    typeof member.operationId === "string" &&
    operationIdentity.test(member.operationId) &&
    typeof member.externalListingId === "string" &&
    member.externalListingId.length <= 512 &&
    listingIdentity.test(member.externalListingId) &&
    quantity(member.basisTotalQuantity) &&
    quantity(member.basisPriceAmountMinor, Number.MAX_SAFE_INTEGER) &&
    quantity(member.targetQuantity) &&
    quantity(member.targetPriceAmountMinor, Number.MAX_SAFE_INTEGER)
  );
}

/** Each operation and each listing exactly once, sorted by operation. */
function distinct(members: readonly TcgplayerLiveMoveMember[]): boolean {
  return (
    members.every((member, index) => index === 0 || members[index - 1]!.operationId < member.operationId) &&
    new Set(members.map((member) => member.externalListingId)).size === members.length
  );
}

/** The expected Live post-state of a bound run's members, or null when the members cannot be judged. */
export function deriveTcgplayerLiveMoveExpectedState(
  members: readonly TcgplayerLiveMoveMember[],
): TcgplayerLiveMoveExpectedState | null {
  if (members.length < 1 || members.length > tcgplayerLiveMoveMaxMembers) return null;
  const rows = members.map((member) => ({
    operationId: member.operationId,
    externalListingId: member.externalListingId,
    basisTotalQuantity: member.basisTotalQuantity,
    basisPriceAmountMinor: member.basisPriceAmountMinor,
    targetQuantity: member.targetQuantity,
    targetPriceAmountMinor: member.targetPriceAmountMinor,
  }));
  if (!rows.every(wellFormedMember)) return null;
  rows.sort((a, b) => (a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0));
  return distinct(rows) ? { members: rows } : null;
}

/** Whether a journaled expected state is well formed; anything else cannot prove a move. */
export function isTcgplayerLiveMoveExpectedState(value: unknown): value is TcgplayerLiveMoveExpectedState {
  if (!closed(value, ["members"]) || !Array.isArray(value.members)) return false;
  const members = value.members as unknown[];
  if (members.length < 1 || members.length > tcgplayerLiveMoveMaxMembers) return false;
  return members.every(wellFormedMember) && distinct(members as TcgplayerLiveMoveMember[]);
}

/**
 * Parses a Live export as the pinned fixed Live header. Duplicate identities, width mismatches and
 * unreadable rows refuse the whole read: a partial Live read never proves a member.
 */
export function parseTcgplayerLiveMoveRead(csv: string, maxRecords: number): TcgplayerLiveMoveRead {
  const parsed = parseTcgplayerFullExport({ csv, surface: "live" }, { maxRecords });
  if (parsed.kind !== "parsed")
    return {
      kind: "unread",
      reason: parsed.reason === "record-limit-exceeded" ? "overflow-readback" : "unreadable-readback",
    };
  return {
    kind: "read",
    rows: parsed.rows.map((row) => ({
      externalKey: row.externalKey,
      conditionText: row.conditionText,
      totalQuantity: row.totalQuantity,
      priceAmountMinor: row.priceAmountMinor,
    })),
  };
}

/**
 * The Live verdict of one move. Every member must appear once at its target price. Its quantity must
 * equal the target less units sold in the window. Without a complete sales ledger, a quantity at the
 * target proves the move when TCGplayer acknowledged it, when it raised or kept quantity, or when it also
 * changed the price: a lowering, same-price move that never landed plus an equal sale would read the same.
 * A quantity below target may be a sale.
 */
export function deriveTcgplayerLiveMoveReadbackVerdict(
  input: Readonly<{
    expected: TcgplayerLiveMoveExpectedState;
    post: TcgplayerLiveMoveRead;
    sales: TcgplayerLiveMoveSales;
    /** True only when this move's own positive acknowledgement was read before the Live export. */
    acknowledged: boolean;
    authority: TcgplayerLiveMoveReadbackAuthority;
  }>,
): TcgplayerLiveMoveReadbackVerdict {
  const { expected, post, sales } = input;
  let soldUnits = 0;
  if (sales)
    for (const member of expected.members) {
      const sold = sales.get(member.externalListingId) ?? 0;
      if (!quantity(sold)) return unknownOf("sales-unaccounted", 0, expected, 0);
      soldUnits += sold;
    }
  const postRows = post.kind === "read" ? post.rows.length : 0;
  const unknown = (reason: (typeof liveMoveUnknownReasons)[number]) => unknownOf(reason, postRows, expected, soldUnits);
  if (
    input.authority.origin !== "worker" ||
    input.authority.method !== "GET" ||
    input.authority.liveExport !== true ||
    input.authority.status !== 200 ||
    !/^text\/csv(?:\s*;|$)/i.test(input.authority.contentType)
  )
    return unknown("authority-unavailable");
  if (post.kind === "unread") return unknown(post.reason);
  const rows = new Map<string, TcgplayerLiveMoveRow>();
  for (const row of post.rows) rows.set(tcgplayerExternalListingId(row.externalKey, row.conditionText), row);
  let shortfall = false;
  for (const member of expected.members) {
    const row = rows.get(member.externalListingId);
    if (!row) return unknown("member-absent");
    if (row.priceAmountMinor !== member.targetPriceAmountMinor) return unknown("price-mismatch");
    if (sales) {
      if (row.totalQuantity + (sales.get(member.externalListingId) ?? 0) !== member.targetQuantity)
        return unknown("quantity-mismatch");
      continue;
    }
    if (row.totalQuantity > member.targetQuantity) return unknown("quantity-mismatch");
    if (
      row.totalQuantity < member.targetQuantity ||
      (!input.acknowledged &&
        member.targetQuantity < member.basisTotalQuantity &&
        member.targetPriceAmountMinor === member.basisPriceAmountMinor)
    )
      shortfall = true;
  }
  if (shortfall) return unknown("sales-unaccounted");
  return { kind: "applied", counts: { postRows, members: expected.members.length, soldUnits } };
}

function unknownOf(
  reason: (typeof liveMoveUnknownReasons)[number],
  postRows: number,
  expected: TcgplayerLiveMoveExpectedState,
  soldUnits: number,
): TcgplayerLiveMoveReadbackVerdict {
  return { kind: "outcome-unknown", reason, counts: { postRows, members: expected.members.length, soldUnits } };
}

/** The closed persisted Live verdict grammar: exact keys, a known kind and reason, and bounded counts. */
export function isTcgplayerLiveMoveReadbackVerdict(value: unknown): value is TcgplayerLiveMoveReadbackVerdict {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "applied") {
    if (!closed(value, ["kind", "counts"])) return false;
  } else if (kind === "outcome-unknown") {
    if (!closed(value, ["kind", "reason", "counts"])) return false;
    if (!(liveMoveUnknownReasons as readonly unknown[]).includes(value.reason)) return false;
  } else return false;
  const counts = value.counts;
  if (!closed(counts, ["postRows", "members", "soldUnits"])) return false;
  return (
    quantity(counts.postRows, tcgplayerLiveMoveReadbackCeilings.maxRecords) &&
    quantity(counts.members, tcgplayerLiveMoveMaxMembers) &&
    Number(counts.members) >= 1 &&
    quantity(counts.soldUnits, tcgplayerLiveMoveMaxMembers * 1_000_000)
  );
}
