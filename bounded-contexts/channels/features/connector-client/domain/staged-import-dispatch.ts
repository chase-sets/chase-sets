import { canonicalJson } from "../../outbound-sync/domain/validation";
import { closedRecord, connectorValue } from "./extension-records";
import { OperationProtocolError } from "./operation-codec";
import type { OperationUnit } from "./operation-protocol";
import type { OperationJournal } from "../integrations/connector-indexeddb";
import { assertStagedImportFit, decodeStagedImportCapturePlan, stagedImportProtocolCost } from "./staged-import-fit";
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
export type StagedImportSend = Readonly<{
  send(requestId: string, request: Request): Promise<Response>;
  /**
   * Binds the connector-composed Staged run on the server after the prior read; every write waits for it.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12623
   */
  bind(stagedRun: StagedImportRunBinding): Promise<void>;
}>;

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
export const stagedImportResponseMaxBytes = Object.freeze({ read: 1_048_576, mutation: 65_536 });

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
    Number(value.dispatchDeadlineMs) > 600000 ||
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
  if (
    !after ||
    before.epoch !== after.epoch ||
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
  if (!intent && !completion && !release) throw new OperationProtocolError("stale-fence");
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
    const requestNonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    policyStarted = clock();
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
      (policyRevision && next.policy.revision !== policyRevision) ||
      clock() - policyStarted > plan.platformReadMs ||
      clock() - policyStarted >= 60000
    )
      throw new StagedImportDispatchError("staged-import-policy-unavailable");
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
  function fit(wait: number, currentReadComplete = false) {
    const now = clock();
    const remainingRequests = plan.requests.slice(sent);
    const overhead =
      Math.max(0, remainingRequests.length - Number(currentReadComplete)) * plan.platformReadMs +
      plan.parsingMs +
      plan.reportMs;
    assertStagedImportFit({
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
    });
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
        (plan.requests[sent]!.kind === "read" && !qualifiedRead(request))
      )
        throw new StagedImportDispatchError("staged-import-authority-refused");
      const write = !qualifiedRead(request) || plan.requests[sent]!.kind !== "read";
      // The server holds a bound run before the first write, so every write has a run to settle against.
      if (write && !bound) throw new StagedImportDispatchError("staged-import-authority-refused");
      let startedAt: number | undefined;
      busy = true;
      try {
        const hop = plan.requests[sent];
        const wait = Math.max(0, eligible - clock());
        if (wait) await ports.wait(wait, signal);
        if (clock() < eligible) throw new StagedImportDispatchError("staged-import-fit-refused");
        let actualStart!: number;
        let combined!: AbortSignal;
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
          startedAt = actualStart;
          sent += 1;
          if (write) writes += 1;
          const timeout = AbortSignal.timeout(hop.maximumDurationMs);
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
                write ? stagedImportResponseMaxBytes.mutation : stagedImportResponseMaxBytes.read,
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
        if (combined.aborted || completion - actualStart > hop.maximumDurationMs || !(await ports.fence()))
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
        stopped = true;
        // An intent with no completion is never released, including cancellation before the network call.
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
    async bind(stagedRun: StagedImportRunBinding, signal: AbortSignal): Promise<void> {
      if (
        busy ||
        stopped ||
        bound ||
        bindPosted ||
        signal.aborted ||
        !plan.composedRows ||
        stagedRun.batchDigest !== plan.batchDigest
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
                body: canonicalJson({ reservationId: plan.reservationId, stagedRun }),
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
    /** The run a bracket must settle against, or null when nothing was bound. */
    boundRunId(): string | null {
      return bound ? stagedImportBoundRunId(plan.batchDigest) : null;
    },
    async finish() {
      if (stopped || busy || sent !== plan.requests.length || !(await ports.fence()))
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
