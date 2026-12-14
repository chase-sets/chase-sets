import { normalizeTcgplayerExportRow } from "@chase-sets/tcgplayer-market-observations/live-export";
import { decodeStagedImportDispatchPolicyResponse } from "../../connector-feed/domain/staged-import-dispatch-policy";
import type { ChannelListingDelistDirective } from "../../listing-composition/domain/contracts";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import { connectionWideStagedHolds, type StagedHoldReason } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import { closedRecord } from "./extension-records";
import type { OperationUnit } from "./operation-protocol";
import {
  parseTcgplayerStagedImportReadback,
  preflightTcgplayerStagedImport,
  tcgplayerStagedImportReadbackLimits as limits,
} from "./tcgplayer-staged-import-readback-verdict";

// No live authority exists yet. A qualification adapter must supply the seller binding,
// schema and independent completeness discriminator, never a count inferred from CSV.
export type StagedBasisReader = Readonly<{
  url: string;
  // Fixture only: the released extension has no live sign-in event. A future
  // qualified adapter may consume a seller-local event, never credentials.
  takeSignInRecovery?(): boolean;
  inspect(headers: Headers): Readonly<{
    connectionId: string;
    pairingId: string;
    header: readonly string[];
    expectedRows: number;
  }> | null;
}>;

const holds = {
  unavailable: ["Chase Sets couldn't check TCGplayer inventory.", "We'll retry automatically."],
  signIn: [
    "TCGplayer needs you to sign in.",
    "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
  ],
  overflow: [
    "Your TCGplayer inventory is larger than Chase Sets can sync automatically yet.",
    "We'll leave your prices and quantities as they are. No action is needed.",
  ],
  incomplete: ["Chase Sets couldn't verify all TCGplayer listings.", "We'll retry automatically."],
  batch: ["There are too many changes to send together safely.", "We'll retry automatically."],
  unlinked: [
    "Chase Sets can't create new listings on TCGplayer yet.",
    "We'll check again for a matching listing. Other listings can sync.",
  ],
  absent: ["Chase Sets couldn't match a listing on TCGplayer.", "Check your listings on TCGplayer."],
  pending: ["TCGplayer has pending quantity changes.", "Review pending changes on TCGplayer."],
  invalid: ["A listing has an invalid price or quantity.", "Check your listing price and quantity."],
  changed: ["The connected seller or listing details changed.", "We'll check again automatically."],
  duplicate: ["Two Chase Sets listings are linked to the same TCGplayer item.", "Review your listings in Chase Sets."],
  session: ["Your TCGplayer connector lost its connection to Chase Sets.", "Reconnect the TCGplayer connector."],
  lease: ["There wasn't enough time to check inventory safely.", "We'll retry automatically."],
} as const satisfies Record<StagedHoldReason, readonly [string, string]>;
export type StagedHold = Readonly<{
  heldListings: number;
  summary: string;
  nextAction: string;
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
  members: readonly (Target &
    Readonly<{
      externalKey: string;
      basisTotalQuantity: number;
      basisPriceAmountMinor: number;
      csvRow: Readonly<Record<string, string>> | null;
    }>)[];
  composedRows: readonly Readonly<Record<string, string>>[];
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

export function stagedHold(reason: Held["reason"], heldListings: number): StagedHold {
  const [explanation, nextAction] = holds[reason];
  const count = heldListings === 1 ? "1 listing" : `${heldListings} listings`;
  const scope = connectionWideStagedHolds.includes(reason)
    ? "All automatic TCGplayer inventory changes are paused."
    : `${count} on hold.`;
  return { heldListings, summary: `${scope} ${explanation}`, nextAction };
}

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
  const query = new URLSearchParams({ reservationId: reservation.reservationId, requestNonce, basis: "current" });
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
  // The policy has the same 8 KiB envelope as dispatch; each claimed link adds a bounded row.
  const text = await boundedText(response, 8192 + Math.min(500, members.length) * 4096);
  if (!text) return held("unavailable");
  const body = closedRecord(JSON.parse(text), ["dispatch", "maxRows", "members"]);
  const dispatch = decodeStagedImportDispatchPolicyResponse(body.dispatch);
  if (
    dispatch.requestNonce !== requestNonce ||
    dispatch.connectionId !== reservation.connectionId ||
    dispatch.pairingId !== reservation.pairingId ||
    dispatch.reservationId !== reservation.reservationId ||
    typeof body.maxRows !== "number" ||
    !Number.isSafeInteger(body.maxRows) ||
    body.maxRows < 1 ||
    body.maxRows > 500
  )
    return changed();
  if (members.length > body.maxRows) return held("batch");
  if (!Array.isArray(body.members) || body.members.length !== members.length) return changed();
  const targets: Target[] = [];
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
    ]);
    const member = members.find((item) => item.operationId === row.operationId);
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
  return { kind: "current" as const, targets, policy: dispatch.policy, maxRows: body.maxRows };
}

type Current = Extract<Awaited<ReturnType<typeof current>>, { kind: "current" }>;
function same(before: Current, after: Current | Held) {
  return (
    after.kind === "current" &&
    before.policy.revision === after.policy.revision &&
    before.maxRows === after.maxRows &&
    canonicalJson(before.targets) === canonicalJson(after.targets)
  );
}

async function read(ports: Ports) {
  const url = new URL(ports.reader.url);
  // A live host can only be added with the verified worker authority.
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.origin === ports.platformOrigin ||
    url.username ||
    url.password ||
    url.hash
  )
    return held("unavailable");
  const response = await ports.request(
    new Request(url, { method: "GET", redirect: "error", cache: "no-store", signal: ports.signal }),
  );
  const { reservation } = ports.unit;
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    return held("signIn");
  }
  if (!response.body) return incomplete();
  try {
    const proof = ports.reader.inspect(response.headers);
    if (
      response.status !== 200 ||
      response.redirected ||
      response.url !== url.href ||
      !/^text\/csv(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
      !proof
    )
      return incomplete();
    if (proof.connectionId !== reservation.connectionId || proof.pairingId !== reservation.pairingId) return changed();
    if (Number(response.headers.get("content-length")) > limits.maxBytes || proof.expectedRows > limits.maxRows)
      return overflow();
    if (!Number.isSafeInteger(proof.expectedRows) || proof.expectedRows < 1) return incomplete();
    const csv = await boundedText(response, limits.maxBytes);
    if (csv === null) return overflow();
    return { kind: "read" as const, csv, proof };
  } finally {
    if (!response.body.locked) await response.body.cancel().catch(() => {});
  }
}

async function compose(
  ports: Ports,
  targets: readonly Target[],
  basis: Extract<Awaited<ReturnType<typeof read>>, { kind: "read" }>,
) {
  const { csv, proof } = basis;
  let pre;
  try {
    pre = parseTcgplayerStagedImportReadback(csv, { expectedHeader: proof.header });
  } catch {
    return incomplete();
  }
  if (pre.completeness?.kind === "overflow") return overflow();
  if (pre.rows.length !== proof.expectedRows) return incomplete();
  const links = new Map<
    string,
    {
      externalKey: string;
      totalQuantity: number;
      priceAmountMinor: number | null;
      referenceColumns: Readonly<Record<string, string>>;
    }
  >();
  for (const record of pre.rows) {
    const referenceColumns = { ...record.sellerColumns, ...record.marketColumns };
    const stock = normalizeTcgplayerExportRow(referenceColumns);
    if (stock.kind !== "observed") return incomplete();
    if (stock.pendingQuantityDelta !== 0) return held("pending");
    const externalKey = `product:${stock.sku.id}`;
    const key = tcgplayerExternalListingId(externalKey, referenceColumns.Condition || null);
    links.set(key, {
      externalKey,
      totalQuantity: stock.totalQuantity,
      priceAmountMinor: stock.askingPriceMinor,
      referenceColumns,
    });
  }
  const members: StagedBasisRun["members"][number][] = [];
  const memberReasons = new Map<string, StagedHoldReason>();
  const projections = [];
  for (const target of targets) {
    const row = links.get(target.externalListingId);
    if (!row || row.priceAmountMinor === null) {
      memberReasons.set(target.operationId, row ? "invalid" : "absent");
      continue;
    }
    const csvRow = {
      ...row.referenceColumns,
      "Add to Quantity": String(target.targetQuantity - row.totalQuantity),
      "TCG Marketplace Price": formatTcgplayerMinorUnits(target.targetPriceAmountMinor),
    };
    const before = {
      externalKey: row.externalKey,
      basisTotalQuantity: row.totalQuantity,
      basisPriceAmountMinor: row.priceAmountMinor,
    };
    projections.push({ ...before, csvRow });
    const satisfied =
      row.totalQuantity === target.targetQuantity && row.priceAmountMinor === target.targetPriceAmountMinor;
    members.push({ ...target, ...before, csvRow: satisfied ? null : csvRow });
  }
  const firstReason = memberReasons.values().next().value;
  if (firstReason) return { ...held(firstReason, [...memberReasons.keys()]), memberReasons };
  const check = preflightTcgplayerStagedImport(
    { rows: pre.rows, completeness: { kind: "complete", expectedRows: proof.expectedRows } },
    projections,
  );
  if (check.kind !== "proceed") return incomplete();
  const { connectionId, reservationId } = ports.unit.reservation;
  const composedRows = members.flatMap((member) => (member.csvRow ? [member.csvRow] : []));
  const run = { connectionId, reservationId, pairingId: proof.pairingId, members, composedRows };
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(run)));
  const batchDigest = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
  return { kind: "composed" as const, run: { ...run, batchDigest } satisfies StagedBasisRun };
}

export async function prepareStagedBasis(ports: Ports) {
  if (!ports.unit.members.length) return { kind: "empty" as const };
  try {
    const first = await current(ports);
    if (first.kind === "held") return first;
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
    const basis = await read(ports);
    if (basis.kind === "held") return basis;
    const result = await compose(ports, first.targets, basis);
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
