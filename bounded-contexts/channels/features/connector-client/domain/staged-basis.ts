import { normalizeTcgplayerExportRow } from "@chase-sets/tcgplayer-market-observations/live-export";
import {
  decodeStagedImportDispatchPolicyResponse,
  stagedImportMaxBatchRows,
} from "../../connector-feed/domain/staged-import-dispatch-policy";
import {
  decodeStagedLeftovers,
  decodeStagedLiveBasis,
  isStagedLeftover,
  stagedLiveBasisMaxEncodedBytes,
  stagedPendingOf,
  type StagedLeftover,
  type StagedLiveBasis,
} from "../../connector-feed/domain/staged-live-basis";
import type { ChannelListingDelistDirective } from "../../listing-composition/domain/contracts";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { StagedHoldReason } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import { closedRecord } from "./extension-records";
import type { OperationUnit } from "./operation-protocol";
import { readStagedSellerIdentity } from "./staged-seller-identity";
import { stagedImportReadUrlsAuthorized } from "./tcgplayer-staged-import-qualification";
import {
  isTcgplayerStagedSkuRowId,
  readStagedExport,
  preflightTcgplayerStagedImport,
  tcgplayerStagedRowOf,
  TcgplayerStagedImportReadbackError,
  type TcgplayerStagedImportReadback,
} from "./tcgplayer-staged-import-readback-verdict";

/**
 * What a staged executor's qualification gives the coordinator's basis read: where the Staged export and the
 * seller identity are read, and the pinned export header. The seller is bound by the identity read and the
 * read is complete by its framing, structure and the bracket; no row count is supplied from outside.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export type StagedBasisReader = Readonly<{
  url: string;
  identityUrl: string;
  header: readonly string[];
}>;

type Target = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  desiredStateSequence: number;
  payloadDigest: string;
  externalListingId: string;
  targetQuantity: number;
  targetPriceAmountMinor: number;
}>;

export type StagedBasisRun = Readonly<{
  connectionId: string;
  pairingId: string;
  reservationId: string;
  batchDigest: string;
  /**
   * The signed-in TCGplayer seller the basis was read for, as the connection-salted digest the server holds.
   * It is not part of the batch digest: the server checks it against its own binding when it binds the run.
   */
  seller: string;
  members: readonly (Target &
    Readonly<{
      externalKey: string;
      /** What Live holds: the Staged total less the quantity still pending in the member's Staged row. */
      basisTotalQuantity: number;
      /** The price the Staged row shows, or Live's for a member Staged does not hold. */
      basisPriceAmountMinor: number;
      csvRow: Readonly<Record<string, string>> | null;
    }>)[];
  composedRows: readonly Readonly<Record<string, string>>[];
  /**
   * The members TCGplayer's sparse Staged list did not hold at the basis read, by operation id. Their basis is the
   * seller's stored Live export, so the bracket requires each to be still absent before the write and to appear,
   * with exactly the composed change, after it. Like `seller`, it is not part of the batch digest the server binds.
   */
  absentFromStaged: readonly string[];
}>;

/** How a composed member's Staged row must read before the write: its total includes what already waits in it. */
export function stagedRowBasisOf(member: StagedBasisRun["members"][number]) {
  const pending = stagedPendingOf(member) ?? 0;
  return {
    basisTotalQuantity: member.basisTotalQuantity + pending,
    basisPriceAmountMinor: member.basisPriceAmountMinor,
    ...(pending === 0 ? {} : { basisPendingAddToQuantity: pending }),
  };
}

type MemberBasis = Readonly<{
  basis: StagedLiveBasis;
  chaseSetsPriceAmountMinor: number | null;
  leftovers: readonly StagedLeftover[];
}>;

type Held = Readonly<{
  kind: "held";
  reason: StagedHoldReason;
  operationIds?: readonly string[];
  memberReasons?: ReadonlyMap<string, StagedHoldReason>;
}>;
const held = (reason: StagedHoldReason, operationIds?: readonly string[]): Held => ({
  kind: "held",
  reason,
  operationIds,
});
const changed = () => held("changed");
const incomplete = () => held("incomplete");
const overflow = () => held("overflow");

type Ports = Readonly<{
  unit: OperationUnit;
  reader: StagedBasisReader;
  request(request: Request): Promise<Response>;
  platformOrigin: string;
  accessToken: string;
  signal: AbortSignal;
  remainingMs(): number;
  fence(): Promise<boolean>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  monotonic(): number;
  /** Seller-local sign-in evidence from the readback: never the session, only signed in or out. */
  signedIn?(signedIn: boolean): Promise<void> | void;
}>;

async function boundedText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  try {
    if (Number(response.headers.get("content-length")) > maxBytes) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return null;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function current(ports: Ports) {
  const { reservation, members } = ports.unit;
  const requestNonce = crypto.randomUUID().replaceAll("-", "");
  const query = new URLSearchParams({
    reservationId: reservation.reservationId,
    requestNonce,
    basis: "staged-leftovers",
  });
  const response = await ports.request(
    new Request(`${ports.platformOrigin}/channel-connector/oauth/tcgplayer-staged-import-dispatch-policy?${query}`, {
      redirect: "error",
      cache: "no-store",
      signal: ports.signal,
      headers: { Authorization: `Bearer ${ports.accessToken}` },
    }),
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return response.status === 401 ? held("session") : changed();
  }
  // The policy has the same 8 KiB envelope as dispatch; each claimed link adds a bounded row and its Live basis,
  // which the server sends only within the same encoded bound the decoder enforces.
  const text = await boundedText(
    response,
    8192 + Math.min(stagedImportMaxBatchRows, members.length) * (4096 + stagedLiveBasisMaxEncodedBytes),
  );
  if (!text) return held("unavailable");
  const body = closedRecord(JSON.parse(text), ["dispatch", "maxRows", "members", "seller"]);
  const dispatch = decodeStagedImportDispatchPolicyResponse(body.dispatch);
  if (
    dispatch.requestNonce !== requestNonce ||
    dispatch.connectionId !== reservation.connectionId ||
    dispatch.pairingId !== reservation.pairingId ||
    dispatch.reservationId !== reservation.reservationId ||
    typeof body.maxRows !== "number" ||
    !Number.isSafeInteger(body.maxRows) ||
    body.maxRows < 1 ||
    body.maxRows > stagedImportMaxBatchRows ||
    // The seller this connection answers for, or null while none has been confirmed.
    (body.seller !== null && (typeof body.seller !== "string" || !/^[a-f0-9]{64}$/.test(body.seller)))
  )
    return changed();
  if (members.length > body.maxRows) return held("batch");
  if (!Array.isArray(body.members) || body.members.length !== members.length) return changed();
  const targets: Target[] = [];
  const live = new Map<string, MemberBasis>();
  const links = new Map<string, string>();
  const unlinked: string[] = [];
  const invalid: string[] = [];
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const input of body.members) {
    const row = closedRecord(input, [
      "operationId",
      "attemptId",
      "claimGeneration",
      "payloadDigest",
      "desiredStateSequence",
      "channelListingId",
      "listingRevision",
      "externalListingId",
      "current",
      "liveBasis",
      "chaseSetsPriceAmountMinor",
      "stagedLeftovers",
    ]);
    const member = members.find((item) => item.operationId === row.operationId);
    const own = row.chaseSetsPriceAmountMinor;
    if (own !== null && !(typeof own === "number" && Number.isSafeInteger(own) && own >= 0)) return changed();
    let basis: StagedLiveBasis;
    let leftovers: readonly StagedLeftover[];
    try {
      basis = decodeStagedLiveBasis(row.liveBasis);
      leftovers = decodeStagedLeftovers(row.stagedLeftovers);
    } catch {
      return changed();
    }
    if (
      !member ||
      !("desiredStateSequence" in member) ||
      member.state !== "prepared" ||
      row.current !== true ||
      member.connectionId !== dispatch.connectionId ||
      member.reservationId !== dispatch.reservationId ||
      row.attemptId !== member.attemptId ||
      row.claimGeneration !== String(member.claimGeneration) ||
      row.payloadDigest !== member.payloadDigest ||
      row.desiredStateSequence !== String(member.desiredStateSequence)
    )
      return changed();
    if (seen.has(member.operationId)) return changed();
    seen.add(member.operationId);
    live.set(member.operationId, { basis, chaseSetsPriceAmountMinor: own as number | null, leftovers });
    if (row.externalListingId === null) {
      unlinked.push(member.operationId);
      continue;
    }
    if (typeof row.externalListingId !== "string" || !row.externalListingId) return changed();
    const prior = links.get(row.externalListingId);
    if (prior) {
      duplicates.add(prior);
      duplicates.add(member.operationId);
    }
    links.set(row.externalListingId, member.operationId);
    const listing =
      member.payload.kind === "draft" ? member.payload.draft : (member.payload.delist as ChannelListingDelistDirective);
    if (row.channelListingId !== listing.channelListingId || row.listingRevision !== String(listing.listingRevision))
      return changed();
    const price = "price" in listing ? listing.price : listing.lastPublishedPrice;
    const quantity = "quantity" in listing ? listing.quantity : 0;
    if (
      price.currency !== "USD" ||
      !Number.isSafeInteger(price.amountMinor) ||
      price.amountMinor < 0 ||
      !Number.isSafeInteger(quantity) ||
      quantity < 0 ||
      quantity > 1_000_000
    ) {
      invalid.push(member.operationId);
      continue;
    }
    targets.push({
      operationId: member.operationId,
      attemptId: member.attemptId,
      claimGeneration: member.claimGeneration,
      desiredStateSequence: member.desiredStateSequence,
      payloadDigest: member.payloadDigest,
      externalListingId: row.externalListingId,
      targetQuantity: quantity,
      targetPriceAmountMinor: price.amountMinor,
    });
  }
  if (unlinked.length) return held("unlinked", unlinked);
  if (duplicates.size) return held("duplicate", [...duplicates]);
  if (invalid.length) return held("invalid", invalid);
  return {
    kind: "current" as const,
    targets,
    live,
    policy: dispatch.policy,
    maxRows: body.maxRows,
    pairingId: dispatch.pairingId,
    seller: body.seller as string | null,
  };
}

type Current = Extract<Awaited<ReturnType<typeof current>>, { kind: "current" }>;
function same(before: Current, after: Current | Held) {
  return (
    after.kind === "current" &&
    before.policy.revision === after.policy.revision &&
    before.maxRows === after.maxRows &&
    before.pairingId === after.pairingId &&
    before.seller === after.seller &&
    canonicalJson(before.targets) === canonicalJson(after.targets) &&
    canonicalJson([...before.live]) === canonicalJson([...after.live])
  );
}

/**
 * Whether the reads may leave at all: a loopback stand-in, or the real hosts once the recorded qualification
 * authorizes them, and never the platform origin, which carries the bearer token.
 */
function readable(ports: Ports): boolean {
  const { url, identityUrl } = ports.reader;
  return (
    stagedImportReadUrlsAuthorized(url, identityUrl) &&
    ![url, identityUrl].some((target) => new URL(target).origin === ports.platformOrigin)
  );
}

/**
 * Who is signed in to TCGplayer, before any Staged read. Signed out is taken from this read alone (a 4xx or
 * no seller key), and a different seller than the one this connection answers for is the same hold: the
 * bound seller has to sign in. Nothing is read from Staged in either case.
 */
async function identify(ports: Ports, seller: string): Promise<Held | null> {
  const identity = await readStagedSellerIdentity({
    url: ports.reader.identityUrl,
    connectionId: ports.unit.reservation.connectionId,
    signal: ports.signal,
    request: ports.request,
  });
  if (identity.kind === "unavailable") return held("unavailable");
  if (identity.kind === "signIn" || identity.seller !== seller) {
    await ports.signedIn?.(false);
    return held("signIn");
  }
  return null;
}

async function read(ports: Ports) {
  const url = new URL(ports.reader.url);
  const response = await ports.request(
    new Request(url, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      signal: ports.signal,
    }),
  );
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    await ports.signedIn?.(false);
    return held("signIn");
  }
  if (!response.body) return incomplete();
  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      response.url !== url.href ||
      !/^text\/csv(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
    )
      return incomplete();
    let pre: TcgplayerStagedImportReadback;
    try {
      pre = await readStagedExport(response, ports.reader.header);
    } catch (error) {
      // A different header is a changed provider contract, not a partial read of this one.
      return error instanceof TcgplayerStagedImportReadbackError && error.code === "header-changed"
        ? held("unavailable")
        : incomplete();
    }
    if (pre.completeness?.kind === "overflow") return overflow();
    if (pre.completeness?.kind !== "complete") return incomplete();
    return { kind: "read" as const, pre };
  } finally {
    if (!response.body.locked) await response.body.cancel().catch(() => {});
  }
}

type StagedListing = Readonly<{
  externalKey: string;
  totalQuantity: number;
  pendingQuantityDelta: number;
  priceAmountMinor: number | null;
  referenceColumns: Readonly<Record<string, string>>;
}>;

/**
 * Why a member that TCGplayer's sparse Staged list already holds cannot be composed, or null when its staged row
 * may be replaced. A row that reads exactly as one of Chase Sets' own unfinished uploads left it is Chase Sets' to
 * finish. Any other row is someone else's pending change when it carries a quantity delta, or a price that is
 * neither Live's (from a fresh stored Live export) nor the price Chase Sets itself last proved for the listing.
 * Without a fresh Live export such a price cannot be told apart from a foreign edit, so the member waits for one.
 *
 * After a Move to Live the moved row leaves Staged, as the recorded qualification's `stagedAfterMove` states, so
 * the member is absent and its Live basis waits for an export captured after the move. Chase Sets' own proven price
 * still has to be accepted for a row whose upload was proven in Staged and then not moved.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495, https://github.com/chase-sets/chase-sets/issues/13387
 */
function foreignPending(
  staged: StagedListing,
  { basis: live, chaseSetsPriceAmountMinor, leftovers }: MemberBasis,
): StagedHoldReason | null {
  const { pendingQuantityDelta, priceAmountMinor } = staged;
  if (
    priceAmountMinor !== null &&
    isStagedLeftover(leftovers, { addToQuantity: pendingQuantityDelta, priceAmountMinor }) &&
    staged.totalQuantity >= pendingQuantityDelta
  )
    return null;
  if (pendingQuantityDelta !== 0) return "pending";
  if (priceAmountMinor === null) return "invalid";
  if (chaseSetsPriceAmountMinor !== null && staged.priceAmountMinor === chaseSetsPriceAmountMinor) return null;
  if (live.state === "fresh") return live.priceAmountMinor === staged.priceAmountMinor ? null : "pending";
  // Staged holds the listing while Live does not: a staged change Chase Sets did not make.
  if (live.state === "missing") return "pending";
  return "liveSnapshot";
}

async function compose(
  ports: Ports,
  current: Current,
  seller: string,
  basis: Extract<Awaited<ReturnType<typeof read>>, { kind: "read" }>,
) {
  const { pre } = basis;
  const { targets } = current;
  // Signed in only once the readback parsed and proved its rows: an empty body or a sign-in page
  // served as CSV is no observation, since it cannot be told apart from an outage reliably.
  await ports.signedIn?.(true);
  const links = new Map<string, StagedListing>();
  for (const record of pre.rows) {
    // A row the import cannot address by SKU is never a target; it stays in the readback for the bracket.
    if (!isTcgplayerStagedSkuRowId(record.id)) continue;
    const referenceColumns = { ...record.sellerColumns, ...record.marketColumns };
    const stock = normalizeTcgplayerExportRow(referenceColumns);
    if (stock.kind !== "observed") return incomplete();
    // A pending change on a row that is not a member is someone else's: it stays in the foreign set, which the
    // bracket proves unchanged, and holds nothing.
    const externalKey = `product:${stock.sku.id}`;
    const key = tcgplayerExternalListingId(externalKey, referenceColumns.Condition || null);
    links.set(key, {
      externalKey,
      totalQuantity: stock.totalQuantity,
      pendingQuantityDelta: stock.pendingQuantityDelta,
      priceAmountMinor: stock.askingPriceMinor,
      referenceColumns,
    });
  }
  const members: StagedBasisRun["members"][number][] = [];
  const memberReasons = new Map<string, StagedHoldReason>();
  const projections = [];
  const absentFromStaged: string[] = [];
  for (const target of targets) {
    const live = current.live.get(target.operationId)!;
    const staged = links.get(target.externalListingId);
    let row: Readonly<{
      externalKey: string;
      /** The total an upload adds to: the Staged row's, or Live's when Staged does not hold the member. */
      totalQuantity: number;
      pendingQuantityDelta: number;
      priceAmountMinor: number;
      referenceColumns: Readonly<Record<string, string>>;
    }>;
    if (staged) {
      const reason = foreignPending(staged, live);
      if (reason || staged.priceAmountMinor === null) {
        memberReasons.set(target.operationId, reason ?? "invalid");
        continue;
      }
      row = { ...staged, priceAmountMinor: staged.priceAmountMinor };
    } else {
      // Not in the sparse Staged list: the basis is the seller's stored Live export, when it is fresh.
      const basis = live.basis;
      if (basis.state !== "fresh") {
        memberReasons.set(target.operationId, basis.state === "missing" ? "absent" : "liveSnapshot");
        continue;
      }
      if (basis.priceAmountMinor === null) {
        memberReasons.set(target.operationId, "invalid");
        continue;
      }
      // The row as the pinned Staged header names it; a Live export without one of its columns is not this contract.
      const shaped = tcgplayerStagedRowOf(ports.reader.header, {
        ...basis.referenceColumns,
        "Total Quantity": String(basis.totalQuantity),
        "Add to Quantity": "0",
        "TCG Marketplace Price": formatTcgplayerMinorUnits(basis.priceAmountMinor),
      });
      const externalKey = shaped ? `product:${shaped.id}` : null;
      if (
        !shaped ||
        !externalKey ||
        tcgplayerExternalListingId(externalKey, shaped.sellerColumns.Condition || null) !== target.externalListingId
      )
        return held("unavailable");
      row = {
        externalKey,
        totalQuantity: basis.totalQuantity,
        pendingQuantityDelta: 0,
        priceAmountMinor: basis.priceAmountMinor,
        referenceColumns: { ...shaped.sellerColumns, ...shaped.marketColumns },
      };
      absentFromStaged.push(target.operationId);
    }
    const unchanged =
      row.pendingQuantityDelta === 0 &&
      row.totalQuantity === target.targetQuantity &&
      row.priceAmountMinor === target.targetPriceAmountMinor;
    // A Staged row equal to the target is done only when Live shows the price too; otherwise it still has to be moved.
    if (staged && unchanged && live.basis.state === "stale") {
      memberReasons.set(target.operationId, "liveSnapshot");
      continue;
    }
    const satisfied =
      unchanged &&
      (!staged || (live.basis.state === "fresh" && live.basis.priceAmountMinor === target.targetPriceAmountMinor));
    const csvRow = {
      ...row.referenceColumns,
      "Add to Quantity": String(target.targetQuantity - row.totalQuantity),
      "TCG Marketplace Price": formatTcgplayerMinorUnits(target.targetPriceAmountMinor),
    };
    const before = {
      externalKey: row.externalKey,
      basisTotalQuantity: row.totalQuantity - row.pendingQuantityDelta,
      basisPriceAmountMinor: row.priceAmountMinor,
    };
    const member = { ...target, ...before, csvRow: satisfied ? null : csvRow };
    projections.push({
      externalKey: row.externalKey,
      ...stagedRowBasisOf({ ...member, csvRow }),
      ...(staged ? {} : { basisAbsentFromStaged: true as const }),
      csvRow,
    });
    members.push(member);
  }
  const firstReason = memberReasons.values().next().value;
  if (firstReason) return { ...held(firstReason, [...memberReasons.keys()]), memberReasons };
  const check = preflightTcgplayerStagedImport(pre, projections);
  if (check.kind !== "proceed") return incomplete();
  const { connectionId, reservationId } = ports.unit.reservation;
  const composedRows = members.flatMap((member) => (member.csvRow ? [member.csvRow] : []));
  const run = { connectionId, reservationId, pairingId: current.pairingId, members, composedRows };
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(run)));
  const batchDigest = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
  return {
    kind: "composed" as const,
    run: { ...run, batchDigest, seller, absentFromStaged } satisfies StagedBasisRun,
  };
}
export async function prepareStagedBasis(ports: Ports) {
  if (!ports.unit.members.length) return { kind: "empty" as const };
  try {
    if (!readable(ports)) return held("unavailable");
    const first = await current(ports);
    if (first.kind === "held") return first;
    // No seller has been confirmed for this connection yet, so a first binding never happens on a write.
    const seller = first.seller;
    if (seller === null) return held("unavailable");
    const interval = first.policy.value.minimumRequestStartIntervalSeconds * 1000;
    if (ports.remainingMs() <= interval + 30_000) return held("lease");
    const started = ports.monotonic();
    await ports.wait(interval, ports.signal);
    const before = await current(ports);
    if (before.kind === "held") return before;
    if (ports.remainingMs() <= 30_000) return held("lease");
    if (
      !same(first, before) ||
      !(await ports.fence()) ||
      ports.signal.aborted ||
      !(ports.monotonic() - started >= interval)
    )
      return changed();
    const stranger = await identify(ports, seller);
    if (stranger) return stranger;
    const basis = await read(ports);
    if (basis.kind === "held") return basis;
    const result = await compose(ports, first, seller, basis);
    if (result.kind === "held") return result;
    const after = await current(ports);
    if (after.kind === "held") return after;
    if (!same(first, after) || !(await ports.fence()) || ports.signal.aborted) return changed();
    if (ports.remainingMs() <= 0) return held("lease");
    return result;
  } catch {
    return held("unavailable");
  }
}
