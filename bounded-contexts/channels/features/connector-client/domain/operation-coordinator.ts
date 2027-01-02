import {
  canonicalJson,
  OUTBOUND_CLAIM_LEASE_MIN_MS,
  OUTBOUND_CLAIM_LEASE_MAX_MS,
} from "../../outbound-sync/domain/validation";
import { rawExportLifetime, RetentionError } from "./raw-export-record";
import { parseHistoryWork, readHistory, type HistoryCache } from "./history-read";
import { readEvent, reportEvent, type ConnectorEvent } from "./connector-failure";
import { admittedSkuRead, readSkus } from "./sku-read";
import type { ConnectorRequestOptions } from "./connector-background-contract";
import { parseSkuReadClaim, skuReadLeaseSeconds, skuReadsAnswered } from "../../connector-feed/domain/sku-reads";
import { historyReadAnswered } from "../../tcgplayer-orders/domain/history";
import { TcgplayerCoolingDown, type createTcgplayerScheduler } from "./tcgplayer-scheduler";
import { readSellerMarketEvidence } from "./market-evidence-read";
import { createServerAuthorityFence, ServerAuthorityRefused } from "./server-authority-fence";
import {
  parseMarketListingsOnly,
  parseSellerMarketEvidenceWork,
} from "../../connector-feed/domain/seller-market-evidence-work";
import { createSellerSignIn, type SellerSignInPass } from "./seller-sign-in";
import {
  stagedHoldReasons,
  stagedSatisfiedReason,
  type StagedHoldReason,
  type ClaimedOperationReservation,
  type ClaimedSubjectOperation,
} from "../../outbound-sync/domain/contracts";
import { browserCheckpointDigest } from "./order-pull-handoff";
import { createOrderPullExecution, RecoveryBudgetExpired } from "./order-pull-execution";
import { canaryAuthority, canaryReservationPrefix } from "../../outbound-sync/domain/ready-to-ship-canary";
import { createLiveExportExecution, liveExportOutcome } from "./live-export-execution";
import type { TrackingWriteBackExecution } from "./tcgplayer-tracking-writeback-executor";
import {
  assertStagedImportTimingTransition,
  createStagedImportReconciliationRead,
  prepareStagedImportDispatch,
  stagedImportSendOrigin,
  type StagedImportLiveMoveReconciliation,
  type StagedImportReconciliation,
  type StagedImportTiming,
  type StagedSellerCheck,
} from "./staged-import-dispatch";
import { stagedImportDispatchDeadlineMaxMs } from "./staged-import-fit";
import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";
import { stagedHold, stagedUnconfirmed, type StagedHold } from "../../outbound-sync/domain/staged-hold";
import { prepareStagedBasis, type StagedBasisRun } from "./staged-basis";
import { readStagedSellerIdentity } from "./staged-seller-identity";
import { orderPullFitsLease, orderPullProviderReady } from "../../outbound-sync/domain/order-pull-codec";
import type { ConnectorReport } from "../../connector-feed/domain/transport";
import { createOperationJournal, type OperationJournal } from "../integrations/connector-indexeddb";
import {
  OperationProtocolError,
  assertTotalResult,
  browserPayloadDigest,
  identifier,
  journalLimit,
  nextRevision,
  parseExecutorResult,
  parseOperationClaim,
  canRetryAbandoned,
  refreshedPullMembership,
  unstartedStagedAdmission,
  record,
  refuse,
  type ConnectorExecutor,
  type ExecutorResult,
  type OperationAttempt,
  type OperationReservation,
  type OperationUnit,
} from "./operation-protocol";

export type CoordinatorInput = Readonly<{
  connectionId: string;
  accessToken: string;
  reason?: "boot" | "update" | "work" | "unpair";
  authority?: () => Promise<"paired-idle" | "report-only" | "absent">;
  /** Changes with every new pairing, so nothing seller-local carries over to it. */
  pairing?: number;
  /** Told, in order, what this run finished or could not finish: a closed word, never what was worked on. */
  observe?: (event: ConnectorEvent) => void;
}>;
export type CoordinatorResult = Readonly<{
  outcome:
    | "ok"
    | "authorization-refused"
    | "revoked"
    | "invalid-credential"
    | "unknown"
    | "upgrade-required"
    | "protocol-violation"
    | "unsupported-operation"
    | "cleanup-failed";
  pollWindowSeconds?: number;
  requiredLeaseMs?: number;
  waitingForWindow?: true;
  refusal?: StagedImportDispatchError["code"];
  stagedHold?: StagedHold;
  inventoryClear?: true;
  /** The server is waiting on TCGplayer read access the seller has not granted (orders, card details or market prices). */
  needsHistoryAccess?: boolean;
  /**
   * With `authorization-refused`: only an answer sent in was refused, after the claim that asked for
   * it was accepted. Without it, the platform refused the pairing's own claim or report.
   */
  inboundOnly?: true;
  /** TCGplayer answered this run's order or card read and the platform took the answer: more may be due now. */
  readAgain?: true;
  /** An order update went out and more work waits for the pause the platform keeps after it. Ask again then. */
  resumeAfterMs?: number;
}>;
/** The shortest pause the platform keeps between two provider writes. */
const writePauseMs = 10_000;
type Ports = Readonly<{
  historyAccess?(): Promise<"granted" | "required" | undefined>;
  skuAccess?(): Promise<"granted" | "required" | undefined>;
  marketEvidenceAccess?(): Promise<"granted" | "required" | undefined>;
  buyerMessagesAccess?(): Promise<"granted" | "required" | undefined>;
  indexedDB: IDBFactory;
  keyRange: typeof IDBKeyRange;
  executors: readonly ConnectorExecutor[];
  platformOrigin: string;
  storeStandIn?: string;
  request(request: Request, options?: ConnectorRequestOptions): Promise<Response>;
  clock: Readonly<{ now(): number; monotonic?(): number }>;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  /**
   * Holds the browser worker alive and returns the release. Chrome ends an idle extension service worker
   * 30 seconds after its last event or extension API call, and an in-flight fetch does not count, so each
   * coordination holds it to the end: floor waits, slow Staged reads, export downloads and uploads, reports
   * and seller reads. Issue: https://github.com/chase-sets/chase-sets/issues/12625
   */
  keepAlive?(): () => void;
  /** The extension-wide host scheduler. Every connector profile uses this shared scheduler. */
  scheduler: ReturnType<typeof createTcgplayerScheduler>;
}>;

/** The held reason of a run-less staged-import outcome, or null. */
function stagedHoldOf(item: ExecutorResult["outcomes"][number]): StagedHoldReason | null {
  if ("operationKind" in item || item.outcome.kind !== "abandoned") return null;
  const code = item.outcome.reason.startsWith("staged-") ? item.outcome.reason.slice("staged-".length) : null;
  return stagedHoldReasons.find((reason) => reason === code) ?? null;
}

/**
 * A staged-import result that binds no run: every member held before any write, or every member
 * left unchanged because the coordinator's own basis needed no write (`staged-satisfied`, or
 * `released` from a receipt captured by an earlier build). It never reports a publication result;
 * anything else needs a run settlement.
 */
function runlessStagedResult(result: ExecutorResult): "hold" | "released" | null {
  if (result.runSettlement || !result.outcomes.length) return null;
  if (result.outcomes.every((item) => stagedHoldOf(item) !== null)) return "hold";
  for (const reason of ["released", stagedSatisfiedReason] as const)
    if (
      result.outcomes.every(
        (item) => !("operationKind" in item) && item.outcome.kind === "abandoned" && item.outcome.reason === reason,
      )
    )
      return "released";
  return null;
}

/**
 * A captured run-less staged-import receipt. The dispatch path writes one only after the send handle
 * proved that nothing was written and released the floor timing, so the receipt alone is enough here.
 */
function runlessStagedReceipt(executor: ConnectorExecutor | undefined, result: ExecutorResult) {
  return executor?.providerRequests === "tcgplayer-staged-import" ? runlessStagedResult(result) : null;
}

/** The seller-facing hold for a run-less held result, counted from its first reason. */
function runlessStagedHold(result: ExecutorResult): StagedHold {
  const reason = stagedHoldOf(result.outcomes[0]!)!;
  return stagedHold(reason, result.outcomes.filter((item) => stagedHoldOf(item) === reason).length);
}

export function createConnectorOperationCoordinator(transport: Ports) {
  // Handing the ordinary request port to a reader must never bypass a slot.
  let wiringError: Error | undefined;
  const ports: Ports = {
    ...transport,
    request: async (req) => {
      if (new URL(req.url).origin !== transport.platformOrigin)
        wiringError ??= new Error("unbudgeted-provider-request");
      if (wiringError) throw wiringError;
      return transport.request(req);
    },
  };
  const stagedProviderOriginAdmitted = (providerOrigin: string) => {
    try {
      return stagedImportSendOrigin(providerOrigin) !== new URL(ports.platformOrigin).origin;
    } catch {
      return false;
    }
  };
  const historyCache: HistoryCache = {};
  // What a request to Chase Sets failed with, so it is told apart from an error of this extension's own.
  const unanswered = new WeakSet<object>();
  const isUnanswered = (error: unknown) => typeof error === "object" && error !== null && unanswered.has(error);
  const platformRequest = (request: Request) =>
    ports.request(request).catch((error: unknown) => {
      if (typeof error === "object" && error !== null) unanswered.add(error);
      throw error;
    });
  // The kinds of work a run gave back because it could not be prepared. The rest of the run asks for no more of them.
  const handedBack = new WeakMap<CoordinatorInput, ReadonlySet<string>>();
  /** A point in time on both clocks. */
  const mark = () => ({ wall: ports.clock.now(), monotonic: ports.clock.monotonic?.() });
  /**
   * Time since `from`: the longer of monotonic and wall-clock time, so neither a monotonic clock
   * paused while the browser was suspended nor a wall clock set back can shorten it.
   */
  const since = (from: ReturnType<typeof mark>) =>
    Math.max(
      ports.clock.now() - from.wall,
      from.monotonic === undefined ? 0 : (ports.clock.monotonic?.() ?? from.monotonic) - from.monotonic,
    );
  const signIn = createSellerSignIn();
  const signInPasses = new WeakMap<CoordinatorInput, SellerSignInPass>();
  const sellerSignIn = (input: CoordinatorInput) => {
    let pass = signInPasses.get(input);
    if (!pass) signInPasses.set(input, (pass = signIn.begin(input.connectionId, input.pairing)));
    return pass;
  };
  /** What a read proved about the sign-in. The right seller settles an earlier sign-in failure, whatever follows. */
  const observeSignIn = (input: CoordinatorInput, signedIn: boolean, at: string) => {
    sellerSignIn(input).observe(signedIn, at);
    if (signedIn) input.observe?.("signed-in");
  };
  const serverAuthority = createServerAuthorityFence({
    now: () => ports.clock.now(),
    ...(ports.clock.monotonic ? { monotonic: () => ports.clock.monotonic!() } : {}),
  });
  const journal = createOperationJournal(ports.indexedDB, ports.keyRange);
  const epoch = crypto.randomUUID();
  const executors = new Map<string, ConnectorExecutor>();
  const pairs = new Set<string>();
  for (const executor of ports.executors) {
    identifier(executor.key);
    if (
      executor.key === "unsupported" ||
      executors.has(executor.key) ||
      !["operation", "reservation"].includes(executor.unit) ||
      !Number.isSafeInteger(executor.dispatchDeadlineMs) ||
      executor.dispatchDeadlineMs < 1000 ||
      executor.dispatchDeadlineMs >
        (executor.providerRequests === "tcgplayer-staged-import" ? stagedImportDispatchDeadlineMaxMs : 600_000) ||
      !executor.accepts.length ||
      (executor.stagedBasis && executor.providerRequests !== "tcgplayer-staged-import") ||
      (executor.readyToShipCanary &&
        (executor.accepts.length !== 1 ||
          executor.accepts[0]?.[0] !== "tcgplayer-order-pull" ||
          executor.providerRequests)) ||
      (executor.providerRequests !== undefined &&
        (executor.providerRequests !== "tcgplayer-staged-import" || executor.unit !== "reservation")) ||
      // A staged executor declares its provider origin at registration; no other executor declares one.
      (executor.providerRequests === "tcgplayer-staged-import") !== (executor.providerOrigin !== undefined) ||
      (executor.providerOrigin !== undefined && !stagedProviderOriginAdmitted(executor.providerOrigin))
    )
      refuse();
    for (const pair of executor.accepts) {
      const key = canonicalJson([pair, executor.readyToShipCanary ?? false]);
      if (
        pairs.has(key) ||
        !(
          (pair[0] === "delist" && pair[1] === "delist") ||
          (pair[0] === "tcgplayer-order-pull" && pair[1] === "order-pull" && executor.unit === "operation") ||
          (pair[0] === "tcgplayer-live-export" && pair[1] === "live-export" && executor.unit === "operation") ||
          (pair[0] === "tcgplayer-tracking-writeback" &&
            pair[1] === "tracking-writeback" &&
            executor.unit === "operation") ||
          (pair[0] === "tcgplayer-ship-without-tracking" &&
            pair[1] === "ship-without-tracking" &&
            executor.unit === "operation") ||
          (["publish", "update"].includes(pair[0]) && pair[1] === "draft")
        )
      )
        refuse();
      pairs.add(key);
    }
    executors.set(executor.key, executor);
  }
  // Each supported kind has exactly one valid payload pair. Canary grants stay separate.
  const capabilities = [...executors.values()].flatMap((executor) =>
    executor.readyToShipCanary ? [] : executor.accepts.map(([kind]) => kind),
  );
  const readyToShipCanary = [...executors.values()].some((executor) => executor.readyToShipCanary);
  const wait =
    ports.wait ??
    ((ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new StagedImportDispatchError("staged-import-authority-refused"));
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new StagedImportDispatchError("staged-import-authority-refused"));
          },
          { once: true },
        );
      }));
  // The platform's time from its latest stamped reply, plus only monotonic time since: neither a
  // browser clock running ahead nor one set forward can shorten a throttle read against it.
  let platformClock: { time: number; received: ReturnType<typeof mark> } | undefined;
  const serverNow = () =>
    platformClock
      ? platformClock.time +
        (platformClock.received.monotonic === undefined
          ? 0
          : Math.max(
              0,
              (ports.clock.monotonic?.() ?? platformClock.received.monotonic) - platformClock.received.monotonic,
            ))
      : ports.clock.now();
  const budget = transport.scheduler;
  if ("setRequest" in budget && typeof budget.setRequest === "function") budget.setRequest(transport.request);
  if ("setWait" in budget && typeof budget.setWait === "function" && ports.wait) budget.setWait(ports.wait);
  if ("setServerNow" in budget && typeof budget.setServerNow === "function") budget.setServerNow(serverNow);
  if ("setStoreStandIn" in budget && typeof budget.setStoreStandIn === "function")
    budget.setStoreStandIn(transport.storeStandIn);
  function serverTime(response: Response) {
    const value = response.headers.get("X-Channel-Server-Time");
    if (value && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value) return value;
    return undefined;
  }
  const origin = new URL(ports.platformOrigin);
  if (
    origin.origin !== ports.platformOrigin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
  )
    refuse();
  const instant = () => new Date(ports.clock.now()).toISOString();
  const revise = <T extends { revision: number }>(row: T, patch: Partial<T>): T => ({
    ...row,
    ...patch,
    revision: nextRevision(row.revision),
  });
  function unit(state: OperationJournal, reservation: OperationReservation): OperationUnit {
    return {
      reservation,
      members: reservation.memberOperationIds.map((id) => state.members.find((member) => member.operationId === id)!),
    };
  }
  async function write(
    input: CoordinatorInput,
    state: OperationJournal,
    reservation: OperationReservation,
    members: readonly OperationAttempt[],
  ) {
    const ids = new Set(members.map((member) => member.operationId));
    return journal.change(input.connectionId, state, {
      reservations: state.reservations.map((row) =>
        row.reservationId === reservation.reservationId ? reservation : row,
      ),
      members: state.members.map((row) =>
        ids.has(row.operationId) ? members.find((member) => member.operationId === row.operationId)! : row,
      ),
    });
  }
  async function request(
    input: CoordinatorInput,
    action: "claim" | "report" | "ingest" | "heartbeat",
    body: object | string,
    signal?: AbortSignal,
    headers: Readonly<Record<string, string>> = {},
  ) {
    const response = await platformRequest(
      new Request(
        `${origin.origin}/channel-connector/oauth/connections/${encodeURIComponent(input.connectionId)}/${action === "heartbeat" ? "claim" : action}`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${input.accessToken}`,
            ...(action === "report" ? { "X-Channel-Server-Time": "requested" } : {}),
            ...(action === "claim" ? { "X-Channel-Dispatch-Protocol": "1" } : {}),
            ...headers,
          },
          body: typeof body === "string" ? body : canonicalJson(body),
          ...(signal ? { signal } : {}),
        },
      ),
    );
    if (response.ok) input.observe?.("answered");
    const time = serverTime(response);
    if (time) platformClock = { time: Date.parse(time), received: mark() };
    return response;
  }
  async function authority(input: CoordinatorInput) {
    return input.authority ? input.authority() : "absent";
  }
  // A heartbeat takes no work. Only an explicit active answer confirms the server still
  // authorizes this connection's provider reads.
  async function serverActive(input: CoordinatorInput) {
    const response = await request(input, "heartbeat", {}, AbortSignal.timeout(10_000));
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const body = record(await response.json(), ["reservation", "pollWindowSeconds"]);
    return body.reservation === null && response.headers.get("X-Channel-Connection-State") === "active";
  }
  function pollSeconds(value: unknown) {
    if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 86400) refuse();
    return Number(value);
  }
  async function beginDispatch(input: CoordinatorInput, reservation: OperationReservation, member: OperationAttempt) {
    const nonce = crypto.randomUUID();
    const cooldownMs = Math.max(
      writePauseMs,
      reservation.stagedImport?.intervalMs ?? 0,
      executors.get(reservation.executorKey)?.stagedBasis ? 60_000 : 0,
      member.operationKind === "tcgplayer-order-pull" ? member.payload.bounds.providerCadenceMs : 0,
    );
    const control = (phase: "begin" | "complete", minimum: number) =>
      request(
        input,
        "claim",
        {
          providerWindow: {
            phase,
            nonce,
            reservationId: reservation.reservationId,
            cooldownMs: Math.max(minimum, cooldownMs),
          },
        },
        AbortSignal.timeout(10_000),
      );
    const response = await control("begin", writePauseMs);
    if (response.status === 401) return { outcome: "invalid-credential" } as const;
    if (response.status === 403) return { outcome: "authorization-refused" } as const;
    if (!response.ok) {
      const error = new OperationProtocolError("incomplete-authority");
      unanswered.add(error);
      throw error;
    }
    if (response.headers.get("X-Channel-Provider-Window") !== nonce)
      return { outcome: "ok", waitingForWindow: true } as const;
    // Missing completion deliberately leaves the server's lease-length fence in place.
    return async (uncertain: boolean) => {
      await control("complete", uncertain ? 60_000 : writePauseMs).catch(() => false);
    };
  }
  function select(claim: ClaimedOperationReservation<ClaimedSubjectOperation>): ConnectorExecutor | undefined {
    return [...executors.values()].find((executor) =>
      claim.operations.every(
        (operation) =>
          Boolean(executor.readyToShipCanary) ===
            (operation.operationKind === "tcgplayer-order-pull" && Boolean(operation.payload.canary)) &&
          executor.accepts.some(
            ([kind, payload]) => kind === operation.operationKind && payload === operation.payload.kind,
          ),
      ),
    );
  }
  function outcome(
    members: readonly OperationAttempt[],
    kind: "abandoned" | "rejected" | "outcome-unknown",
  ): ExecutorResult {
    return {
      outcomes: members.map((member) =>
        member.operationKind === "tcgplayer-live-export"
          ? liveExportOutcome(
              member,
              kind === "abandoned"
                ? { kind, reason: "claimant-cancelled" }
                : { kind: "live-export-unknown", exportId: member.payload.exportId, reason: "download-unproven" },
            )
          : member.operationKind === "tcgplayer-order-pull"
            ? {
                operationKind: member.operationKind,
                operationId: member.operationId,
                attemptId: member.attemptId,
                claimGeneration: member.claimGeneration,
                pullId: member.payload.pullId,
                payloadDigest: member.payloadDigest,
                outcome:
                  kind === "abandoned"
                    ? { kind, reason: "claimant-cancelled" }
                    : { kind: "order-pull-unknown", reason: "admission-ambiguous" },
              }
            : member.operationKind === "tcgplayer-tracking-writeback" ||
                member.operationKind === "tcgplayer-ship-without-tracking"
              ? {
                  operationKind: member.operationKind,
                  operationId: member.operationId,
                  attemptId: member.attemptId,
                  claimGeneration: member.claimGeneration,
                  recordId: member.payload.recordId,
                  payloadDigest: member.payloadDigest,
                  outcome:
                    kind === "abandoned"
                      ? { kind: "not-attempted", reason: "not-ready" }
                      : kind === "rejected"
                        ? {
                            kind: "rejected",
                            reason:
                              member.operationKind === "tcgplayer-tracking-writeback"
                                ? "invalid-tracking"
                                : "provider-rejected",
                          }
                        : { kind: "outcome-unknown", reason: "unprovable-response" },
                }
              : {
                  operationId: member.operationId,
                  attemptId: member.attemptId,
                  claimGeneration: member.claimGeneration,
                  desiredStateSequence: "desiredStateSequence" in member ? member.desiredStateSequence : 0,
                  outcome:
                    kind === "abandoned"
                      ? { kind, reason: "claimant-cancelled" }
                      : kind === "rejected"
                        ? { kind, code: "validation" }
                        : { kind },
                },
      ),
    };
  }
  // A paused staged unit leaves only through an executor-defined reconciliation, and only while the existing
  // transition can release its timing; an acked row never keeps unreleased timing.
  function reconciledTiming(reservation: OperationReservation): StagedImportTiming | undefined {
    if (!reservation.stagedImport || !executors.get(reservation.executorKey)?.reconcileAmbiguous) return undefined;
    // A worker can crash after a mutation request starts but before it records completion. The intent and
    // reconciliation evidence are durable, so the next worker may spend the one read directly; its read
    // helper waits a full floor interval for this unmeasured timing.
    if (
      reservation.stagedImport.state === "intent" &&
      reservation.stagedImport.requestIndex > 0 &&
      reservation.stagedReconciliation &&
      reservation.stagedReconciliation.read === "pending" &&
      reservation.stagedImport.epoch !== epoch &&
      !reservation.liveMoveReconciliation
    )
      return reservation.stagedImport;
    const released: StagedImportTiming = { ...reservation.stagedImport, state: "released" };
    try {
      assertStagedImportTimingTransition(reservation.stagedImport, released);
      return released;
    } catch {
      return undefined;
    }
  }
  function receiptFor(member: OperationAttempt, result: ExecutorResult): ExecutorResult {
    return { ...result, outcomes: result.outcomes.filter((outcome) => outcome.operationId === member.operationId) };
  }
  /** Whether a staged import may have changed the store and nothing has settled it: no new work is admitted until then. */
  const importUnconfirmed = (state: OperationJournal) =>
    state.reservations.some(
      (row) =>
        (row.stagedImport && row.stagedImport.state !== "released") ||
        ((row.stagedImport || executors.get(row.executorKey)?.providerRequests === "tcgplayer-staged-import") &&
          ["dispatched", "outcome-unknown"].includes(row.phase)),
    );
  async function admit(
    input: CoordinatorInput,
    claim: ClaimedOperationReservation<ClaimedSubjectOperation>,
    state: OperationJournal,
  ) {
    const operations = claim.operations.map((operation) => {
      if (operation.operationKind === "tcgplayer-live-export" && !capabilities.includes("tcgplayer-live-export"))
        refuse();
      if (
        (operation.operationKind === "tcgplayer-tracking-writeback" ||
          operation.operationKind === "tcgplayer-ship-without-tracking") &&
        !capabilities.includes(operation.operationKind)
      )
        refuse();
      return operation;
    });
    if (importUnconfirmed(state)) throw new StagedImportDispatchError("staged-import-outcome-unknown");
    const existingReservation = state.reservations.find((row) => row.reservationId === claim.reservationId);
    if (existingReservation) throw new OperationProtocolError("incomplete-authority");
    const executor = select(claim);
    const incomingIds = new Set(operations.map((operation) => operation.operationId));
    const previous = new Map(state.members.map((member) => [member.operationId, member]));
    const released = new Set<string>();
    // Inspect the entire claim before producing either store's replacement.
    for (const operation of operations) {
      const old = previous.get(operation.operationId);
      if (old?.state === "acked") {
        const prior = state.reservations.find((row) => row.reservationId === old.reservationId);
        if (!executor || !canRetryAbandoned(old, operation, prior)) refuse();
        released.add(old.operationId);
      }
      if (
        old &&
        !(released.has(old.operationId) && refreshedPullMembership(old, operation)) &&
        ((operation.operationKind === "tcgplayer-order-pull" && operation.payload.canary) ||
          old.payloadDigest !== operation.payloadDigest ||
          old.operationKind !== operation.operationKind ||
          ("desiredStateSequence" in old &&
            "desiredStateSequence" in operation &&
            old.desiredStateSequence !== operation.desiredStateSequence) ||
          canonicalJson(old.payload) !== canonicalJson(operation.payload))
      )
        refuse();
      if (
        old &&
        (operation.claimGeneration < old.claimGeneration ||
          (operation.claimGeneration === old.claimGeneration && operation.attemptId !== old.attemptId))
      )
        refuse();
      if (
        old?.operationKind === "tcgplayer-order-pull" &&
        old.dispatchedAt &&
        (operation.claimGeneration <= old.claimGeneration || operation.attemptId === old.attemptId)
      )
        refuse();
      // A later generation of a reported operation means no result settled it: its lease ran out, or the
      // report gave it back. The new attempt adopts what was already proven instead of repeating it.
      if (old?.state === "reported" && operation.claimGeneration <= old.claimGeneration)
        throw new OperationProtocolError("incomplete-authority");
    }
    const members = operations.map((operation): OperationAttempt => {
      const old = previous.get(operation.operationId);
      const fresh = released.has(operation.operationId) || (old?.state === "reported" && !old.dispatchedAt);
      const unproven =
        old?.state === "dispatched" ||
        old?.state === "outcome-unknown" ||
        (old?.state === "reported" && !fresh && !old.receipt);
      const base: OperationAttempt = {
        schemaVersion: 1,
        connectionId: input.connectionId,
        revision: old ? nextRevision(old.revision) : 0,
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        reservationId: claim.reservationId,
        leaseExpiresAt: claim.leaseExpiresAt,
        ...(operation.operationKind === "tcgplayer-order-pull"
          ? {
              operationKind: operation.operationKind,
              payload: operation.payload,
              scheduleGeneration: operation.scheduleGeneration,
              ...(old?.operationKind === "tcgplayer-order-pull" && old.handoff ? { handoff: old.handoff } : {}),
            }
          : operation.operationKind === "tcgplayer-live-export"
            ? {
                operationKind: operation.operationKind,
                payload: operation.payload,
                scheduleGeneration: operation.scheduleGeneration,
                // A same-operationId re-claim carries the retained handoff unchanged; only attempt identity rebinds.
                ...(old?.operationKind === "tcgplayer-live-export" && old.handoff ? { handoff: old.handoff } : {}),
              }
            : operation.operationKind === "tcgplayer-tracking-writeback"
              ? { operationKind: operation.operationKind, payload: operation.payload }
              : operation.operationKind === "tcgplayer-ship-without-tracking"
                ? { operationKind: operation.operationKind, payload: operation.payload }
                : {
                    operationKind: operation.operationKind,
                    payload: operation.payload,
                    desiredStateSequence: "desiredStateSequence" in operation ? operation.desiredStateSequence : 0,
                  }),
        payloadDigest: operation.payloadDigest,
        state: fresh
          ? "prepared"
          : unproven
            ? "outcome-unknown"
            : old?.state === "reported"
              ? "receipt-captured"
              : (old?.state ?? "prepared"),
        preparedAt: fresh ? instant() : (old?.preparedAt ?? instant()),
        ...(old?.dispatchedAt && !fresh ? { dispatchedAt: old.dispatchedAt } : {}),
        ...(unproven ? { unknownReason: "incomplete-rebind" } : {}),
      };
      // A retried abandonment starts a fresh attempt; its predecessor's receipt answered the old claim only.
      if (!old?.receipt || fresh) return base;
      const prior = old.receipt.outcomes.find((result) => result.operationId === operation.operationId);
      if (!prior) throw new OperationProtocolError("incomplete-authority");
      // A bound run cannot inherit its predecessor's settlement identity.
      if (old.receipt.runSettlement) return { ...base, state: "outcome-unknown", unknownReason: "incomplete-rebind" };
      return {
        ...base,
        receipt: {
          outcomes: [
            {
              ...prior,
              attemptId: operation.attemptId,
              claimGeneration: operation.claimGeneration,
              ...("desiredStateSequence" in operation ? { desiredStateSequence: operation.desiredStateSequence } : {}),
            },
          ],
        },
      };
    });
    const reservations: OperationReservation[] = [];
    for (const old of state.reservations) {
      const retained = old.memberOperationIds.filter((id) => !incomingIds.has(id));
      if (retained.length === old.memberOperationIds.length) reservations.push(old);
      else if (retained.length)
        reservations.push(
          revise(old, {
            memberOperationIds: retained,
            ...(old.reportEnvelope
              ? {
                  reportEnvelope: {
                    ...old.reportEnvelope,
                    outcomes: old.reportEnvelope.outcomes.filter((row) => !incomingIds.has(row.operationId)),
                  },
                }
              : {}),
          }),
        );
    }
    reservations.push({
      schemaVersion: 1,
      connectionId: input.connectionId,
      revision: 0,
      reservationId: claim.reservationId,
      executorKey: executor?.key ?? "unsupported",
      pairingId: claim.claimant.claimantId,
      reservedAt: claim.reservedAt,
      leaseExpiresAt: claim.leaseExpiresAt,
      memberOperationIds: members.map((member) => member.operationId).sort(),
      phase: members.every((member) => member.state === "prepared") ? "prepared" : "outcome-unknown",
    });
    return journal.change(input.connectionId, state, {
      members: [...state.members.filter((member) => !incomingIds.has(member.operationId)), ...members].sort((a, b) =>
        a.operationId < b.operationId ? -1 : 1,
      ),
      reservations: reservations.sort((a, b) => (a.reservationId < b.reservationId ? -1 : 1)),
    });
  }
  async function report(
    input: CoordinatorInput,
    state: OperationJournal,
    reservation: OperationReservation,
  ): Promise<CoordinatorResult> {
    if ((await authority(input)) === "absent") return { outcome: "unknown" };
    let signal: AbortSignal | undefined;
    if (reservation.reservationId.startsWith(canaryReservationPrefix)) {
      const timeout = Math.min(
        canaryAuthority.reportTimeoutMs,
        Date.parse(reservation.leaseExpiresAt) - ports.clock.now(),
      );
      if (timeout <= 0) return { outcome: "unknown" };
      signal = AbortSignal.timeout(timeout);
    }
    let response: Response;
    try {
      response = await request(input, "report", reservation.reportEnvelope!, signal);
    } catch {
      await write(input, state, revise(reservation, { lastRefusal: "transport" }), []);
      input.observe?.("result-not-confirmed");
      return { outcome: "unknown" };
    }
    if (!response.ok || (await response.text()) !== "{}" || signal?.aborted) {
      await write(
        input,
        state,
        revise(reservation, {
          lastRefusal: response.status === 401 || response.status === 403 ? "authorization" : "stale-fence",
        }),
        [],
      );
      // A refused pairing has its own words.
      if (response.status !== 401 && response.status !== 403) input.observe?.("result-not-confirmed");
      return {
        outcome:
          response.status === 401
            ? "invalid-credential"
            : response.status === 403
              ? "authorization-refused"
              : "unknown",
      };
    }
    const exact = unit(state, reservation);
    const time = serverTime(response);
    const serverAckedAt = time && Date.parse(time) >= Date.parse(reservation.reservedAt) ? time : undefined;
    await write(
      input,
      state,
      revise(reservation, { phase: "acked", ackedAt: instant(), ...(serverAckedAt ? { serverAckedAt } : {}) }),
      exact.members.map((member) => revise(member, { state: "acked" })),
    );
    input.observe?.(reportEvent(reservation.reportEnvelope!.outcomes) ?? "reported");
    return { outcome: "ok" };
  }
  async function envelope(
    input: CoordinatorInput,
    state: OperationJournal,
    reservation: OperationReservation,
    result: ExecutorResult,
  ) {
    const exact = unit(state, reservation);
    assertTotalResult(result, exact.members);
    const reportEnvelope: ConnectorReport = {
      reservationId: reservation.reservationId,
      ...result,
      outcomes: [...result.outcomes].sort((a, b) => (a.operationId < b.operationId ? -1 : 1)),
    };
    return write(
      input,
      state,
      revise(reservation, { phase: "reported", reportEnvelope, reportedAt: instant() }),
      exact.members.map((member) => revise(member, { state: "reported" })),
    );
  }
  async function process(
    input: CoordinatorInput,
    state: OperationJournal,
    reservation: OperationReservation,
  ): Promise<CoordinatorResult> {
    if (reservation.phase === "acked") return { outcome: "ok" };
    if (reservation.phase === "reported") return report(input, state, reservation);
    if (
      reservation.stagedImport &&
      (reservation.phase === "dispatched" || reservation.phase === "outcome-unknown") &&
      !reconciledTiming(reservation)
    )
      return { outcome: "unknown", refusal: "staged-import-outcome-unknown" };
    let exact = unit(state, reservation);
    const execution = (operationId: string, signal: AbortSignal) => {
      const current = () => {
        const member = state.members.find((row) => row.operationId === operationId);
        if (!member || member.operationKind !== "tcgplayer-order-pull") refuse();
        return member;
      };
      if (state.members.find((row) => row.operationId === operationId)?.operationKind !== "tcgplayer-order-pull")
        return undefined;
      return createOrderPullExecution({
        current,
        signal,
        provider: (endpoint, read, guard) => budget.run(input.connectionId, "orders", endpoint, signal, read, guard),
        // A fresh fenced claim may fund reconciliation, but never a second dispatch.
        ...(current().unknownReason === "incomplete-rebind" ? { recoveryReservedAt: reservation.reservedAt } : {}),
        recoverRead: async (endpoint, read) => {
          if (!(await budget.ready(input.connectionId, [endpoint]))) throw new RecoveryBudgetExpired("stale-fence");
          const complete = await beginDispatch(input, reservation, current());
          if (
            typeof complete !== "function" ||
            signal.aborted ||
            (await authority(input)) !== "paired-idle" ||
            ports.clock.now() >= Date.parse(reservation.leaseExpiresAt) ||
            canonicalJson(await journal.read(input.connectionId)) !== canonicalJson(state)
          )
            throw new OperationProtocolError("stale-fence");
          try {
            const result = await read();
            await complete(false);
            return result;
          } catch (error) {
            // Another browser worker can install a cooldown between the preflight
            // and the debit. No provider read left this worker in that case.
            if (!(error instanceof TcgplayerCoolingDown)) throw error;
            await complete(false);
            throw new RecoveryBudgetExpired("stale-fence");
          }
        },
        now: () => ports.clock.now(),
        postCanary: (bytes, postSignal) =>
          request(
            input,
            "ingest",
            { ...JSON.parse(bytes), canaryReservationId: reservation.reservationId },
            postSignal,
          ),
        fence: async () =>
          (await authority(input)) === "paired-idle" &&
          input.reason !== "unpair" &&
          canonicalJson(await journal.read(input.connectionId)) === canonicalJson(state),
        save: async (handoff) => {
          state = await write(input, state, revise(reservation, {}), [revise(current(), { handoff })]);
          reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
        },
      });
    };
    const liveExecution = (operationId: string, signal: AbortSignal) => {
      const current = () => {
        const member = state.members.find((row) => row.operationId === operationId);
        if (!member || member.operationKind !== "tcgplayer-live-export") refuse();
        return member;
      };
      if (state.members.find((row) => row.operationId === operationId)?.operationKind !== "tcgplayer-live-export")
        return undefined;
      return createLiveExportExecution({
        current,
        signal,
        download: (read, guard) =>
          budget.run(input.connectionId, "readback", "export", signal, (send) => send(read()), guard),
        now: () => ports.clock.now(),
        fence: async () =>
          (await authority(input)) === "paired-idle" &&
          input.reason !== "unpair" &&
          canonicalJson(await journal.read(input.connectionId)) === canonicalJson(state),
        save: async (handoff) => {
          state = await write(input, state, revise(reservation, {}), [revise(current(), { handoff })]);
          reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
        },
        post: (body, postSignal) => request(input, "ingest", body, postSignal),
      });
    };
    const trackingExecution = (operationId: string, signal: AbortSignal): TrackingWriteBackExecution | undefined => {
      const current = () => {
        const member = state.members.find((row) => row.operationId === operationId);
        if (
          !member ||
          (member.operationKind !== "tcgplayer-tracking-writeback" &&
            member.operationKind !== "tcgplayer-ship-without-tracking")
        )
          refuse();
        return member;
      };
      if (
        !["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"].includes(
          state.members.find((row) => row.operationId === operationId)?.operationKind ?? "",
        )
      )
        return undefined;
      const bound = current();
      const fence = async () =>
        (await authority(input)) === "paired-idle" &&
        input.reason !== "unpair" &&
        ports.clock.now() < Date.parse(reservation.leaseExpiresAt) &&
        canonicalJson(await journal.read(input.connectionId)) === canonicalJson(state) &&
        current().connectionId === input.connectionId &&
        current().attemptId === bound.attemptId &&
        current().claimGeneration === bound.claimGeneration &&
        current().payloadDigest === bound.payloadDigest;
      const run = (request: () => Request) =>
        budget.run(
          input.connectionId,
          "orders",
          "detail",
          signal,
          (send) => send(request()),
          async () => {
            if (!(await fence())) throw new OperationProtocolError("stale-fence");
          },
        );
      const seller = (request: () => Request) =>
        budget.run(
          input.connectionId,
          "orders",
          "session",
          signal,
          (send) => send(request()),
          async () => {
            if (!(await fence())) throw new OperationProtocolError("stale-fence");
          },
        );
      const message = (request: () => Request) =>
        budget.run(
          input.connectionId,
          "orders",
          "message",
          signal,
          (send) => send(request()),
          async () => {
            if (!(await fence())) throw new OperationProtocolError("stale-fence");
          },
        );
      return { detail: run, write: run, seller, message };
    };
    const executor = executors.get(reservation.executorKey);
    /**
     * Whether this seller is the one signed in to TCGplayer, for a staged executor's bracket. The identity read
     * takes its slot from the shared provider budget like every other seller read. Signed out, or signed in as
     * someone else, is recorded for the seller's sign-in recovery. Issue: https://github.com/chase-sets/chase-sets/issues/12625
     */
    const stagedSellerCheck = async (seller: string, signal: AbortSignal): Promise<StagedSellerCheck> => {
      const reader = executor?.stagedBasis;
      if (!reader) return "unavailable";
      const identity = await readStagedSellerIdentity({
        url: reader.identityUrl,
        connectionId: input.connectionId,
        signal,
        request: (req) =>
          budget.run(
            input.connectionId,
            "readback",
            "session",
            req.signal,
            (send) => send(req),
            async () => {
              if (
                input.reason === "unpair" ||
                (await authority(input)) !== "paired-idle" ||
                canonicalJson(await journal.read(input.connectionId)) !== canonicalJson(state) ||
                req.signal.aborted
              )
                throw new OperationProtocolError("stale-fence");
            },
          ),
      });
      if (identity.kind === "unavailable") return "unavailable";
      const same = identity.kind === "seller" && identity.seller === seller;
      if (!same) await sellerSignIn(input).observe(false, reservation.reservedAt);
      return same ? "same" : "other";
    };
    const stagedSameSeller = async (seller: string, signal: AbortSignal): Promise<boolean> =>
      (await stagedSellerCheck(seller, signal)) === "same";
    if (
      executor?.providerRequests === "tcgplayer-staged-import" &&
      exact.members.some((member) => member.state === "dispatched" || member.state === "outcome-unknown") &&
      !reconciledTiming(reservation)
    )
      return { outcome: "unknown", refusal: "staged-import-outcome-unknown" };
    if (executor?.unit !== "reservation" && ports.clock.now() >= Date.parse(reservation.leaseExpiresAt))
      return { outcome: "unknown" };
    if (exact.members.some((member) => member.state === "dispatched")) {
      state = await write(
        input,
        state,
        revise(reservation, { phase: "outcome-unknown" }),
        exact.members
          .filter((member) => member.state === "dispatched")
          .map((member) => revise(member, { state: "outcome-unknown", unknownReason: "interrupted" })),
      );
      reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
      exact = unit(state, reservation);
    }
    if (exact.members.some((member) => member.state === "outcome-unknown")) {
      if ((await authority(input)) === "absent") return { outcome: "unknown" };
      const recoverySignal = AbortSignal.timeout(executor?.dispatchDeadlineMs ?? 1000);
      const recovery = execution(exact.members[0]!.operationId, recoverySignal);
      const liveRecovery = liveExecution(exact.members[0]!.operationId, recoverySignal);
      if ((recovery || liveRecovery) && ((await authority(input)) !== "paired-idle" || input.reason === "unpair"))
        return { outcome: "unknown" };
      // Paused or revoked work never reconciles a staged import; its one read waits for paired authority.
      const staged = executor?.providerRequests === "tcgplayer-staged-import";
      if (staged && ((await authority(input)) !== "paired-idle" || input.reason === "unpair"))
        return { outcome: "unknown" };
      const stagedRecovery =
        staged && executor.reconcileAmbiguous
          ? createStagedImportReconciliationRead({
              unit: exact,
              epoch,
              platformOrigin: origin.origin,
              providerOrigin: executor.providerOrigin,
              accessToken: input.accessToken,
              signal: recoverySignal,
              request: ports.request,
              provider: (signal, prepare, send) =>
                budget.run(input.connectionId, "readback", "publication", signal, send, prepare),
              monotonic: () => ports.clock.monotonic?.() ?? performance.now(),
              wait,
              current: () => state,
              fence: async () =>
                input.reason !== "unpair" &&
                (await authority(input)) === "paired-idle" &&
                canonicalJson(await journal.read(input.connectionId)) === canonicalJson(state),
              save: async (
                timing: StagedImportTiming,
                reconciliation?: StagedImportReconciliation,
                liveMove?: StagedImportLiveMoveReconciliation,
              ) => {
                state = await write(
                  input,
                  state,
                  revise(reservation, {
                    stagedImport: timing,
                    ...(reconciliation ? { stagedReconciliation: reconciliation } : {}),
                    ...(liveMove ? { liveMoveReconciliation: liveMove } : {}),
                  }),
                  [],
                );
                reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
              },
              sameSeller: stagedSameSeller,
            })
          : null;
      let reconciled: ExecutorResult | null | undefined;
      try {
        reconciled = await executor?.reconcileAmbiguous?.(exact, recovery, liveRecovery, stagedRecovery ?? undefined);
      } catch (error) {
        if (
          !(error instanceof RecoveryBudgetExpired) ||
          (await authority(input)) !== "paired-idle" ||
          input.reason === "unpair"
        )
          throw error;
        // No dispatch protocol header: renew liveness without taking work or
        // extending the exhausted generation's provider budget.
        const heartbeat = await request(input, "heartbeat", {});
        if (!heartbeat.ok) {
          if (heartbeat.status !== 401 && heartbeat.status !== 403) input.observe?.("chase-sets-unavailable");
          return {
            outcome:
              heartbeat.status === 401
                ? "invalid-credential"
                : heartbeat.status === 403
                  ? "authorization-refused"
                  : "unknown",
            waitingForWindow: true,
          };
        }
        const body = record(await heartbeat.json(), ["reservation", "pollWindowSeconds"]);
        if (body.reservation !== null) refuse();
        return { outcome: "ok", waitingForWindow: true, pollWindowSeconds: pollSeconds(body.pollWindowSeconds) };
      }
      exact = unit(state, reservation);
      if (!reconciled) {
        if (executor?.unit !== "operation") return { outcome: "unknown" };
        const result: ExecutorResult = {
          outcomes: exact.members.map(
            (member) =>
              member.receipt?.outcomes.find((item) => item.operationId === member.operationId) ??
              outcome([member], member.state === "prepared" ? "abandoned" : "outcome-unknown").outcomes[0],
          ),
        };
        state = await envelope(input, state, reservation, result);
        return report(input, state, state.reservations.find((row) => row.reservationId === reservation.reservationId)!);
      }
      const result = parseExecutorResult(reconciled);
      assertTotalResult(result, exact.members);
      if (executor?.unit === "reservation" && !result.runSettlement) refuse();
      state = await write(
        input,
        state,
        revise(reservation, {
          phase: "receipt-captured",
          ...(reservation.stagedImport ? { stagedImport: reconciledTiming(reservation) } : {}),
        }),
        exact.members.map((member) =>
          revise(member, { state: "receipt-captured", receipt: receiptFor(member, result) }),
        ),
      );
      reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
      exact = unit(state, reservation);
    }
    if (exact.members.every((member) => member.state === "receipt-captured")) {
      const results = exact.members.map((member) => member.receipt!);
      const settlements = results.map((result) => result.runSettlement).filter((value) => value !== undefined);
      if (settlements.some((value) => canonicalJson(value) !== canonicalJson(settlements[0]))) refuse();
      const result: ExecutorResult = {
        outcomes: exact.members.map(
          (member) => member.receipt!.outcomes.find((outcome) => outcome.operationId === member.operationId)!,
        ),
        ...(settlements[0] ? { runSettlement: settlements[0] } : {}),
      };
      const runless = runlessStagedReceipt(executor, result);
      if (executor?.unit === "reservation" && !result.runSettlement && !runless) refuse();
      state = await envelope(input, state, reservation, result);
      const reported = await report(
        input,
        state,
        state.reservations.find((row) => row.reservationId === reservation.reservationId)!,
      );
      if (runless === "hold") return { ...reported, stagedHold: runlessStagedHold(result) };
      // A staged bracket or Live move the reconciliation read could not prove stays unknown, with one seller exception.
      return executor?.providerRequests === "tcgplayer-staged-import" &&
        (result.runSettlement?.stagedReadback?.kind === "outcome-unknown" ||
          result.runSettlement?.liveReadback?.kind === "outcome-unknown")
        ? { ...reported, stagedHold: stagedUnconfirmed(result.outcomes.length) }
        : reported;
    }
    if (!executor) {
      state = await envelope(input, state, reservation, {
        outcomes: exact.members.map(
          (member) => member.receipt?.outcomes[0] ?? outcome([member], "abandoned").outcomes[0],
        ),
      });
      await report(input, state, state.reservations.find((row) => row.reservationId === reservation.reservationId)!);
      return { outcome: "unsupported-operation" };
    }
    if (
      (await authority(input)) !== "paired-idle" ||
      input.reason === "unpair" ||
      ports.clock.now() + executor.dispatchDeadlineMs + 30000 >= Date.parse(reservation.leaseExpiresAt)
    ) {
      if (exact.members.some((member) => !["prepared", "receipt-captured"].includes(member.state)))
        return { outcome: "unknown" };
      const settlements = exact.members.flatMap((member) =>
        member.receipt?.runSettlement ? [member.receipt.runSettlement] : [],
      );
      if (
        (executor.unit === "reservation" && !settlements.length) ||
        settlements.some((value) => canonicalJson(value) !== canonicalJson(settlements[0]))
      )
        return { outcome: "unknown" };
      const result: ExecutorResult = {
        outcomes: exact.members.flatMap((member) =>
          member.state === "prepared"
            ? outcome([member], "abandoned").outcomes
            : member.receipt!.outcomes.filter((item) => item.operationId === member.operationId),
        ),
        ...(settlements[0] ? { runSettlement: settlements[0] } : {}),
      };
      try {
        assertTotalResult(result, exact.members);
      } catch {
        return { outcome: "unknown" };
      }
      state = await envelope(input, state, reservation, result);
      return report(input, state, state.reservations.find((row) => row.reservationId === reservation.reservationId)!);
    }
    const preparedMembers = exact.members.filter((member) => member.state === "prepared");
    if (
      preparedMembers.some((member) => member.operationKind === "tcgplayer-live-export") &&
      !(await budget.ready(input.connectionId, ["export"]))
    )
      return { outcome: "ok", waitingForWindow: true };
    if (
      preparedMembers.some(
        (member) =>
          member.operationKind === "tcgplayer-order-pull" &&
          (!orderPullFitsLease({
            budgetMs: member.payload.bounds.budgetMs,
            at: instant(),
            leaseExpiresAt: member.leaseExpiresAt,
          }) ||
            !orderPullProviderReady(member.payload, instant()) ||
            member.payload.bounds.budgetMs > executor.dispatchDeadlineMs),
      )
    )
      return { outcome: "unknown" };
    if (executor.unit === "reservation" && preparedMembers.length !== exact.members.length)
      return { outcome: "unknown" };
    const stagedPorts = {
      unit: { reservation, members: preparedMembers },
      platformOrigin: origin.origin,
      accessToken: input.accessToken,
      request: (req: Request) =>
        new URL(req.url).origin === origin.origin
          ? ports.request(req)
          : budget.run(
              input.connectionId,
              "readback",
              // The seller identity read has its own host and lane; every other request is the Staged export.
              req.url === executor.stagedBasis?.identityUrl ? "session" : "publication",
              req.signal,
              (send) => send(req),
              async () => {
                if (!(await stagedPorts.fence()) || req.signal.aborted) throw new OperationProtocolError("stale-fence");
              },
            ),
      monotonic: () => ports.clock.monotonic?.() ?? performance.now(),
      wait,
      fence: async () =>
        input.reason !== "unpair" &&
        (await authority(input)) === "paired-idle" &&
        canonicalJson(await journal.read(input.connectionId)) === canonicalJson(state),
    };
    let run: StagedBasisRun | undefined;
    if (
      executor.providerRequests &&
      !(await budget.ready(input.connectionId, ["publication", ...(executor.stagedBasis ? ["session"] : [])]))
    )
      return { outcome: "ok", waitingForWindow: true };
    let completeBasis: ((uncertain: boolean) => Promise<void>) | undefined;
    if (executor.stagedBasis) {
      if (reservation.stagedImport && !unstartedStagedAdmission(reservation, preparedMembers))
        return { outcome: "unknown" };
      const window = await beginDispatch(input, reservation, preparedMembers[0]!);
      if (typeof window !== "function") return window;
      completeBasis = window;
      const basis = await prepareStagedBasis({
        ...stagedPorts,
        reader: executor.stagedBasis,
        // The readback runs under this reservation, so its server-issued time stamps the observation.
        signedIn: (value) => observeSignIn(input, value, reservation.reservedAt),
        remainingMs: () =>
          Date.parse(reservation.leaseExpiresAt) - ports.clock.now() - executor.dispatchDeadlineMs - 30_000,
        signal: AbortSignal.timeout(executor.dispatchDeadlineMs),
      });
      if (basis.kind !== "composed") {
        await completeBasis(false);
        if (basis.kind === "empty" || reservation.stagedImport) return { outcome: "unknown" };
        // No run has been bound and no mutation was attempted. Return the entire
        // reservation, delaying only affected listings before a fresh claim.
        const affected = new Set(basis.operationIds ?? reservation.memberOperationIds);
        const outcomes = outcome(preparedMembers, "abandoned").outcomes.map((item) =>
          !("operationKind" in item) && affected.has(item.operationId)
            ? {
                ...item,
                outcome: {
                  kind: "abandoned",
                  reason: `staged-${basis.memberReasons?.get(item.operationId) ?? basis.reason}`,
                } as const,
              }
            : item,
        );
        state = await envelope(input, state, reservation, { outcomes });
        const reported = await report(
          input,
          state,
          state.reservations.find((row) => row.reservationId === reservation.reservationId)!,
        );
        const count = basis.memberReasons
          ? [...basis.memberReasons.values()].filter((reason) => reason === basis.reason).length
          : affected.size;
        return { ...reported, stagedHold: stagedHold(basis.reason, count) };
      }
      run = basis.run;
    }
    let prepared: Awaited<ReturnType<ConnectorExecutor["prepare"]>>;
    try {
      prepared = run ? await executor.prepare(stagedPorts.unit, run) : await executor.prepare(stagedPorts.unit);
    } catch (error) {
      // A record this version refuses, or a removal that failed, pauses the connector as before.
      if (error instanceof OperationProtocolError || error instanceof RetentionError || reservation.stagedImport)
        throw error;
      // Nothing was sent for it, so it goes back at once instead of holding its lease until it runs out.
      await completeBasis?.(false);
      handedBack.set(
        input,
        new Set([...(handedBack.get(input) ?? []), ...preparedMembers.map((member) => member.operationKind)]),
      );
      state = await envelope(input, state, reservation, {
        outcomes: [
          ...outcome(preparedMembers, "abandoned").outcomes,
          ...exact.members
            .filter((member) => member.state === "receipt-captured")
            .map((member) => member.receipt!.outcomes[0]),
        ],
      });
      const reported = await report(
        input,
        state,
        state.reservations.find((row) => row.reservationId === reservation.reservationId)!,
      );
      input.observe?.("work-not-started");
      return reported;
    }
    if (!prepared.ready) {
      await completeBasis?.(false);
      const result = parseExecutorResult(prepared.result);
      assertTotalResult(result, preparedMembers);
      // A staged import refused before its timing was admitted holds every member without a run.
      const held =
        executor.providerRequests === "tcgplayer-staged-import" &&
        !reservation.stagedImport &&
        runlessStagedResult(result) === "hold";
      if (
        (!held &&
          result.outcomes.some((outcome) => {
            const ordinaryValidation =
              !("operationKind" in outcome) &&
              outcome.outcome.kind === "rejected" &&
              "code" in outcome.outcome &&
              outcome.outcome.code === "validation";
            const pullUnknown =
              "operationKind" in outcome &&
              outcome.operationKind === "tcgplayer-order-pull" &&
              outcome.outcome.kind === "order-pull-unknown";
            const liveUnknown =
              "operationKind" in outcome &&
              outcome.operationKind === "tcgplayer-live-export" &&
              outcome.outcome.kind === "live-export-unknown" &&
              outcome.outcome.reason === "authority-unavailable";
            const trackingDisposition =
              "operationKind" in outcome &&
              (outcome.operationKind === "tcgplayer-tracking-writeback" ||
                outcome.operationKind === "tcgplayer-ship-without-tracking") &&
              (outcome.outcome.kind === "rejected" ||
                outcome.outcome.kind === "outcome-unknown" ||
                outcome.outcome.kind === "not-attempted");
            return !ordinaryValidation && !pullUnknown && !liveUnknown && !trackingDisposition;
          })) ||
        (!held && executor.unit === "reservation" && !result.runSettlement)
      )
        refuse();
      state = await envelope(input, state, reservation, {
        ...result,
        outcomes: [
          ...result.outcomes,
          ...exact.members
            .filter((member) => member.state === "receipt-captured")
            .map((member) => member.receipt!.outcomes[0]),
        ],
      });
      const reported = await report(
        input,
        state,
        state.reservations.find((row) => row.reservationId === reservation.reservationId)!,
      );
      return held ? { ...reported, stagedHold: runlessStagedHold(result) } : reported;
    }
    if (
      run &&
      (prepared.stagedImport?.batchDigest !== run.batchDigest ||
        prepared.stagedImport.composedRows !== run.composedRows.length)
    )
      refuse();
    const groups =
      executor.unit === "reservation"
        ? [exact.members]
        : exact.members.filter((member) => member.state === "prepared").map((member) => [member]);
    const stagedImport =
      executor.providerRequests === "tcgplayer-staged-import"
        ? await prepareStagedImportDispatch({
            ...stagedPorts,
            request: platformRequest,
            provider: (signal, prepare, send) =>
              budget.run(input.connectionId, "readback", "publication", signal, send, prepare),
            providerOrigin: executor.providerOrigin,
            preparation: prepared.stagedImport,
            dispatchDeadlineMs: executor.dispatchDeadlineMs,
            epoch,
            freshBasis: !!run,
            current: () => state,
            save: async (timing) => {
              state = await write(input, state, revise(reservation, { stagedImport: timing }), []);
              reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
            },
            remember: async (reconciliation) => {
              state = await write(input, state, revise(reservation, { stagedReconciliation: reconciliation }), []);
              reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
            },
            rememberMove: async (reconciliation) => {
              state = await write(input, state, revise(reservation, { liveMoveReconciliation: reconciliation }), []);
              reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
            },
          })
        : undefined;
    for (const members of groups) {
      if ((await authority(input)) !== "paired-idle") return { outcome: "unknown" };
      const complete =
        completeBasis ??
        (executor.readyToShipCanary ? undefined : await beginDispatch(input, reservation, members[0]!));
      if (complete && typeof complete !== "function") return complete;
      if (
        (await authority(input)) !== "paired-idle" ||
        ports.clock.now() + executor.dispatchDeadlineMs + 30000 >= Date.parse(reservation.leaseExpiresAt)
      )
        return { outcome: "unknown" };
      state = await write(
        input,
        state,
        revise(reservation, { phase: "dispatched" }),
        members.map((member) => revise(member, { state: "dispatched", dispatchedAt: instant() })),
      );
      reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
      let dispatched = unit(state, reservation).members.filter((member) =>
        members.some((original) => original.operationId === member.operationId),
      );
      if ((await authority(input)) !== "paired-idle") return { outcome: "unknown" };
      const signal = AbortSignal.timeout(executor.dispatchDeadlineMs);
      let result: ExecutorResult;
      try {
        result = parseExecutorResult(
          await Promise.race([
            executor.dispatchOnce(
              { reservation, members: dispatched },
              signal,
              execution(dispatched[0]!.operationId, signal),
              stagedImport
                ? {
                    send: (requestId, request) => stagedImport.send(requestId, request, signal),
                    bind: (stagedRun, seller) => stagedImport.bind(stagedRun, seller, signal),
                    sellerCheck: (seller) => stagedSellerCheck(seller, signal).catch(() => "unavailable" as const),
                    remember: (reconciliation) => stagedImport.remember(reconciliation, signal),
                    rememberMove: (reconciliation) => stagedImport.rememberMove(reconciliation, signal),
                    admitMove: (admission) => stagedImport.admitMove(admission, signal),
                  }
                : undefined,
              liveExecution(dispatched[0]!.operationId, signal),
              trackingExecution(dispatched[0]!.operationId, signal),
            ),
            new Promise<never>((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(new OperationProtocolError("incomplete-authority")), {
                once: true,
              }),
            ),
          ]),
        );
        dispatched = unit(state, reservation).members.filter((member) =>
          members.some((original) => original.operationId === member.operationId),
        );
        if (wiringError) throw wiringError;
        assertTotalResult(result, dispatched);
        // A staged import may bind no run only when nothing was written: a hold after qualified reads
        // alone, or a release when the coordinator's own basis composed nothing. The send handle proves it.
        const runless = stagedImport ? runlessStagedResult(result) : null;
        if (
          runless === "released" &&
          (!run ||
            run.composedRows.length !== 0 ||
            run.members.some((member) => member.csvRow) ||
            prepared.stagedImport?.composedRows !== 0)
        )
          refuse();
        if (executor.unit === "reservation" && !result.runSettlement && !runless) refuse();
        // A bound run settles only as itself; a run-less result after a bind would orphan it.
        const boundRunId = stagedImport?.boundRunId() ?? null;
        if (boundRunId !== null && (runless || result.runSettlement?.runId !== boundRunId)) refuse();
        if (signal.aborted) throw new OperationProtocolError("incomplete-authority");
        const settlement = result.runSettlement;
        if (
          stagedImport &&
          (runless ||
            (settlement?.fromState === "claimed" &&
              settlement.toState === "validation-rejected" &&
              settlement.uploadAttemptedAt === null))
        )
          await stagedImport.refuseBeforeMutation();
        else await stagedImport?.finish();
      } catch (error) {
        dispatched = unit(state, reservation).members.filter((member) =>
          members.some((original) => original.operationId === member.operationId),
        );
        await write(
          input,
          state,
          revise(reservation, { phase: "outcome-unknown" }),
          dispatched.map((member) =>
            revise(member, { state: "outcome-unknown", unknownReason: "unprovable-response" }),
          ),
        );
        // An export or an order pull only reads, so it left no change to confirm.
        const reads = dispatched.every(
          (member) =>
            member.operationKind === "tcgplayer-live-export" || member.operationKind === "tcgplayer-order-pull",
        );
        input.observe?.(!reads ? "change-not-confirmed" : isUnanswered(error) ? "result-not-confirmed" : "read-failed");
        // The journaled handoff stays recoverable; the connector must still pause for the failed cleanup.
        return {
          outcome: error instanceof RetentionError && error.code === "cleanup-failed" ? "cleanup-failed" : "unknown",
        };
      }
      state = await write(
        input,
        state,
        revise(reservation, { phase: "receipt-captured" }),
        dispatched.map((member) => revise(member, { state: "receipt-captured", receipt: receiptFor(member, result) })),
      );
      await complete?.(result.outcomes.some(({ outcome }) => outcome.kind.endsWith("unknown")));
      reservation = state.reservations.find((row) => row.reservationId === reservation.reservationId)!;
    }
    return process(input, state, reservation);
  }
  async function sweepAcknowledged(connectionId: string, time: string, state: OperationJournal) {
    const now = Date.parse(time);
    await journal.expireReceipts(connectionId, now);
    const expired = new Set<string>();
    let anchored = false;
    const reservations = state.reservations.flatMap((row) => {
      if (row.phase !== "acked" || row.reservationId.startsWith(canaryReservationPrefix)) return [row];
      if (now < Date.parse(row.reservedAt)) return [row];
      if (!row.serverAckedAt) {
        // A pre-upgrade or headerless ack has no trusted timestamp. Start a full
        // retention period at the first successful heartbeat that observes it.
        anchored = true;
        return [revise(row, { serverAckedAt: time })];
      }
      if (expired.size >= 32 || now < Date.parse(row.serverAckedAt) + 86_400_000) return [row];
      expired.add(row.reservationId);
      return [];
    });
    if (!anchored && !expired.size) return state;
    return journal.change(connectionId, state, {
      members: state.members.filter((row) => !expired.has(row.reservationId)),
      reservations,
    });
  }
  const membersOf = (state: OperationJournal, row: OperationReservation) =>
    state.members.filter((member) => member.reservationId === row.reservationId);
  /** Past its lease by the server's clock, which alone decides it: a browser clock can run ahead. */
  const lapsed = (row: OperationReservation, at: number) =>
    row.phase !== "acked" &&
    !row.reservationId.startsWith(canaryReservationPrefix) &&
    at >= Date.parse(row.leaseExpiresAt);
  /**
   * A read that already ran keeps its file and answer for the same operation, which the server offers again.
   * It changed nothing at TCGplayer, so it holds back no other work while it waits.
   */
  const reusableRead = (state: OperationJournal, row: OperationReservation) =>
    membersOf(state, row).every(
      (member) =>
        member.dispatchedAt !== undefined &&
        (member.operationKind === "tcgplayer-live-export" || member.operationKind === "tcgplayer-order-pull"),
    );
  const unfinished = (state: OperationJournal) =>
    state.reservations.some(
      (row) => row.phase !== "acked" && !(platformClock && lapsed(row, serverNow()) && reusableRead(state, row)),
    );
  /**
   * Lets go of reservations the server has already settled itself. Until its clock passes the lease an
   * unconfirmed upload stays and blocks. After that the server reads the store again before it sends those
   * listings, so the old record is never replayed: one that may have changed the provider leaves a receipt
   * that refuses its operations. A staged import journals its evidence before its first write, so without
   * that evidence nothing was written. Issue: https://github.com/chase-sets/chase-sets/issues/13499
   */
  async function retireLapsed(
    connectionId: string,
    at: number,
    state: OperationJournal,
    offered: readonly ClaimedSubjectOperation[] = [],
  ) {
    const unspent = new Set<string>();
    const spent = new Set<string>();
    for (const row of state.reservations) {
      if (!lapsed(row, at)) continue;
      // The server still takes a late run settlement until it settles the run itself, so a lost post is retried.
      if (row.reportEnvelope?.runSettlement && row.lastRefusal === "transport") continue;
      const executor = executors.get(row.executorKey);
      const members = membersOf(state, row);
      const again = offered.filter((operation) => row.memberOperationIds.includes(operation.operationId));
      if (reusableRead(state, row)) {
        // The file is kept for a day, and an answer fits only the exact work it was read for.
        const changed = again.some((operation) => operation.payloadDigest !== members[0]!.payloadDigest);
        if (changed || at >= Date.parse(row.leaseExpiresAt) + rawExportLifetime) unspent.add(row.reservationId);
        continue;
      }
      // The new claim adopts whatever its own operations already proved; a staged import never carries over.
      if (again.length && !row.stagedImport && executor?.providerRequests !== "tcgplayer-staged-import") continue;
      const sent =
        members.some((member) => member.dispatchedAt !== undefined) &&
        !(executor?.stagedBasis && !row.stagedReconciliation);
      (sent ? spent : unspent).add(row.reservationId);
    }
    if (!unspent.size && !spent.size) return state;
    return journal.retire(connectionId, state, { serverTime: at, unspent, spent });
  }
  async function coordinate(input: CoordinatorInput): Promise<CoordinatorResult> {
    try {
      identifier(input.connectionId);
      if (!input.accessToken) return { outcome: "unknown" };
      const currentAuthority = await authority(input);
      if (currentAuthority === "absent") return { outcome: "unknown" };
      sellerSignIn(input);
      if (currentAuthority === "paired-idle") await budget.activate(input.connectionId);
      let state = await journal.read(input.connectionId);
      for (const member of state.members)
        if (
          (await browserPayloadDigest(member.payload)) !== member.payloadDigest ||
          (member.operationKind === "tcgplayer-order-pull" &&
            (await browserCheckpointDigest(member.payload)) !== member.payload.checkpointDigest)
        )
          refuse();
      const expired = state.reservations
        .filter(
          (row) =>
            (row.reservationId.startsWith(canaryReservationPrefix) &&
              (row.phase === "acked" || ports.clock.now() >= Date.parse(row.leaseExpiresAt))) ||
            (ports.clock.now() >= Date.parse(row.leaseExpiresAt) && unstartedStagedAdmission(row, state.members)),
        )
        .slice(0, 32);
      if (expired.length) {
        const ids = new Set(expired.map((row) => row.reservationId));
        state = await journal.change(input.connectionId, state, {
          members: state.members.filter((row) => !ids.has(row.reservationId)),
          reservations: state.reservations.filter((row) => !ids.has(row.reservationId)),
        });
      }
      const processed = new Set<string>();
      // Without this a day's order updates would go out one per wake. An acked update is not processed again,
      // so each one sent brings at most one early turn, whatever the next work is waiting for.
      const waiting = async (result: CoordinatorResult): Promise<CoordinatorResult> => {
        if (!result.waitingForWindow || result.outcome !== "ok") return result;
        const sent = (await journal.read(input.connectionId)).reservations.some(
          (row) =>
            processed.has(row.reservationId) &&
            row.phase === "acked" &&
            row.reportEnvelope?.outcomes.some(
              (item) =>
                "operationKind" in item &&
                (item.operationKind === "tcgplayer-tracking-writeback" ||
                  item.operationKind === "tcgplayer-ship-without-tracking") &&
                item.outcome.kind === "applied",
            ),
        );
        // A little longer than the pause, so asking again is never a moment too early.
        return sent ? { ...result, resumeAfterMs: writePauseMs + 500 } : result;
      };
      for (const pending of state.reservations.filter((row) => row.phase !== "acked")) {
        state = await journal.read(input.connectionId);
        const reservation = state.reservations.find((row) => row.reservationId === pending.reservationId);
        if (!reservation) return { outcome: "unknown" };
        processed.add(reservation.reservationId);
        const result = await process(input, state, reservation);
        if (result.waitingForWindow || result.stagedHold) return waiting(result);
        if (result.outcome !== "ok" && result.outcome !== "unknown") return result;
      }
      let pollWindowSeconds: number | undefined;
      let inventoryClear: true | undefined;
      let needsHistoryAccess: boolean | undefined;
      let restoredHold: StagedHold | undefined;
      let readAgain: true | undefined;
      let offerReads = true;
      let importHolds = false;
      const seen = new Set<string>();
      for (let count = 0; count < 8; count++) {
        if (input.reason === "unpair" || (await authority(input)) !== "paired-idle") break;
        state = await journal.read(input.connectionId);
        if (state.members.length >= 64) {
          const archive = state.reservations.filter(
            (row) =>
              row.phase === "acked" &&
              row.serverAckedAt &&
              !row.reservationId.startsWith(canaryReservationPrefix) &&
              // A later generation may rebind an abandonment that never reached dispatch.
              !row.reportEnvelope?.outcomes.some(({ outcome }) =>
                ["abandoned", "not-attempted"].includes(outcome.kind),
              ) &&
              (!row.stagedImport || row.stagedImport.state === "released"),
          );
          if (archive.length)
            state = await journal.archive(input.connectionId, state, new Set(archive.map((row) => row.reservationId)));
        }
        // Work claimed now could not start, and its lease would run out unused: an order update never sent
        // would be settled as if it might have been.
        const unconfirmed = importUnconfirmed(state);
        const available = unconfirmed ? 0 : await journal.capacity(input.connectionId);
        // An order update that had to wait gives the rest of this pass to other work.
        const updateWaits = state.reservations.some(
          (row) =>
            processed.has(row.reservationId) &&
            row.reportEnvelope?.outcomes.some(({ outcome }) => outcome.kind === "not-attempted"),
        );
        // Work just handed back would be offered again at once. It waits for the next wake, and other work goes on.
        const spent = handedBack.get(input);
        const wanted = capabilities.filter(
          (kind) =>
            !spent?.has(kind) &&
            !(updateWaits && (kind === "tcgplayer-tracking-writeback" || kind === "tcgplayer-ship-without-tracking")),
        );
        if ((await authority(input)) !== "paired-idle") break;
        const held = unfinished(state);
        const idle = available > 0 && offerReads && !held;
        const access = idle ? await ports.historyAccess?.() : undefined;
        // A history lease also holds the provider window. Don't take it when
        // we can't read: a local cooldown is not a missing or failed order.
        const history =
          access === "granted" && !(await budget.ready(input.connectionId, ["session", "search", "detail"]))
            ? undefined
            : access;
        const skuAccess = idle ? await ports.skuAccess?.() : undefined;
        // Nor lease SKUs while product reads cool down: they would only come back unanswered.
        const skuReads =
          skuAccess === "granted" && !(await budget.ready(input.connectionId, ["product"])) ? undefined : skuAccess;
        // Likewise, don't claim a market request while its endpoints are cooling down.
        const marketAccess = idle ? await ports.marketEvidenceAccess?.() : undefined;
        // After TCGplayer turned one read away, no price is asked for until a day has passed.
        const marketStopped = marketAccess === "granted" && (await budget.marketStopped());
        if (marketAccess === "granted") input.observe?.(marketStopped ? "market-refused" : "market-open");
        const marketEvidence =
          marketStopped ||
          (marketAccess === "granted" && !(await budget.ready(input.connectionId, ["session", "sales", "listings"])))
            ? undefined
            : marketAccess;
        const buyerMessages = idle ? await ports.buyerMessagesAccess?.() : undefined;
        const claimStarted = mark();
        // Every ordinary work claim (never a provider-window claim) carries the latest observation.
        const response = await request(
          input,
          "claim",
          {
            ...(history ? { history } : {}),
            ...(history === "granted" ? { newOrders: true, shipping: true } : {}),
            ...(skuReads ? { skuReads } : {}),
            ...(marketEvidence ? { marketEvidence } : {}),
            ...(buyerMessages ? { buyerMessages } : {}),
            ...((available || unconfirmed) && wanted.length ? { capabilities: wanted } : {}),
            ...(available && wanted.includes("tcgplayer-ship-without-tracking") ? { letterMessages: true } : {}),
            ...(available && readyToShipCanary && !spent?.has("tcgplayer-order-pull")
              ? { readyToShipCanary: true }
              : {}),
            ...(available < journalLimit ? { maxOperations: available } : {}),
          },
          undefined,
          sellerSignIn(input).header(),
        );
        if (!response.ok) {
          if (response.status !== 401 && response.status !== 403) input.observe?.("chase-sets-unavailable");
          return {
            outcome:
              response.status === 401
                ? "invalid-credential"
                : response.status === 403
                  ? "authorization-refused"
                  : "unknown",
          };
        }
        const body = record(await response.json(), ["reservation", "pollWindowSeconds"]);
        pollWindowSeconds = pollSeconds(body.pollWindowSeconds);
        const time = serverTime(response);
        const received = mark();
        if (count === 0 && time) state = await sweepAcknowledged(input.connectionId, time, state);
        if (body.reservation === null) {
          if (time) {
            state = await retireLapsed(input.connectionId, Date.parse(time), state);
            // This claim could not offer to read while old work was unfinished. Nothing holds it back now.
            if ((held && !unfinished(state)) || (unconfirmed && !importUnconfirmed(state))) continue;
          }
          importHolds = unconfirmed;
          if (history || skuReads || marketEvidence || buyerMessages)
            needsHistoryAccess =
              (history === "required" && response.headers.get("X-Channel-History-Access") === "required") ||
              (skuReads === "required" && response.headers.get("X-Channel-Sku-Reads-Access") === "required") ||
              (marketEvidence === "required" &&
                response.headers.get("X-Channel-Market-Evidence-Access") === "required") ||
              (buyerMessages === "required" && response.headers.get("X-Channel-Buyer-Messages-Access") === "required");
          const workHeader = response.headers.get("X-Channel-History");
          const skuHeader = response.headers.get("X-Channel-Sku-Reads");
          const marketHeader = response.headers.get("X-Channel-Market-Evidence");
          // Issued read work, or an explicit active answer, confirms the connection as of when the
          // claim was sent: a reply that took long to arrive is only as fresh as its request.
          if (
            workHeader ||
            skuHeader ||
            marketHeader ||
            response.headers.get("X-Channel-Connection-State") === "active"
          )
            serverAuthority.confirmed(input.connectionId, claimStarted);
          // A read that failed is the failure, whether or not Chase Sets took that answer.
          const readEnded = (taken: boolean, success: "read" | "read-public", failed: string | null) =>
            input.observe?.(failed !== null ? readEvent(failed) : taken ? success : "result-not-confirmed");
          const readThrew = (error: unknown) =>
            input.observe?.(isUnanswered(error) ? "result-not-confirmed" : "work-not-started");
          // Each provider read confirms with the server again before it asks for a budget slot once
          // the confirmation is getting old, so heartbeat time is never charged to provider spacing.
          // In the slot only local checks run, then the read; the transport checks the confirmation's
          // freshness once more after its own waits (ownership, permission), directly before fetch, and
          // a stale one sends nothing and confirms again. A refusal stops every remaining read and the
          // answer.
          let serverRefused = false;
          const lastly = (fresh: () => Promise<void>) => async () => {
            await fresh();
            return true;
          };
          const authorized = <T>(slot: (fresh: () => Promise<void>) => Promise<T>) => {
            const read = serverAuthority.run(input.connectionId, () => serverActive(input), slot);
            return read.catch((error: unknown) => {
              if (error instanceof ServerAuthorityRefused) serverRefused = true;
              throw error;
            });
          };
          if (history === "granted" && workHeader && time) {
            try {
              const work = parseHistoryWork(JSON.parse(workHeader));
              const result = await readHistory(
                work,
                input.connectionId,
                {
                  request: (req) => {
                    const endpoint = req.url.includes("/auth-detail?")
                      ? "session"
                      : req.method === "POST"
                        ? "search"
                        : "detail";
                    return authorized((fresh) =>
                      budget.run(
                        input.connectionId,
                        "history",
                        endpoint,
                        req.signal,
                        // Built afresh for each attempt: a stale confirmation can refuse an attempt
                        // after its request was built, and a search's body can be read only once.
                        (send) =>
                          send(
                            new Request(req.clone(), {
                              signal: AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]),
                            }),
                            { beforeSend: lastly(fresh) },
                          ),
                        // After any heartbeat, directly before the send.
                        async () => {
                          if (
                            (await authority(input)) !== "paired-idle" ||
                            (await ports.historyAccess?.()) !== "granted" ||
                            Date.parse(time) + since(claimStarted) + 12_000 >= work.expiresAt
                          )
                            throw new OperationProtocolError("stale-fence");
                          await fresh();
                        },
                      ),
                    );
                  },
                  now: () => Date.parse(time) + since(claimStarted),
                  permitted: async () =>
                    !serverRefused &&
                    (await authority(input)) === "paired-idle" &&
                    (await ports.historyAccess?.()) === "granted",
                  // These reads run under this claim, so its server time stamps the observation.
                  signedIn: (value) => observeSignIn(input, value, time),
                },
                historyCache,
              );
              if (!serverRefused && (await authority(input)) === "paired-idle") {
                const admitted = await request(
                  input,
                  "ingest",
                  { inboundKind: "order-history/v1", lease: work.lease, result },
                  AbortSignal.timeout(10_000),
                );
                if (admitted.status === 401) return { outcome: "invalid-credential" };
                // Refused authorization ends this claim's remaining reads and answers, as an invalid credential does.
                if (admitted.status === 403) return { outcome: "authorization-refused", inboundOnly: true };
                if (admitted.ok && historyReadAnswered(result)) readAgain = true;
                readEnded(admitted.ok, "read", historyReadAnswered(result) ? null : result.kind);
              }
            } catch (error) {
              /* A bad history header or lost reply must not suppress an inventory hold. The lease expires on the server. */
              readThrew(error);
            }
          }
          if (skuReads === "granted" && skuHeader && time) {
            try {
              const claim = parseSkuReadClaim(JSON.parse(skuHeader));
              // Never read a claim that outlives the lease the server grants: it would stretch the
              // deadline. Unread, its SKUs are reported incomplete and claimed again after their lease.
              const trusted = claim.expiresAt - Date.parse(time) <= skuReadLeaseSeconds * 1000;
              const { results, retryAfterSeconds } = await readSkus(claim, {
                // The connection's shared provider budget spaces this read from every other TCGplayer
                // read and holds it through a cooldown, and only the product host's public detail may be sent
                // (like a staged import's declared origin). Like every provider read, it confirms with the
                // server first when the confirmation is getting old. The slot's guard runs after every
                // wait, directly before the send, ending with the confirmation's freshness; the transport
                // asks `inTime` once more after its own permission check, directly before fetch.
                send: (build, inTime, signal) =>
                  authorized((fresh) =>
                    budget.run(
                      input.connectionId,
                      "skus",
                      "product",
                      signal,
                      (request) =>
                        request(admittedSkuRead(build()), {
                          beforeSend: async () => inTime() && (await lastly(fresh)()),
                        }),
                      async () => {
                        if (
                          (await authority(input)) !== "paired-idle" ||
                          (await ports.skuAccess?.()) !== "granted" ||
                          !inTime()
                        )
                          throw new OperationProtocolError("stale-fence");
                        await fresh();
                      },
                    ),
                  ),
                // All time since the claim was asked for counts against its deadline, so a late reply is not read.
                now: () => Date.parse(time) + since(claimStarted),
                // TCGplayer's Retry-After date is read against server time when the reply arrived, plus
                // only monotonic time since: a wall clock set forward must not shorten the backoff, and
                // without a monotonic clock the backoff starts from the reply (waiting longer is safe).
                retryNow: () =>
                  Date.parse(time) +
                  (received.monotonic === undefined
                    ? 0
                    : Math.max(0, (ports.clock.monotonic?.() ?? received.monotonic) - received.monotonic)),
                permitted: async () =>
                  !serverRefused &&
                  trusted &&
                  (await authority(input)) === "paired-idle" &&
                  (await ports.skuAccess?.()) === "granted",
              });
              if (!serverRefused && (await authority(input)) === "paired-idle") {
                const admitted = await request(
                  input,
                  "ingest",
                  {
                    inboundKind: "sku-facts/v1",
                    results,
                    ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
                  },
                  AbortSignal.timeout(10_000),
                );
                if (admitted.status === 401) return { outcome: "invalid-credential" };
                if (admitted.status === 403) return { outcome: "authorization-refused", inboundOnly: true };
                if (admitted.ok && skuReadsAnswered(results)) readAgain = true;
                readEnded(admitted.ok, "read-public", skuReadsAnswered(results) ? null : "incomplete");
              }
            } catch (error) {
              /* Like history: never suppress an inventory hold. Unanswered SKUs are claimed again after their lease. */
              readThrew(error);
            }
          }
          const answerable = async () =>
            !serverRefused &&
            (await authority(input)) === "paired-idle" &&
            (await ports.marketEvidenceAccess?.()) === "granted";
          if (marketEvidence === "granted" && marketHeader && time) {
            try {
              const result = await readSellerMarketEvidence(
                {
                  ...parseSellerMarketEvidenceWork(JSON.parse(marketHeader)),
                  listingsOnly: parseMarketListingsOnly(response.headers.get("X-Channel-Market-Evidence-Listings")),
                },
                input.connectionId,
                {
                  // The shared per-connection budget paces every read. The reader's fence (pairing,
                  // access, read window) runs in the slot after any heartbeat, just before the send.
                  send: (endpoint, signal, build, fence) =>
                    authorized((fresh) =>
                      budget.run(
                        input.connectionId,
                        "market",
                        endpoint,
                        signal,
                        (send) => send(build(), { beforeSend: lastly(fresh) }),
                        async () => {
                          await fence();
                          await fresh();
                        },
                      ),
                    ),
                  now: () => Date.parse(time) + since(claimStarted),
                  permitted: answerable,
                  // Like history: these reads run under this claim, so its server time stamps the observation.
                  signedIn: (value) => observeSignIn(input, value, time),
                },
              );
              // Access can be withdrawn while the last page is read: check again before answering.
              if (result.kind === "submission" && (await answerable())) {
                const admitted = await request(input, "ingest", result.submission, AbortSignal.timeout(10_000));
                if (admitted.status === 401) return { outcome: "invalid-credential" };
                readEnded(admitted.ok, "read", null);
                if (await budget.marketStopped()) input.observe?.("market-refused");
              } else if (result.kind !== "submission" && (await answerable())) {
                if (await budget.marketStopped()) input.observe?.("market-refused");
                else readEnded(false, "read", result.kind);
              }
            } catch (error) {
              /* Like history: never suppress an inventory hold. An unanswered request expires on the server. */
              readThrew(error);
            }
          }
          const inventory = response.headers.get("X-Channel-Inventory-Hold");
          if (inventory === "none") inventoryClear = true;
          else if (inventory !== null) {
            const [code, count, extra] = inventory.split(":");
            const reason = stagedHoldReasons.find((item) => item === code);
            if (!reason || extra !== undefined || !count || !/^[1-9]\d{0,9}$/.test(count) || Number(count) > 2147483647)
              return refuse();
            restoredHold = stagedHold(reason, Number(count));
            break;
          }
          const lease = response.headers.get("X-Channel-Required-Lease-Ms");
          if (lease === null) break;
          const requiredLeaseMs = Number(lease);
          if (
            !Number.isSafeInteger(requiredLeaseMs) ||
            requiredLeaseMs < OUTBOUND_CLAIM_LEASE_MIN_MS ||
            requiredLeaseMs > OUTBOUND_CLAIM_LEASE_MAX_MS
          )
            refuse();
          return { outcome: "ok", pollWindowSeconds, requiredLeaseMs };
        }
        offerReads = false;
        let claim: ClaimedOperationReservation<ClaimedSubjectOperation>;
        try {
          claim = await parseOperationClaim(body.reservation, input.connectionId);
        } catch (error) {
          if (error instanceof OperationProtocolError && error.code === "incomplete-authority") throw error;
          refuse();
        }
        if (claim.operations.length > available) return { outcome: "unknown" };
        if (seen.has(claim.reservationId)) break;
        seen.add(claim.reservationId);
        processed.add(claim.reservationId);
        state = await journal.read(input.connectionId);
        if (time) state = await retireLapsed(input.connectionId, Date.parse(time), state, claim.operations);
        state = await admit(input, claim, state);
        const result = await process(
          input,
          state,
          state.reservations.find((row) => row.reservationId === claim.reservationId)!,
        );
        if (result.outcome !== "ok" || result.waitingForWindow || result.stagedHold) return waiting(result);
      }
      const remaining = await journal.read(input.connectionId);
      return {
        outcome: importHolds || unfinished(remaining) ? "unknown" : "ok",
        ...(importHolds ? { refusal: "staged-import-outcome-unknown" as const } : {}),
        ...(inventoryClear ? { inventoryClear } : {}),
        ...(needsHistoryAccess === undefined ? {} : { needsHistoryAccess }),
        ...(restoredHold ? { stagedHold: restoredHold } : {}),
        ...(readAgain ? { readAgain } : {}),
        ...(pollWindowSeconds === undefined ? {} : { pollWindowSeconds }),
      };
    } catch (error) {
      if (error instanceof RetentionError && error.code === "upgrade-required") return { outcome: "upgrade-required" };
      if (error instanceof RetentionError && error.code === "cleanup-failed") return { outcome: "cleanup-failed" };
      if (error instanceof StagedImportDispatchError) {
        // An unconfirmed import was already said when it happened. It only keeps new work waiting here.
        if (error.code !== "staged-import-outcome-unknown")
          input.observe?.(
            error.code === "staged-import-read-failed"
              ? "read-failed"
              : error.code === "staged-import-policy-unavailable"
                ? "chase-sets-unavailable"
                : "stopped",
          );
        return { outcome: "unknown", refusal: error.code };
      }
      if (isUnanswered(error)) input.observe?.("chase-sets-unavailable");
      // A cooldown is a wait, a refused or newer record has its own state, and a stale fence means the run was
      // superseded. Anything else, such as a browser journal that cannot be read, ended it.
      else if (
        !(error instanceof TcgplayerCoolingDown) &&
        !(error instanceof OperationProtocolError && error.code !== "incomplete-authority")
      )
        input.observe?.("stopped");
      return {
        outcome:
          error instanceof OperationProtocolError
            ? error.code === "protocol-violation"
              ? "protocol-violation"
              : error.code === "upgrade-required"
                ? "upgrade-required"
                : "unknown"
            : "unknown",
      };
    }
  }
  return {
    async coordinate(input: CoordinatorInput) {
      // Network readers may deliberately absorb transport failures. A wiring
      // bug must instead fail this coordinator and never report a false result.
      if (wiringError) throw wiringError;
      const release = ports.keepAlive?.();
      try {
        const result = await coordinate(input);
        if (wiringError) throw wiringError;
        return result;
      } finally {
        release?.();
      }
    },
  };
}
