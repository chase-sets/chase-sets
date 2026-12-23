import { canonicalJson } from "../../outbound-sync/domain/validation";
import { closedRecord, connectorValue, utcInstant } from "./extension-records";
import { OperationProtocolError } from "./operation-codec";
import type { OperationUnit } from "./operation-protocol";
import type { OperationJournal } from "../integrations/connector-indexeddb";
import {
  isTcgplayerStagedImportExpectedState,
  type TcgplayerStagedImportExpectedState,
} from "./tcgplayer-staged-import-readback-verdict";
import { isLiveExportAuthorityRequest } from "./live-export-authority";
import { tcgplayerLaneDefaults } from "./tcgplayer-scheduler";
import {
  isTcgplayerLiveMoveExpectedState,
  type TcgplayerLiveMoveExpectedState,
} from "./tcgplayer-live-move-readback-verdict";
import {
  assertStagedImportFit,
  decodeStagedImportCapturePlan,
  stagedImportDispatchDeadlineMaxMs,
  stagedImportProtocolCost,
  stagedImportReadBound,
} from "./staged-import-fit";
import {
  decodeStagedImportDispatchPolicyResponse,
  StagedImportDispatchError,
  type StagedImportDispatchPolicyResponse,
} from "../../connector-feed/domain/staged-import-dispatch-policy";

export type StagedImportTiming = Readonly<{
  schemaVersion: 1;
  epoch: string;
  owner: string;
  state: "admitted" | "intent" | "completed" | "released" | "unknown";
  intervalMs: number;
  dispatchDeadlineMs: number;
  lastStart: number | null;
  lastCompletion: number | null;
  requestIndex: number;
  planDigest: string;
}>;
export type StagedImportPreparation = Readonly<{ plan: unknown; batchDigest: string; composedRows: number }>;
/** Whether the signed-in TCGplayer seller is the expected one; `unavailable` says nothing about the session. */
export type StagedSellerCheck = "same" | "other" | "unavailable";

export type StagedImportSend = Readonly<{
  send(requestId: string, request: Request): Promise<Response>;
  /**
   * Binds the connector-composed Staged run on the server after the prior read; every write waits for it.
   * `seller` is the signed-in seller the basis was read for; the server refuses one it has not bound.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12623
   */
  bind(stagedRun: StagedImportRunBinding, seller: string): Promise<void>;
  /**
   * Reads who is signed in to TCGplayer, through the shared provider budget, and answers whether it is this
   * seller: `other` for anyone else or a signed-out session, `unavailable` for a read that could not be
   * made. It never throws. Issue: https://github.com/chase-sets/chase-sets/issues/12625
   */
  sellerCheck(seller: string): Promise<StagedSellerCheck>;
  /**
   * Journals the bracket's expected Staged post-state after the bind and before the first write, so an
   * ambiguous stop can later be proven by one read. Issue: https://github.com/chase-sets/chase-sets/issues/12624
   */
  remember(reconciliation: StagedImportReconciliation): Promise<void>;
  /**
   * Journals the move's expected Live post-state after a proven Staged bracket and before the move's
   * admission, so an ambiguous move can later be proven by one Live read. Write-once.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12495
   */
  rememberMove?(reconciliation: StagedImportLiveMoveReconciliation): Promise<void>;
  /**
   * Asks the server to journal the bound run's one Move to Live, carrying the Staged proof. Resolves only
   * on the report scope's exact acknowledgement; a refusal the server states before journaling throws
   * `staged-import-move-refused`, and anything else stops the handle with the outcome unknown.
   */
  admitMove?(admission: StagedImportLiveMoveAdmission): Promise<void>;
}>;

/** The admission the server journals before the move: the bound run and its applied Staged verdict. */
export type StagedImportLiveMoveAdmission = Readonly<{ runId: string; stagedReadback: unknown }>;

/**
 * What one Live reconciliation read needs to prove a move whose result was not observed: the bound
 * run's batch and the digests of the expected Live post-state. Once journaled, the reservation can only
 * be reconciled on Live, never on Staged, because the move may have been sent. `read` turns `spent` in
 * the same journal write as the read's floor intent. Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export type StagedImportLiveMoveReconciliation = Readonly<{
  schemaVersion: 1;
  batchDigest: string;
  expected: TcgplayerLiveMoveExpectedState;
  read: "pending" | "spent";
}>;

export function parseStagedImportLiveMoveReconciliation(input: unknown): StagedImportLiveMoveReconciliation {
  let value: Record<string, unknown>;
  try {
    value = closedRecord(input, ["schemaVersion", "batchDigest", "expected", "read"]);
  } catch {
    throw new OperationProtocolError("incomplete-authority");
  }
  if (value.schemaVersion !== 1) throw new OperationProtocolError("upgrade-required");
  if (
    typeof value.batchDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.batchDigest) ||
    !isTcgplayerLiveMoveExpectedState(value.expected) ||
    (value.read !== "pending" && value.read !== "spent")
  )
    throw new OperationProtocolError("incomplete-authority");
  return structuredClone(value) as StagedImportLiveMoveReconciliation;
}

/** Write-once, like the Staged evidence: only `read` may change, and only from pending to spent. */
export function assertStagedImportLiveMoveReconciliationTransition(
  before: StagedImportLiveMoveReconciliation | undefined,
  after: StagedImportLiveMoveReconciliation | undefined,
): void {
  if (!before) {
    if (after && after.read !== "pending") throw new OperationProtocolError("stale-fence");
    return;
  }
  if (!after) throw new OperationProtocolError("stale-fence");
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (before.read !== "pending" || canonicalJson({ ...before, read: "spent" }) !== canonicalJson(after))
    throw new OperationProtocolError("stale-fence");
}

/**
 * What one reconciliation read needs to prove an ambiguous bracket: the bound run, the upload the
 * bracket attempted and the digests of the expected post-state. `read` turns `spent` in the same
 * journal write as the read's floor intent, so a restart never sends a second read. `seller` is the
 * connection-salted digest of the seller the bracket ran for, so the read is only spent on that seller.
 */
export type StagedImportReconciliation = Readonly<{
  schemaVersion: 1;
  batchDigest: string;
  seller: string;
  uploadAttemptedAt: string;
  uploadFileName: string;
  expected: TcgplayerStagedImportExpectedState;
  read: "pending" | "spent";
}>;

export function parseStagedImportReconciliation(input: unknown): StagedImportReconciliation {
  let value: Record<string, unknown>;
  try {
    value = closedRecord(input, [
      "schemaVersion",
      "batchDigest",
      "seller",
      "uploadAttemptedAt",
      "uploadFileName",
      "expected",
      "read",
    ]);
  } catch {
    throw new OperationProtocolError("incomplete-authority");
  }
  if (value.schemaVersion !== 1) throw new OperationProtocolError("upgrade-required");
  if (
    typeof value.batchDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.batchDigest) ||
    typeof value.seller !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.seller) ||
    !utcInstant(value.uploadAttemptedAt) ||
    value.uploadFileName !== `chase-sets-staged-${value.batchDigest.slice(0, 16)}.csv` ||
    !isTcgplayerStagedImportExpectedState(value.expected) ||
    (value.read !== "pending" && value.read !== "spent")
  )
    throw new OperationProtocolError("incomplete-authority");
  return structuredClone(value) as StagedImportReconciliation;
}

/** Write-once: only `read` may change, and only from pending to spent. */
export function assertStagedImportReconciliationTransition(
  before: StagedImportReconciliation | undefined,
  after: StagedImportReconciliation | undefined,
): void {
  if (!before) {
    if (after && after.read !== "pending") throw new OperationProtocolError("stale-fence");
    return;
  }
  if (!after) throw new OperationProtocolError("stale-fence");
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (before.read !== "pending" || canonicalJson({ ...before, read: "spent" }) !== canonicalJson(after))
    throw new OperationProtocolError("stale-fence");
}

/** The composed run as the server binds it; the server recomputes the digest over exactly these members. */
export type StagedImportRunBinding = Readonly<{
  batchDigest: string;
  csvHeader: readonly string[];
  members: readonly unknown[];
}>;

/** Deterministic from the batch, so a replayed bind names the same run. Mirrors the server's run id. */
export function stagedImportBoundRunId(batchDigest: string): string {
  return `tcgplayer-staged-${batchDigest}`;
}

/** The only provider path a staged-import read hop may request; every other send can write. */
export const stagedImportQualifiedReadPath = "/Admin/Pricing/DownloadStagedInventoryExportCSV";

/** The only provider path a `live-mutation` hop may request, and one no staged `mutation` hop may. */
export const stagedImportLiveMovePath = "/admin/pricing/movetolive";

/**
 * The executor's declared provider origin, which every send must match. The executor binds the exact
 * qualified host (the dispatch stays host-free); here an undeclared origin, a path, a non-default https
 * port or a non-loopback http origin refuses before a request exists.
 */
export function stagedImportSendOrigin(origin: string | undefined): string {
  if (origin === undefined) throw new StagedImportDispatchError("staged-import-authority-refused");
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !((url.protocol === "https:" && url.port === "") || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    throw new StagedImportDispatchError("staged-import-authority-refused");
  return url.origin;
}

/** Whether a request is a plain, bodiless GET of the qualified Staged export, judged before it is sent. */
function qualifiedRead(request: Request): boolean {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    request.body === null &&
    url.pathname === stagedImportQualifiedReadPath &&
    // An empty "?" or "#" still changes the request line or its intent; only the bare path qualifies.
    !request.url.includes("?") &&
    !request.url.includes("#")
  );
}

/** Whether a request is a plain, bodiless GET of the Live export authority, judged before it is sent. */
function liveExportRead(request: Request): boolean {
  return request.method === "GET" && request.body === null && isLiveExportAuthorityRequest(request);
}

/**
 * Whether a request could address the Move to Live path, whatever its method, query, case or
 * spelling. A server may decode percent escapes (more than once), fold repeated or trailing
 * slashes and ignore path parameters, so the path is compared after doing all of that. A path
 * whose escapes cannot be decoded is treated as addressing the move.
 */
export function addressesLiveMove(request: Request): boolean {
  let path = new URL(request.url).pathname;
  for (let round = 0; round < 4 && path.includes("%"); round += 1) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return true;
    }
  }
  if (path.includes("%")) return true;
  const canonical = path
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/;[^/]*/g, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  return canonical === stagedImportLiveMovePath || canonical.startsWith(`${stagedImportLiveMovePath}.`);
}

/** A Move to Live: a POST of the exact path, with no query or fragment. */
function liveMoveRequest(request: Request): boolean {
  const url = new URL(request.url);
  return (
    request.method === "POST" &&
    url.pathname === stagedImportLiveMovePath &&
    !request.url.includes("?") &&
    !request.url.includes("#")
  );
}

/** A refusal the report scope states before journaling anything: invalid input or a stale fence. */
function moveRefusedBeforeJournal(status: number, text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return (
      typeof value === "object" &&
      value !== null &&
      "code" in value &&
      "reason" in value &&
      value.code === "report-refused" &&
      ((status === 400 && value.reason === "invalid-input") || (status === 409 && value.reason === "stale-fence"))
    );
  } catch {
    return false;
  }
}

function bindRefusedAsInvalid(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return (
      typeof value === "object" &&
      value !== null &&
      "code" in value &&
      "reason" in value &&
      value.code === "report-refused" &&
      value.reason === "invalid-input"
    );
  } catch {
    return false;
  }
}

/** A read that settled with an error before any write: nothing was written and the hop is complete. */
class StagedImportReadSettledError extends Error {}

/** Most bytes a provider hop's response may carry before the send stops reading it. */
export const stagedImportResponseMaxBytes = Object.freeze({
  read: 16_777_216,
  mutation: 65_536,
  // The move answers with one item per moved listing, so a full batch outgrows a staging acknowledgement.
  liveMutation: 1_048_576,
  liveRead: 33_554_432,
});

/** The body a send returns when the provider response exceeded its bound; reading it fails with this. */
export class StagedImportResponseOverflowError extends Error {
  constructor() {
    super("staged-import-response-overflow");
  }
}

/**
 * Buffers at most maxBytes while streaming, so a hop completes without holding an unbounded body.
 * Null when the body is larger; the caller zeroes the returned bytes after use.
 */
export async function boundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= maxBytes)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  // A byte cap alone does not bound the number of chunk objects (even empty chunks are valid).
  const body = new Uint8Array(maxBytes);
  let total = 0;
  let complete = false;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      try {
        if (total + chunk.value.byteLength > maxBytes) return null;
        body.set(chunk.value, total);
        total += chunk.value.byteLength;
      } finally {
        chunk.value.fill(0);
      }
    }
    complete = true;
    return body.subarray(0, total);
  } finally {
    if (!complete) body.fill(0);
    await reader.cancel().catch(() => {});
  }
}

export function parseStagedImportTiming(input: unknown): StagedImportTiming {
  const value = closedRecord(input, [
    "schemaVersion",
    "epoch",
    "owner",
    "state",
    "intervalMs",
    "dispatchDeadlineMs",
    "lastStart",
    "lastCompletion",
    "requestIndex",
    "planDigest",
  ]);
  if (value.schemaVersion !== 1) throw new OperationProtocolError("upgrade-required");
  for (const key of ["epoch", "owner"]) connectorValue(value[key]);
  if (
    !["admitted", "intent", "completed", "released", "unknown"].includes(String(value.state)) ||
    !Number.isSafeInteger(value.intervalMs) ||
    Number(value.intervalMs) < 60000 ||
    Number(value.intervalMs) > 600000 ||
    !Number.isSafeInteger(value.dispatchDeadlineMs) ||
    Number(value.dispatchDeadlineMs) < 1000 ||
    Number(value.dispatchDeadlineMs) > stagedImportDispatchDeadlineMaxMs ||
    !Number.isSafeInteger(value.requestIndex) ||
    Number(value.requestIndex) < 0 ||
    Number(value.requestIndex) > 4096 ||
    typeof value.planDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.planDigest)
  )
    throw new OperationProtocolError("incomplete-authority");
  for (const key of ["lastStart", "lastCompletion"])
    if (value[key] !== null && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < 0))
      throw new OperationProtocolError("incomplete-authority");
  if (
    (value.state === "admitted" &&
      (value.lastStart !== null || value.lastCompletion !== null || value.requestIndex !== 0)) ||
    (value.state === "intent" && (value.lastStart === null || value.lastCompletion !== null)) ||
    (value.state === "completed" &&
      (value.lastStart === null || value.lastCompletion === null || value.requestIndex === 0)) ||
    (value.state === "released" &&
      (value.requestIndex === 0
        ? value.lastStart !== null || value.lastCompletion !== null
        : value.lastStart === null || value.lastCompletion === null)) ||
    (value.lastCompletion !== null &&
      (value.lastStart === null || Number(value.lastCompletion) < Number(value.lastStart)))
  )
    throw new OperationProtocolError("incomplete-authority");
  return structuredClone(value) as StagedImportTiming;
}

export function assertStagedImportTimingTransition(
  before: StagedImportTiming,
  after: StagedImportTiming | undefined,
): void {
  if (
    before.state === "admitted" &&
    before.lastStart === null &&
    before.requestIndex === 0 &&
    after?.state === "admitted" &&
    after.lastStart === null &&
    after.lastCompletion === null &&
    after.requestIndex === 0
  )
    return;
  // A later worker may start one reconciliation read after a completed timing an earlier worker left. Its
  // clock is not comparable, so the runtime waits a full interval first, as for any uncredited start.
  // Issue: https://github.com/chase-sets/chase-sets/issues/12624
  const nextEpochIntent =
    after !== undefined &&
    before.epoch !== after.epoch &&
    (before.state === "completed" || (before.state === "intent" && before.requestIndex > 0)) &&
    after.state === "intent" &&
    after.requestIndex === before.requestIndex &&
    after.lastStart !== null &&
    after.lastCompletion === null;
  if (
    !after ||
    (before.epoch !== after.epoch && !nextEpochIntent) ||
    before.owner !== after.owner ||
    before.planDigest !== after.planDigest ||
    before.intervalMs !== after.intervalMs ||
    before.dispatchDeadlineMs !== after.dispatchDeadlineMs
  )
    throw new OperationProtocolError("stale-fence");
  if (canonicalJson(before) === canonicalJson(after)) return;
  const intent =
    (before.state === "admitted" || before.state === "completed") &&
    after.state === "intent" &&
    after.requestIndex === before.requestIndex &&
    after.lastStart !== null &&
    after.lastCompletion === null &&
    (before.lastCompletion === null ||
      after.lastStart >= Math.max(before.lastStart! + before.intervalMs, before.lastCompletion));
  const completion =
    before.state === "intent" &&
    after.state === "completed" &&
    after.requestIndex === before.requestIndex + 1 &&
    after.lastStart !== null &&
    after.lastStart >= before.lastStart! &&
    after.lastCompletion !== null &&
    after.lastCompletion >= after.lastStart;
  const release =
    (before.state === "completed" || (before.state === "admitted" && before.requestIndex === 0)) &&
    after.state === "released" &&
    after.requestIndex === before.requestIndex &&
    after.lastStart === before.lastStart &&
    after.lastCompletion === before.lastCompletion;
  if (!intent && !nextEpochIntent && !completion && !release) throw new OperationProtocolError("stale-fence");
}

async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function stagedImportMembershipDigest(unit: OperationUnit): Promise<string> {
  return digest(
    unit.members
      .map((member) => [member.operationId, member.attemptId, member.claimGeneration, member.payloadDigest])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0)),
  );
}

/**
 * One fresh read of the served dispatch policy for this reservation, bound to its nonce and, after the
 * first read, to the revision the caller already holds. `onStart` receives the read's start time.
 */
async function readStagedImportDispatchPolicy(
  ports: Readonly<{ platformOrigin: string; accessToken: string; request(request: Request): Promise<Response> }>,
  plan: Readonly<{ reservationId: string; connectionId: string; pairingId: string; platformReadMs: number }>,
  clock: () => number,
  revision: string | undefined,
  onStart: (started: number) => void,
): Promise<StagedImportDispatchPolicyResponse> {
  const requestNonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const policyStarted = clock();
  onStart(policyStarted);
  const signal = AbortSignal.timeout(plan.platformReadMs);
  const response = await Promise.race([
    ports
      .request(
        new Request(
          `${ports.platformOrigin}/channel-connector/oauth/tcgplayer-staged-import-dispatch-policy?${new URLSearchParams({ reservationId: plan.reservationId, requestNonce })}`,
          { redirect: "error", signal, headers: { Authorization: `Bearer ${ports.accessToken}` } },
        ),
      )
      .then(async (response) => ({ ok: response.ok, text: await response.text() })),
    new Promise<never>((_resolve, reject) =>
      signal.addEventListener(
        "abort",
        () => reject(new StagedImportDispatchError("staged-import-policy-unavailable")),
        { once: true },
      ),
    ),
  ]);
  if (!response.ok) throw new StagedImportDispatchError("staged-import-policy-unavailable");
  const text = response.text;
  if (text.length > 8192) throw new StagedImportDispatchError("staged-import-policy-unavailable");
  let next: StagedImportDispatchPolicyResponse;
  try {
    next = decodeStagedImportDispatchPolicyResponse(JSON.parse(text));
  } catch {
    throw new StagedImportDispatchError("staged-import-policy-unavailable");
  }
  if (
    next.connectionId !== plan.connectionId ||
    next.pairingId !== plan.pairingId ||
    next.reservationId !== plan.reservationId ||
    next.requestNonce !== requestNonce ||
    (revision && next.policy.revision !== revision) ||
    clock() - policyStarted > plan.platformReadMs ||
    clock() - policyStarted >= 60000
  )
    throw new StagedImportDispatchError("staged-import-policy-unavailable");
  return next;
}

export async function prepareStagedImportDispatch(
  ports: Readonly<{
    unit: OperationUnit;
    preparation: StagedImportPreparation | undefined;
    freshBasis?: boolean;
    dispatchDeadlineMs: number;
    epoch: string;
    platformOrigin: string;
    /** The executor's declared provider origin; a staged import without one refuses. */
    providerOrigin?: string;
    accessToken: string;
    request(request: Request): Promise<Response>;
    provider(
      signal: AbortSignal,
      prepare: () => Promise<void>,
      send: (request: (req: Request) => Promise<Response>) => Promise<Response>,
    ): Promise<Response>;
    monotonic(): number;
    wait(ms: number, signal: AbortSignal): Promise<void>;
    current(): OperationJournal;
    fence(): Promise<boolean>;
    save(timing: StagedImportTiming): Promise<void>;
    /** Journals the bracket's reconciliation evidence on the reservation. */
    remember?(reconciliation: StagedImportReconciliation): Promise<void>;
    /** Journals the move's Live reconciliation evidence on the reservation. */
    rememberMove?(reconciliation: StagedImportLiveMoveReconciliation): Promise<void>;
  }>,
) {
  const plan = decodeStagedImportCapturePlan(ports.preparation?.plan);
  const providerOrigin = stagedImportSendOrigin(ports.providerOrigin);
  // The platform carries the bearer token; a provider send may never address it.
  if (providerOrigin === new URL(ports.platformOrigin).origin)
    throw new StagedImportDispatchError("staged-import-authority-refused");
  const unit = ports.unit;
  if (
    plan.connectionId !== unit.reservation.connectionId ||
    plan.reservationId !== unit.reservation.reservationId ||
    plan.pairingId !== unit.reservation.pairingId ||
    plan.executorKey !== unit.reservation.executorKey ||
    plan.membershipDigest !== (await stagedImportMembershipDigest(unit)) ||
    plan.batchDigest !== ports.preparation?.batchDigest ||
    plan.composedRows !== ports.preparation?.composedRows
  )
    throw new StagedImportDispatchError("staged-import-plan-unavailable");
  const started = ports.monotonic();
  let lastClock = started;
  const deadline = started + ports.dispatchDeadlineMs;
  let sent = 0;
  // Sends that were not a qualified read, counted from the actual request before it leaves.
  let writes = 0;
  let busy = false;
  let stopped = false;
  // Set only by a 2xx bind; no provider write may be sent before it.
  let bound = false;
  // A handle posts at most one bind: a refused, lost or accepted bind is never followed by another.
  let bindPosted = false;
  // Set once the reconciliation evidence is durable; it can only be journaled before the first write.
  let remembered = false;
  // The Move to Live, in order: Live evidence journaled, admission posted once, server admission, move sent.
  // A refusal the server states before journaling skips both live hops. Issue: https://github.com/chase-sets/chase-sets/issues/12495
  const liveHopIndex = plan.requests.findIndex((hop) => hop.kind === "live-mutation");
  let moveRemembered = false;
  let moveAdmissionPosted = false;
  let moveAdmitted = false;
  let moveRefused = false;
  let policyRevision: string | undefined;
  let policyStarted = started;
  let timing: StagedImportTiming;
  function clock() {
    const now = ports.monotonic();
    if (!Number.isFinite(now) || now < lastClock || now - started > ports.dispatchDeadlineMs)
      throw new StagedImportDispatchError(sent ? "staged-import-outcome-unknown" : "staged-import-fit-refused");
    lastClock = now;
    return now;
  }
  async function freshPolicy() {
    const next = await readStagedImportDispatchPolicy(ports, plan, clock, policyRevision, (at) => {
      policyStarted = at;
    });
    policyRevision = next.policy.revision;
    return next;
  }

  function fresh() {
    const elapsed = clock() - policyStarted;
    if (
      elapsed >= 60000 ||
      (policy.policy.effectiveUntil !== null &&
        elapsed >= Date.parse(policy.policy.effectiveUntil) - Date.parse(policy.policy.resolvedAt))
    )
      throw new StagedImportDispatchError("staged-import-policy-unavailable");
  }
  function fitInput(wait: number, currentReadComplete: boolean) {
    const now = clock();
    const remainingRequests = plan.requests.slice(sent);
    const overhead =
      Math.max(0, remainingRequests.length - Number(currentReadComplete)) * plan.platformReadMs +
      plan.parsingMs +
      plan.reportMs;
    return {
      costMs: stagedImportProtocolCost(
        policy.policy.value.minimumRequestStartIntervalSeconds * 1000,
        remainingRequests.map((hop) => hop.maximumDurationMs),
        wait,
        overhead,
      ),
      remainingMs: deadline - now,
      dispatchDeadlineMs: ports.dispatchDeadlineMs,
      now: Date.parse(policy.policy.resolvedAt) + (now - policyStarted),
      leaseExpiresAt: Date.parse(unit.reservation.leaseExpiresAt),
      policyRemainingMs:
        policy.policy.effectiveUntil === null
          ? Infinity
          : Date.parse(policy.policy.effectiveUntil) - Date.parse(policy.policy.resolvedAt) - (now - policyStarted),
    };
  }
  function fit(wait: number, currentReadComplete = false) {
    assertStagedImportFit(fitInput(wait, currentReadComplete));
  }
  /**
   * Time the reservation can spare beyond the remaining plan, measured as the hop about to start would be.
   * It keeps in reserve what follows a long read but is not charged by the hop's own fit: one platform round
   * trip (the bind or the move admission), this read's parse, and the store lane's longest spacing, which the
   * shared scheduler applies after a request outlives its in-flight window.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12625
   */
  function spareMs() {
    const input = fitInput(0, true);
    return (
      Math.min(input.remainingMs, input.dispatchDeadlineMs, input.policyRemainingMs - 1) -
      input.costMs -
      plan.platformReadMs -
      plan.parsingMs -
      tcgplayerLaneDefaults.store.maxDelay
    );
  }
  let policy = await freshPolicy();
  fresh();
  const intervalMs = policy.policy.value.minimumRequestStartIntervalSeconds * 1000;
  const previous = ports.current().reservations.flatMap((row) => (row.stagedImport ? [row.stagedImport] : []));
  if (
    ports
      .current()
      .reservations.some(
        (row) =>
          row.stagedImport &&
          row.stagedImport.state !== "released" &&
          !(
            row.reservationId === unit.reservation.reservationId &&
            row.phase === "prepared" &&
            row.stagedImport.state === "admitted" &&
            row.stagedImport.lastStart === null
          ),
      )
  )
    throw new StagedImportDispatchError("staged-import-authority-refused");
  const qualified = previous.filter(
    (row) =>
      row.epoch === ports.epoch &&
      row.lastStart !== null &&
      row.lastCompletion !== null &&
      clock() >= row.lastCompletion &&
      clock() - row.lastStart <= row.dispatchDeadlineMs,
  );
  const uncredited = ports.freshBasis || previous.some((row) => row.lastStart !== null && !qualified.includes(row));
  let eligible =
    qualified.length && !uncredited
      ? Math.max(
          ...qualified.map((row) =>
            Math.max(row.lastStart! + Math.max(intervalMs, row.intervalMs), row.lastCompletion!),
          ),
        )
      : clock() + intervalMs;
  fit(Math.max(0, eligible - clock()));
  timing = {
    schemaVersion: 1,
    epoch: ports.epoch,
    owner: crypto.randomUUID(),
    state: "admitted",
    intervalMs,
    dispatchDeadlineMs: ports.dispatchDeadlineMs,
    lastStart: null,
    lastCompletion: null,
    requestIndex: 0,
    planDigest: await digest(plan),
  };
  if (!(await ports.fence())) throw new StagedImportDispatchError("staged-import-authority-refused");
  await ports.save(timing);
  if (!qualified.length || uncredited) eligible = clock() + intervalMs;

  return {
    async send(requestId: string, input: Request, signal: AbortSignal): Promise<Response> {
      // Judge and send one normalized copy, so the proof never reads properties the caller can vary.
      const request = new Request(input);
      if (
        busy ||
        stopped ||
        signal.aborted ||
        !plan.composedRows ||
        plan.requests[sent]?.requestId !== requestId ||
        new URL(request.url).origin !== providerOrigin ||
        request.redirect !== "error" ||
        // A planned read must actually be one; a mislabelled write is refused before it is sent.
        (plan.requests[sent]!.kind === "read" && !qualifiedRead(request)) ||
        (plan.requests[sent]!.kind === "live-read" && (!liveExportRead(request) || !moveAdmitted)) ||
        // The move only after its Live evidence is journaled and the server admitted it.
        (plan.requests[sent]!.kind === "live-mutation" &&
          (!liveMoveRequest(request) || !moveRemembered || !moveAdmitted)) ||
        // A staged write never addresses the move.
        (plan.requests[sent]!.kind === "mutation" && addressesLiveMove(request))
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      const kind = plan.requests[sent]!.kind;
      const write = !((kind === "read" && qualifiedRead(request)) || (kind === "live-read" && liveExportRead(request)));
      // The server holds a bound run before the first write, so every write has a run to settle against.
      if (write && !bound) throw new StagedImportDispatchError("staged-import-authority-refused");
      let startedAt: number | undefined;
      let boundMs = plan.requests[sent]!.maximumDurationMs;
      let combined!: AbortSignal;
      busy = true;
      try {
        const hop = plan.requests[sent];
        const wait = Math.max(0, eligible - clock());
        if (wait) await ports.wait(wait, signal);
        if (clock() < eligible) throw new StagedImportDispatchError("staged-import-fit-refused");
        let actualStart!: number;
        const admitted = AbortSignal.any([signal, request.signal]);
        const prepare = async () => {
          policy = await freshPolicy();
          fresh();
          fit(0, true);
          if (admitted.aborted || !(await ports.fence()))
            throw new StagedImportDispatchError("staged-import-authority-refused");
          timing = { ...timing, state: "intent", lastStart: clock(), lastCompletion: null, requestIndex: sent };
          await ports.save(timing);
          if (admitted.aborted || !(await ports.fence()))
            throw new StagedImportDispatchError("staged-import-authority-refused");
          fresh();
          fit(0, true);
          actualStart = clock();
          // An export read may run into time the reservation can spare; a write keeps its qualified bound.
          if (!write) boundMs = stagedImportReadBound(hop.maximumDurationMs, spareMs());
          startedAt = actualStart;
          sent += 1;
          if (write) writes += 1;
          const timeout = AbortSignal.timeout(boundMs);
          combined = AbortSignal.any([admitted, timeout]);
        };
        const response = await ports.provider(admitted, prepare, (send) =>
          Promise.race([
            (async () => {
              let response: Response;
              try {
                response = await send(new Request(request, { signal: combined }));
              } catch (error) {
                // A refused redirect or network failure on a read before any write settled: nothing was written.
                if (!write && !writes && !combined.aborted) throw new StagedImportReadSettledError();
                throw error;
              }
              const body = await boundedResponseBody(
                response,
                write
                  ? kind === "live-mutation"
                    ? stagedImportResponseMaxBytes.liveMutation
                    : stagedImportResponseMaxBytes.mutation
                  : kind === "live-read"
                    ? stagedImportResponseMaxBytes.liveRead
                    : stagedImportResponseMaxBytes.read,
              );
              const overflowed = () =>
                new ReadableStream<Uint8Array>({
                  start: (controller) => controller.error(new StagedImportResponseOverflowError()),
                });
              try {
                return new Response(body === null ? overflowed() : body.byteLength ? body : null, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers,
                });
              } finally {
                body?.fill(0);
              }
            })(),
            new Promise<never>((_resolve, reject) =>
              combined.addEventListener(
                "abort",
                () => reject(new StagedImportDispatchError("staged-import-outcome-unknown")),
                { once: true },
              ),
            ),
          ]),
        );
        const completion = clock();
        if (combined.aborted || completion - actualStart > boundMs || !(await ports.fence()))
          throw new StagedImportDispatchError("staged-import-outcome-unknown");
        timing = {
          ...timing,
          state: "completed",
          lastStart: actualStart,
          lastCompletion: completion,
          requestIndex: sent,
        };
        await ports.save(timing);
        eligible = Math.max(actualStart + intervalMs, completion);
        return response;
      } catch (error) {
        if (error instanceof StagedImportReadSettledError && startedAt !== undefined && (await ports.fence())) {
          // The read settled before any write, so its timing completes and the bracket may still refuse.
          const completion = clock();
          timing = {
            ...timing,
            state: "completed",
            lastStart: startedAt,
            lastCompletion: completion,
            requestIndex: sent,
          };
          await ports.save(timing);
          eligible = Math.max(startedAt + intervalMs, completion);
          throw new StagedImportDispatchError("staged-import-read-failed");
        }
        // A mutation request can have changed Staged even when its response was lost. Record the hop as
        // completed with the observed transport end so a restart can use the existing one-read reconciliation
        // path. This does not claim success: the read must still prove the exact post-state. A request that
        // never reached the provider keeps the old intent behavior and cannot be released from this catch.
        if (
          kind === "mutation" &&
          startedAt !== undefined &&
          timing.state === "intent" &&
          combined &&
          !combined.aborted
        ) {
          try {
            const completion = clock();
            if (completion - startedAt <= boundMs && (await ports.fence())) {
              const completed: StagedImportTiming = {
                ...timing,
                state: "completed",
                lastStart: startedAt,
                lastCompletion: completion,
                requestIndex: sent,
              };
              assertStagedImportTimingTransition(timing, completed);
              await ports.save(completed);
              timing = completed;
            }
          } catch {
            // A stale fence or failed journal write leaves the reservation unknown, never replayable.
          }
        }
        stopped = true;
        if (sent || timing.state === "intent") throw new StagedImportDispatchError("staged-import-outcome-unknown");
        throw error;
      } finally {
        busy = false;
      }
    },
    /**
     * Posts the composed run under the report scope, after the bracket's reads and before any write. A refusal the server states before binding is a pre-write refusal; anything else may have
     * bound a run, so the handle stops and the reservation stays outcome-unknown.
     */
    async bind(stagedRun: StagedImportRunBinding, seller: string, signal: AbortSignal): Promise<void> {
      if (
        busy ||
        stopped ||
        bound ||
        bindPosted ||
        signal.aborted ||
        !plan.composedRows ||
        stagedRun.batchDigest !== plan.batchDigest ||
        !/^[a-f0-9]{64}$/.test(seller)
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      busy = true;
      try {
        // The bind is one more platform round trip ahead of every remaining hop; it takes no credit for
        // the platform read that follows the completed read.
        try {
          fit(plan.platformReadMs);
        } catch {
          throw new StagedImportDispatchError("staged-import-bind-unfit");
        }
        if (!(await ports.fence())) throw new StagedImportDispatchError("staged-import-authority-refused");
        const timeout = AbortSignal.timeout(plan.platformReadMs);
        let response: Response;
        let text: string;
        bindPosted = true;
        try {
          response = await ports.request(
            new Request(
              `${ports.platformOrigin}/channel-connector/oauth/connections/${encodeURIComponent(plan.connectionId)}/report`,
              {
                method: "POST",
                redirect: "error",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${ports.accessToken}` },
                body: canonicalJson({ reservationId: plan.reservationId, seller, stagedRun }),
                signal: AbortSignal.any([signal, timeout]),
              },
            ),
          );
          const body = await boundedResponseBody(response, 8192);
          if (body === null) throw new Error("bind-response-overflow");
          text = new TextDecoder().decode(body);
        } catch {
          stopped = true;
          throw new StagedImportDispatchError("staged-import-outcome-unknown");
        }
        // The report scope acknowledges a bind with exactly `{}`; any other success body may be a different contract.
        if (response.ok && text === "{}" && !signal.aborted) {
          bound = true;
          return;
        }
        // Only the transport's own invalid-input refusal is decided before anything is bound.
        if (response.status === 400 && bindRefusedAsInvalid(text))
          throw new StagedImportDispatchError("staged-import-bind-invalid");
        stopped = true;
        throw new StagedImportDispatchError("staged-import-outcome-unknown");
      } finally {
        busy = false;
      }
    },
    /**
     * Journals what one later read needs to prove this bracket, after the bind and before any write. A
     * failure stops the handle, so no write follows evidence that may not be durable.
     */
    async remember(reconciliation: StagedImportReconciliation, signal: AbortSignal): Promise<void> {
      if (
        busy ||
        stopped ||
        !bound ||
        remembered ||
        writes !== 0 ||
        signal.aborted ||
        !ports.remember ||
        reconciliation.batchDigest !== plan.batchDigest ||
        reconciliation.read !== "pending"
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      busy = true;
      try {
        const evidence = parseStagedImportReconciliation(reconciliation);
        if (!(await ports.fence())) throw new StagedImportDispatchError("staged-import-authority-refused");
        await ports.remember(evidence);
        remembered = true;
      } catch (error) {
        stopped = true;
        throw error;
      } finally {
        busy = false;
      }
    },
    /**
     * Journals what one later Live read needs to prove the move, after every staged hop and before the
     * move's admission. A failure stops the handle, so no move follows evidence that may not be durable.
     */
    async rememberMove(reconciliation: StagedImportLiveMoveReconciliation, signal: AbortSignal): Promise<void> {
      if (
        busy ||
        stopped ||
        !bound ||
        !remembered ||
        moveRemembered ||
        liveHopIndex === -1 ||
        sent !== liveHopIndex ||
        signal.aborted ||
        !ports.rememberMove ||
        reconciliation.batchDigest !== plan.batchDigest ||
        reconciliation.read !== "pending"
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      busy = true;
      try {
        const evidence = parseStagedImportLiveMoveReconciliation(reconciliation);
        if (!(await ports.fence())) throw new StagedImportDispatchError("staged-import-authority-refused");
        await ports.rememberMove(evidence);
        moveRemembered = true;
      } catch (error) {
        stopped = true;
        throw error;
      } finally {
        busy = false;
      }
    },
    /**
     * Posts the run's one Move to Live admission under the report scope, at most once per handle. Only
     * the exact acknowledgement admits the move. A refusal the server states before journaling, or a
     * fit that fails before anything is posted, skips the move; anything else stops the handle unknown.
     */
    async admitMove(admission: StagedImportLiveMoveAdmission, signal: AbortSignal): Promise<void> {
      if (
        busy ||
        stopped ||
        !moveRemembered ||
        moveAdmissionPosted ||
        sent !== liveHopIndex ||
        signal.aborted ||
        admission.runId !== stagedImportBoundRunId(plan.batchDigest)
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      busy = true;
      try {
        // One more platform round trip ahead of both live hops; nothing is posted if it cannot fit.
        const admissionMs = plan.platformReadMs;
        try {
          fit(admissionMs);
        } catch {
          moveRefused = true;
          throw new StagedImportDispatchError("staged-import-move-refused");
        }
        if (!(await ports.fence())) throw new StagedImportDispatchError("staged-import-authority-refused");
        const timeout = AbortSignal.timeout(plan.platformReadMs);
        let answer: Response;
        let answerText: string;
        moveAdmissionPosted = true;
        try {
          answer = await ports.request(
            new Request(
              `${ports.platformOrigin}/channel-connector/oauth/connections/${encodeURIComponent(plan.connectionId)}/report`,
              {
                method: "POST",
                redirect: "error",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${ports.accessToken}` },
                body: canonicalJson({ reservationId: plan.reservationId, liveMove: admission }),
                signal: AbortSignal.any([signal, timeout]),
              },
            ),
          );
          const body = await boundedResponseBody(answer, 8192);
          if (body === null) throw new Error("move-admission-response-overflow");
          answerText = new TextDecoder().decode(body);
        } catch {
          // A lost answer may have journaled the move; the move itself was not sent.
          throw new StagedImportDispatchError("staged-import-outcome-unknown");
        }
        // The report scope admits with exactly `{}`, and only while the caller still waits for it.
        const exactAdmission = answer.ok && answerText === "{}";
        if (exactAdmission && !signal.aborted) {
          moveAdmitted = true;
          return;
        }
        if (moveRefusedBeforeJournal(answer.status, answerText)) {
          moveRefused = true;
          throw new StagedImportDispatchError("staged-import-move-refused");
        }
        throw new StagedImportDispatchError("staged-import-outcome-unknown");
      } catch (error) {
        // Anything but a refusal stated before journaling stops the handle with the move unknown.
        if (!(error instanceof StagedImportDispatchError) || error.code !== "staged-import-move-refused")
          stopped = true;
        throw error;
      } finally {
        busy = false;
      }
    },
    /** The run a bracket must settle against, or null when nothing was bound. */
    boundRunId(): string | null {
      return bound ? stagedImportBoundRunId(plan.batchDigest) : null;
    },
    async finish() {
      // A refused move admission sent neither live hop; every other plan completes in full.
      const complete = sent === plan.requests.length || (moveRefused && !moveAdmitted && sent === liveHopIndex);
      if (stopped || busy || !complete || !(await ports.fence()))
        throw new StagedImportDispatchError("staged-import-outcome-unknown");
      const completed = clock();
      if (
        completed + plan.reportMs > deadline ||
        (policy.policy.effectiveUntil !== null &&
          completed - policyStarted + plan.reportMs >=
            Date.parse(policy.policy.effectiveUntil) - Date.parse(policy.policy.resolvedAt))
      )
        throw new StagedImportDispatchError("staged-import-outcome-unknown");
      timing = { ...timing, state: "released" };
      await ports.save(timing);
    },
    // The only exit before a mutation; proof comes from this handle's own counters, never from a result.
    async refuseBeforeMutation() {
      const readsOnly =
        !busy &&
        !stopped &&
        // A bound run awaits a settlement; only a run-less refusal ends here.
        !bound &&
        timing.state !== "intent" &&
        writes === 0 &&
        plan.requests.slice(0, sent).every((hop) => hop.kind === "read");
      stopped = true;
      if (!readsOnly || !(await ports.fence())) throw new StagedImportDispatchError("staged-import-outcome-unknown");
      timing = { ...timing, state: "released" };
      await ports.save(timing);
    },
  };
}

/** The budgets the executor declares for its one reconciliation read. */
export type StagedImportReconciliationHop = Readonly<{
  maximumDurationMs: number;
  platformReadMs: number;
  parsingMs: number;
  reportMs: number;
}>;

/** The read-only port a staged executor gets to reconcile an ambiguous bracket. */
export type StagedImportReconciliationRead = Readonly<{
  reconciliation: StagedImportReconciliation;
  /**
   * Present once a move was journaled: the reservation then reconciles only with one Live export read,
   * never with a Staged read, because the move may have published the rows.
   */
  liveMove?: StagedImportLiveMoveReconciliation;
  /**
   * Sends the one reconciliation read through the floor and the shared provider budget. It refuses before
   * sending anything that is not the bare qualified Staged read, a second call and a spent reconciliation.
   */
  read(request: Request, hop: StagedImportReconciliationHop): Promise<Response>;
  /**
   * Whether the seller the bracket ran for is the one signed in to TCGplayer now, read through the shared
   * provider budget. It spends nothing of the reconciliation and never throws.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12625
   */
  sameSeller(seller: string): Promise<boolean>;
}>;

/**
 * The one read that may resolve an ambiguous bracket. It never initializes, uploads, finalizes or
 * replays: only the bare qualified Staged read is sent, at most once per journaled reconciliation,
 * paced by the served floor against every journaled timing and fenced like a bracket hop. The
 * reconciliation turns spent in the same write as the read's intent, so no restart reads twice.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12624
 */
export function createStagedImportReconciliationRead(
  ports: Readonly<{
    unit: OperationUnit;
    epoch: string;
    platformOrigin: string;
    providerOrigin?: string;
    accessToken: string;
    signal: AbortSignal;
    request(request: Request): Promise<Response>;
    provider(
      signal: AbortSignal,
      prepare: () => Promise<void>,
      send: (request: (req: Request) => Promise<Response>) => Promise<Response>,
    ): Promise<Response>;
    monotonic(): number;
    wait(ms: number, signal: AbortSignal): Promise<void>;
    current(): OperationJournal;
    fence(): Promise<boolean>;
    save(
      timing: StagedImportTiming,
      reconciliation?: StagedImportReconciliation,
      liveMove?: StagedImportLiveMoveReconciliation,
    ): Promise<void>;
    /** The signed-in seller check, through the shared provider budget; false when it cannot be made. */
    sameSeller(seller: string, signal: AbortSignal): Promise<boolean>;
  }>,
): StagedImportReconciliationRead | null {
  const reservation = ports.unit.reservation;
  const journaled = reservation.stagedReconciliation;
  let timing = reservation.stagedImport;
  if (
    !journaled ||
    !timing ||
    !["completed", "intent"].includes(timing.state) ||
    (reservation.liveMoveReconciliation && timing.state === "intent") ||
    !reservation.pairingId
  )
    return null;
  const reconciliation = parseStagedImportReconciliation(journaled);
  const liveMove = reservation.liveMoveReconciliation
    ? parseStagedImportLiveMoveReconciliation(reservation.liveMoveReconciliation)
    : undefined;
  const pairingId = reservation.pairingId;
  const providerOrigin = stagedImportSendOrigin(ports.providerOrigin);
  if (providerOrigin === new URL(ports.platformOrigin).origin)
    throw new StagedImportDispatchError("staged-import-authority-refused");
  let used = false;
  return Object.freeze({
    reconciliation,
    ...(liveMove ? { liveMove } : {}),
    async sameSeller(seller: string): Promise<boolean> {
      try {
        return !ports.signal.aborted && (await ports.fence()) && (await ports.sameSeller(seller, ports.signal));
      } catch {
        return false;
      }
    },
    async read(input: Request, hop: StagedImportReconciliationHop): Promise<Response> {
      const refused = () => new StagedImportDispatchError("staged-import-authority-refused");
      const request = new Request(input);
      if (
        used ||
        ports.signal.aborted ||
        (liveMove ? liveMove.read !== "pending" : reconciliation.read !== "pending") ||
        new URL(request.url).origin !== providerOrigin ||
        request.redirect !== "error" ||
        // After a journaled move only the Live export may reconcile; before it, only the Staged export.
        (liveMove ? !liveExportRead(request) : !qualifiedRead(request)) ||
        !(["maximumDurationMs", "platformReadMs", "parsingMs", "reportMs"] as const).every(
          (key) => Number.isSafeInteger(hop[key]) && hop[key] > 0 && hop[key] <= 600_000,
        )
      )
        throw refused();
      used = true;
      const before = timing!;
      const started = ports.monotonic();
      let lastClock = started;
      let sent = false;
      // The read's own deadline: one full floor interval, the hop, and the platform work around it.
      let deadlineMs = 600_000;
      const clock = () => {
        const now = ports.monotonic();
        if (!Number.isFinite(now) || now < lastClock || now - started > deadlineMs)
          throw new StagedImportDispatchError(sent ? "staged-import-outcome-unknown" : "staged-import-fit-refused");
        lastClock = now;
        return now;
      };
      const scope = {
        reservationId: reservation.reservationId,
        connectionId: reservation.connectionId,
        pairingId,
        platformReadMs: hop.platformReadMs,
      };
      let policyStarted = started;
      const readPolicy = (revision?: string) =>
        readStagedImportDispatchPolicy(ports, scope, clock, revision, (at) => {
          policyStarted = at;
        });
      let policy = await readPolicy();
      const intervalMs = policy.policy.value.minimumRequestStartIntervalSeconds * 1000;
      const aroundMs = 2 * hop.platformReadMs + hop.parsingMs + hop.reportMs;
      // Either export read gets the bracket's read headroom inside one 600-second envelope.
      // Issue: https://github.com/chase-sets/chase-sets/issues/12625
      const readMs = stagedImportReadBound(
        hop.maximumDurationMs,
        600_000 - intervalMs - aroundMs - hop.maximumDurationMs,
      );
      deadlineMs = Math.min(600_000, intervalMs + readMs + aroundMs);
      const fit = (wait: number, policyRead: boolean) => {
        const now = clock();
        const elapsed = now - policyStarted;
        const policyRemainingMs =
          policy.policy.effectiveUntil === null
            ? Infinity
            : Date.parse(policy.policy.effectiveUntil) - Date.parse(policy.policy.resolvedAt) - elapsed;
        if (elapsed >= 60000 || policyRemainingMs <= 0)
          throw new StagedImportDispatchError("staged-import-policy-unavailable");
        assertStagedImportFit({
          costMs: stagedImportProtocolCost(
            intervalMs,
            [readMs],
            wait,
            (policyRead ? hop.platformReadMs : 0) + hop.parsingMs + hop.reportMs,
          ),
          remainingMs: started + deadlineMs - now,
          dispatchDeadlineMs: deadlineMs,
          now: Date.parse(policy.policy.resolvedAt) + elapsed,
          leaseExpiresAt: Date.parse(reservation.leaseExpiresAt),
          policyRemainingMs,
        });
      };
      // The same floor as a bracket hop: credit only completed starts from this worker's clock, and wait a
      // full interval from now after any start this worker cannot measure.
      const timings = ports.current().reservations.flatMap((row) => (row.stagedImport ? [row.stagedImport] : []));
      const measured = timings.filter(
        (other) =>
          other.epoch === ports.epoch &&
          other.lastStart !== null &&
          other.lastCompletion !== null &&
          clock() >= other.lastCompletion &&
          clock() - other.lastStart <= other.dispatchDeadlineMs,
      );
      const unmeasured = timings.some((other) => other.lastStart !== null && !measured.includes(other));
      const eligible =
        measured.length && !unmeasured
          ? Math.max(
              ...measured.map((other) =>
                Math.max(other.lastStart! + Math.max(intervalMs, other.intervalMs), other.lastCompletion!),
              ),
            )
          : clock() + intervalMs;
      fit(Math.max(0, eligible - clock()), true);
      const delay = Math.max(0, eligible - clock());
      if (delay) await ports.wait(delay, ports.signal);
      if (clock() < eligible) throw new StagedImportDispatchError("staged-import-fit-refused");
      let actualStart!: number;
      let combined!: AbortSignal;
      const admitted = AbortSignal.any([ports.signal, request.signal]);
      const prepare = async () => {
        policy = await readPolicy(policy.policy.revision);
        fit(0, false);
        if (admitted.aborted || !(await ports.fence())) throw refused();
        const intent: StagedImportTiming = {
          ...before,
          epoch: ports.epoch,
          state: "intent",
          lastStart: clock(),
          lastCompletion: null,
        };
        assertStagedImportTimingTransition(before, intent);
        // The read is spent in the same write as its intent: a restart can never send it again.
        if (liveMove) await ports.save(intent, undefined, { ...liveMove, read: "spent" });
        else await ports.save(intent, { ...reconciliation, read: "spent" });
        timing = intent;
        if (admitted.aborted || !(await ports.fence())) throw refused();
        fit(0, false);
        actualStart = clock();
        sent = true;
        combined = AbortSignal.any([admitted, AbortSignal.timeout(readMs)]);
      };
      const complete = async (completion: number) => {
        timing = {
          ...timing!,
          state: "completed",
          lastStart: actualStart,
          lastCompletion: completion,
          requestIndex: before.requestIndex + 1,
        };
        await ports.save(timing);
      };
      try {
        const response = await ports.provider(admitted, prepare, (send) =>
          Promise.race([
            (async () => {
              let response: Response;
              try {
                response = await send(new Request(request, { signal: combined }));
              } catch (error) {
                // A refused redirect or network failure settled the read; nothing can have been written.
                if (!combined.aborted) throw new StagedImportReadSettledError();
                throw error;
              }
              const body = await boundedResponseBody(
                response,
                liveMove ? stagedImportResponseMaxBytes.liveRead : stagedImportResponseMaxBytes.read,
              );
              try {
                return new Response(
                  body === null
                    ? new ReadableStream<Uint8Array>({
                        start: (controller) => controller.error(new StagedImportResponseOverflowError()),
                      })
                    : body.byteLength
                      ? body
                      : null,
                  { status: response.status, statusText: response.statusText, headers: response.headers },
                );
              } finally {
                body?.fill(0);
              }
            })(),
            new Promise<never>((_resolve, reject) =>
              combined.addEventListener(
                "abort",
                () => reject(new StagedImportDispatchError("staged-import-outcome-unknown")),
                { once: true },
              ),
            ),
          ]),
        );
        const completion = clock();
        if (combined.aborted || completion - actualStart > readMs || !(await ports.fence()))
          throw new StagedImportDispatchError("staged-import-outcome-unknown");
        await complete(completion);
        return response;
      } catch (error) {
        if (error instanceof StagedImportReadSettledError && sent && (await ports.fence())) {
          await complete(clock());
          throw new StagedImportDispatchError("staged-import-read-failed");
        }
        // An intent with no completion is never released; the reservation stays unknown.
        if (sent || timing?.state === "intent") throw new StagedImportDispatchError("staged-import-outcome-unknown");
        throw error;
      }
    },
  });
}
