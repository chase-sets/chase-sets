import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { vi } from "vitest";
import { parseTcgplayerMoneyToMinorUnits } from "@chase-sets/tcgplayer-market-observations/live-export";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import type { ConnectorRequestOptions } from "../domain/connector-background-contract";
import { marketEvidenceSellerDigest } from "../domain/market-evidence";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { createTcgplayerScheduler } from "../domain/tcgplayer-scheduler";
import { browserPayloadDigest, type ExecutorResult, type OperationUnit } from "../domain/operation-protocol";
import { stagedImportBoundRunId } from "../domain/staged-import-dispatch";
import { tcgplayerStagedImportCandidateClassification } from "../domain/tcgplayer-staged-import-classification";
import {
  createTcgplayerStagedImportExecutor,
  type TcgplayerStagedImportBracketDecision,
  type TcgplayerStagedImportSettledRun,
} from "../domain/tcgplayer-staged-import-executor";
import { tcgplayerStagedImportGrammarVersion } from "../domain/tcgplayer-staged-import-qualification";
import { tcgplayerStagedImportReadbackLimits } from "../domain/tcgplayer-staged-import-readback-verdict";
import {
  createTcgplayerMoveToLiveStage,
  tcgplayerMoveToLiveGrammarVersion,
  type TcgplayerMoveToLiveStage,
} from "../domain/tcgplayer-move-to-live-qualification";
import type { ClaimedOperationOutcome } from "../../outbound-sync/domain/contracts";
import { floorFixture } from "./staged-import-floor-test-support";

export const header = [...tcgplayerLiveExportHeader];
/** Seller cells that must never reach the journal, a report or a decision. */
export const privateSentinel = "private-sentinel-title";
export const continuationSentinel = "continuation-sentinel-4711";

const success = { key: "success", value: { kind: "literal", value: true } };
const noErrors = { key: "errors", value: { kind: "empty-array" } };
/** The positive acknowledgement body the stand-in returns for upload and finalize. */
export const positiveAcknowledgement = JSON.stringify({ success: true, errors: [] });

/** The read authority a read-only founder window records: every field is the one observed class. */
export function syntheticStagedRead(overrides: Record<string, unknown> = {}) {
  const identity = { status: 200, contentType: "json", sellerKey: "present" };
  return {
    source: "founder-session-read-only",
    observedAt: "2026-12-16T00:00:00.000Z",
    receiptDigest: "a".repeat(64),
    sellerBinding: { source: "sp-api-account-auth-detail", before: identity, after: identity, sameSeller: "yes" },
    framing: {
      status: 200,
      contentType: "csv",
      redirected: "no",
      finalUrl: "same",
      contentLength: "present",
      contentEncoding: "gzip",
      contentRange: "absent",
      link: "absent",
      terminator: "crlf",
    },
    completeness: { rule: "framing-structure-bracket", ...tcgplayerStagedImportReadbackLimits },
    ...overrides,
  };
}

/** The seller key the stand-in's identity read names, and so the seller a fixture's connection is bound to. */
export const standInSellerKey = "stand-in-seller-key";

/** A founder-session record shaped exactly like the one the qualification windows must produce. */
export function syntheticQualification(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    grammarVersion: tcgplayerStagedImportGrammarVersion,
    source: "founder-session",
    providerBuild: "synthetic-build-1",
    recordedAt: "2026-12-15T00:00:00.000Z",
    captureDigest: "e".repeat(64),
    classification: { ...tcgplayerStagedImportCandidateClassification, source: "founder-session" },
    hops: {
      priorRead: { maximumDurationMs: 30_000 },
      initialize: { maximumDurationMs: 30_000 },
      upload: { maximumDurationMs: 30_000 },
      finalize: { maximumDurationMs: 30_000 },
      finalRead: { maximumDurationMs: 30_000 },
    },
    writeHopCeilingFloorMs: 20_000,
    acknowledgement: {
      initialize: {
        status: 200,
        contentType: "application/json",
        maxBytes: 4096,
        fields: [success, { key: "stagedPricingUploadId", value: { kind: "continuation" } }, noErrors],
      },
      upload: { status: 200, contentType: "application/json", maxBytes: 4096, fields: [success, noErrors] },
      finalize: { status: 200, contentType: "application/json", maxBytes: 4096, fields: [success, noErrors] },
    },
    continuation: { kind: "json-field", field: "stagedPricingUploadId", type: "url-safe-token" },
    readbackHeader: header,
    stagedRead: syntheticStagedRead(),
    ...overrides,
  };
}

/**
 * A founder-session Move to Live record shaped exactly like the one the qualification window must produce.
 * Its form literals and acknowledgement lists are stand-in values, not observed provider facts.
 */
export function syntheticMoveQualification(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    grammarVersion: tcgplayerMoveToLiveGrammarVersion,
    source: "founder-session",
    providerBuild: "synthetic-build-1",
    recordedAt: "2026-12-17T00:00:00.000Z",
    captureDigest: "f".repeat(64),
    stagedCaptureDigest: "e".repeat(64),
    scope: "named-upload",
    quantity: "additive-at-move",
    stagedTotalTracksLive: true,
    stagedAfterMove: "rows-leave-staged",
    form: [
      { key: "scope", value: { kind: "literal", value: "synthetic-scope" } },
      { key: "connectionId", value: { kind: "literal", value: "" } },
      { key: "stagedPricingUploadId", value: { kind: "upload-id" } },
      { key: "type", value: { kind: "literal", value: "synthetic-type" } },
    ],
    hops: { move: { maximumDurationMs: 30_000 }, liveRead: { maximumDurationMs: 30_000 } },
    acknowledgement: {
      status: 200,
      contentType: "application/json",
      maxBytes: 4096,
      outcomeLists: ["Moved", "Refused"],
      refusalLists: ["Refused"],
      skuField: "SkuId",
    },
    liveVisibleWithinMs: 20_000,
    liveReadback: { header, maxBytes: 1_048_576, maxRecords: 1_000 },
    ...overrides,
  };
}

/** The positive move acknowledgement the stand-in returns: the moved SKUs, no refusal. */
export const positiveMoveAcknowledgement = JSON.stringify({ Moved: [{ SkuId: 101 }], Refused: [] });

type Row = Record<string, string>;
/** One stand-in export row under the Live export header, with nothing pending. */
export function row(id: string, title: string, total: number, price: string): Row {
  const cells: Row = Object.fromEntries(header.map((column) => [column, ""]));
  return {
    ...cells,
    "TCGplayer Id": id,
    "Product Line": "Synthetic Line",
    "Set Name": "Synthetic Set",
    "Product Name": "Synthetic Product " + id,
    Title: title,
    Number: "001",
    Rarity: "Common",
    Condition: "Near Mint",
    "TCG Market Price": "2.00",
    "Total Quantity": String(total),
    "Add to Quantity": "0",
    "TCG Marketplace Price": price,
  };
}
const csvCell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/**
 * Stand-in Staged provider on loopback. It models the readback verdict's Staged semantics:
 * finalize applies uploaded rows (Total and Add to Quantity both grow by the uploaded delta, price set).
 * It also answers the seller identity read, and frames the Staged export as the read-only window observed
 * it: a declared length and a final CRLF.
 */
export function standInProvider() {
  const state = {
    /** The signed-in seller's key; null is a session that names no seller. */
    sellerKey: standInSellerKey as string | null,
    identityReads: 0,
    /** The status of the nth identity read (1-based); 200 by default. */
    identityStatus: new Map<number, number>(),
    /** Change the stand-in when the nth identity read (1-based) is about to be served. */
    beforeIdentity: new Map<number, () => void>(),
    /** How the nth Staged read (1-based) is served; by default identity-encoded with its length. */
    framing: new Map<number, "gzip" | "brotli" | "no-length" | "no-terminator" | "other-header">(),
    /** Every request in arrival order, identity reads included. */
    all: [] as string[],
    rows: [row("101", privateSentinel, 3, "1.15"), row("102", "unchanged", 1, "1.00")],
    /** The Live surface; Staged Total Quantity tracks it while nothing is pending. */
    live: [row("101", privateSentinel, 3, "1.15"), row("102", "unchanged", 1, "1.00")],
    moves: [] as URLSearchParams[],
    moveStatus: 200,
    moveBody: positiveMoveAcknowledgement,
    dropMove: false,
    applyOnMove: true,
    /** The upload id a move must name; the continuation the initialize answer gave. */
    moveUploadId: continuationSentinel,
    /** Whether a moved row leaves Staged, as the founder-session move window observed. */
    movedRowsLeaveStaged: false,
    liveReads: 0,
    /** Mutate the Live state when the nth Live read (1-based) is about to be served. */
    beforeLiveRead: new Map<number, (rows: Row[]) => void>(),
    liveReadStatus: new Map<number, number>(),
    uploads: [] as URLSearchParams[],
    log: [] as string[],
    cookies: [] as (string | undefined)[],
    reads: 0,
    /** Mutate the staged state when the nth read (1-based) is about to be served. */
    beforeRead: new Map<number, (rows: Row[]) => void>(),
    readStatus: new Map<number, number>(),
    initialize: {
      status: 200,
      body: JSON.stringify({ success: true, stagedPricingUploadId: continuationSentinel, errors: [] }),
    },
    dropInitialize: false,
    uploadStatus: 200,
    uploadBody: positiveAcknowledgement,
    dropUpload: false,
    finalizeStatus: 200,
    finalizeBody: positiveAcknowledgement,
    dropFinalize: false,
    applyThenDropFinalize: false,
    applyOnFinalize: true,
    /** Whether finalize adds a row for an uploaded SKU that Staged does not list, as the sparse Staged list does. */
    addAbsentOnFinalize: true,
    finalized: 0,
  };
  const csv = (rows: Row[] = state.rows) =>
    [header.join(","), ...rows.map((item) => header.map((column) => csvCell(item[column] ?? "")).join(","))].join(
      "\r\n",
    );
  async function body(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }
  const json = (res: ServerResponse, status: number, value: string) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(value);
  };
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    state.all.push(`${req.method} ${req.url}`);
    state.cookies.push(req.headers.cookie);
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && path === "/account/auth-detail") {
      state.identityReads += 1;
      state.beforeIdentity.get(state.identityReads)?.();
      const status = state.identityStatus.get(state.identityReads) ?? 200;
      json(res, status, JSON.stringify({ seller: state.sellerKey === null ? {} : { sellerKey: state.sellerKey } }));
      return;
    }
    // The store's own requests; the identity read belongs to another host and is counted apart.
    state.log.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && path === "/Admin/Pricing/DownloadStagedInventoryExportCSV") {
      state.reads += 1;
      state.beforeRead.get(state.reads)?.(state.rows);
      const status = state.readStatus.get(state.reads) ?? 200;
      const framing = state.framing.get(state.reads);
      const columns = framing === "other-header" ? [...header].reverse() : header;
      const lines = [
        columns.join(","),
        ...state.rows.map((item) => columns.map((column) => csvCell(item[column] ?? "")).join(",")),
      ];
      // Every record ends with CRLF, the last one included.
      const text = status === 200 ? lines.join("\r\n") + (framing === "no-terminator" ? "" : "\r\n") : "";
      if (framing === "no-length") {
        res.writeHead(status, { "Content-Type": "text/csv", "Transfer-Encoding": "chunked" });
        res.end(text);
        return;
      }
      const body =
        framing === "gzip" ? gzipSync(text) : framing === "brotli" ? brotliCompressSync(text) : Buffer.from(text);
      res.writeHead(status, {
        "Content-Type": "text/csv",
        "Content-Length": String(body.byteLength),
        ...(framing === "gzip" ? { "Content-Encoding": "gzip" } : {}),
        ...(framing === "brotli" ? { "Content-Encoding": "br" } : {}),
      });
      res.end(body);
      return;
    }
    if (req.method === "GET" && path === "/Admin/Pricing/DownloadMyExportCSV") {
      state.liveReads += 1;
      state.beforeLiveRead.get(state.liveReads)?.(state.live);
      const status = state.liveReadStatus.get(state.liveReads) ?? 200;
      res.writeHead(status, { "Content-Type": "text/csv" });
      res.end(status === 200 ? csv(state.live) : "");
      return;
    }
    const form = await body(req);
    if (req.method === "POST" && path === "/admin/pricing/movetolive") {
      state.moves.push(form);
      if (state.dropMove) {
        req.socket.destroy();
        return;
      }
      // Named-upload scope and additive quantity at move time, as the qualification must observe them.
      const moved = new Set<Row>();
      if (state.applyOnMove && state.moveStatus === 200 && form.get("stagedPricingUploadId") === state.moveUploadId)
        for (const staged of state.rows) {
          const delta = Number(staged["Add to Quantity"]);
          const target = state.live.find((item) => item["TCGplayer Id"] === staged["TCGplayer Id"]);
          if (!target || (delta === 0 && target["TCG Marketplace Price"] === staged["TCG Marketplace Price"])) continue;
          target["Total Quantity"] = String(Number(target["Total Quantity"]) + delta);
          target["TCG Marketplace Price"] = staged["TCG Marketplace Price"] ?? "";
          staged["Add to Quantity"] = "0";
          staged["Total Quantity"] = target["Total Quantity"];
          moved.add(staged);
        }
      if (state.movedRowsLeaveStaged) state.rows = state.rows.filter((staged) => !moved.has(staged));
      json(res, state.moveStatus, state.moveBody);
      return;
    }
    if (req.method === "POST" && path === "/admin/pricing/initializeexportcsv") {
      if (state.dropInitialize) {
        req.socket.destroy();
        return;
      }
      json(res, state.initialize.status, state.initialize.body);
      return;
    }
    if (req.method === "POST" && path === "/admin/pricing/uploadexportcsv") {
      if (state.dropUpload) {
        req.socket.destroy();
        return;
      }
      state.uploads.push(form);
      json(res, state.uploadStatus, state.uploadBody);
      return;
    }
    if (req.method === "POST" && path === "/admin/pricing/finalizeexportcsv") {
      state.finalized += 1;
      if (state.dropFinalize && !state.applyThenDropFinalize) {
        req.socket.destroy();
        return;
      }
      if (state.applyOnFinalize && state.finalizeStatus === 200)
        for (const upload of state.uploads)
          // Like the page, rows are numbered from one and keyed by the SKU (ProductConditionId).
          for (let index = 0; upload.get(`data[${index}][Id]`) === String(index + 1); index += 1) {
            const sku = upload.get(`data[${index}][ProductConditionId]`);
            const delta = Number(upload.get(`data[${index}][AddToQuantity]`));
            let target = state.rows.find((item) => item["TCGplayer Id"] === sku);
            // Staged is sparse: an upload for a SKU it does not list adds that row, its total tracking Live.
            const live = state.live.find((item) => item["TCGplayer Id"] === sku);
            if (!target && live && state.addAbsentOnFinalize) {
              target = { ...live, "Add to Quantity": "0" };
              state.rows.push(target);
            }
            if (!target) continue;
            target["Total Quantity"] = String(Number(target["Total Quantity"]) + delta);
            target["Add to Quantity"] = String(Number(target["Add to Quantity"]) + delta);
            target["TCG Marketplace Price"] = upload.get(`data[${index}][MyPrice]`) ?? "";
          }
      if (state.dropFinalize || state.applyThenDropFinalize) {
        req.socket.destroy();
        return;
      }
      json(res, state.finalizeStatus, state.finalizeBody);
      return;
    }
    res.writeHead(404);
    res.end();
  };
  // A handler failure drops the connection, which the client sees as a lost response.
  const server = createServer((req, res) => {
    serve(req, res).catch(() => req.socket.destroy());
  });
  return {
    state,
    async start() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("loopback-unavailable");
      return `http://127.0.0.1:${address.port}`;
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * A member's Live basis as the server answers it from a stored Live export: the row's quantity, price and every
 * column but the two an upload composes, or `missing` when the export does not list the SKU.
 */
export function storedLiveBasis(live: readonly Readonly<Record<string, string>>[], sku: string) {
  const row = live.find((item) => item["TCGplayer Id"] === sku);
  if (!row) return { state: "missing" };
  const { "Add to Quantity": _delta, "TCG Marketplace Price": price, ...referenceColumns } = row;
  return {
    state: "fresh",
    totalQuantity: Number(row["Total Quantity"]),
    priceAmountMinor: parseTcgplayerMoneyToMinorUnits(price ?? ""),
    referenceColumns,
  };
}

/**
 * Synthetic run law for a post-mutation decision: the shape a server-bound connector run settles
 * with. Not production mapping; refusals before any write never reach it.
 */
export function syntheticSettle(
  unit: OperationUnit,
  run: TcgplayerStagedImportSettledRun,
  decision: TcgplayerStagedImportBracketDecision,
): ExecutorResult {
  const outcomes = unit.members.map((member): ClaimedOperationOutcome => {
    if (!("desiredStateSequence" in member)) throw new Error("listing fixture received a connection subject");
    const fence = {
      operationId: member.operationId,
      attemptId: member.attemptId,
      claimGeneration: member.claimGeneration,
      desiredStateSequence: member.desiredStateSequence,
    };
    const applied = {
      kind: "applied",
      result: { kind: "succeeded", externalListingId: "synthetic-external" },
    } as const;
    if (decision.kind === "staged") return { ...fence, outcome: applied };
    if (decision.kind === "live" && decision.liveReadback.kind === "applied") return { ...fence, outcome: applied };
    return { ...fence, outcome: { kind: "outcome-unknown" } };
  });
  const base = {
    runId: stagedImportBoundRunId(run.batchDigest),
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    importSummary: null,
  } as const;
  if (decision.kind === "live")
    return {
      outcomes,
      runSettlement: {
        ...base,
        expectedRunRevision: 1,
        fromState: "awaiting-live-verification",
        toState: decision.liveReadback.kind === "applied" ? "applied" : "application-unknown",
        uploadAttemptedAt: null,
        uploadFileName: null,
        stagedReadback: null,
        liveReadback: decision.liveReadback,
      },
    };
  return {
    outcomes,
    runSettlement: {
      ...base,
      expectedRunRevision: 2,
      fromState: "awaiting-verification",
      toState: decision.kind === "staged" ? "applied" : "application-unknown",
      uploadAttemptedAt: decision.uploadAttemptedAt,
      uploadFileName: decision.uploadFileName,
      stagedReadback: decision.readback,
    },
  };
}

/** The real coordinator, the real executor and the floor-paced send, against the loopback stand-in. */
export async function executorFixture(
  origin: string,
  provider: ReturnType<typeof standInProvider>,
  options: Readonly<{
    /** The staged-import record the loopback executor runs on; absent, the synthetic record. */
    qualification?: unknown;
    /** Builds the Move to Live stage from this synthetic record; absent, the executor stops at Staged. */
    moveQualification?: Record<string, unknown>;
    sales?: TcgplayerMoveToLiveStage["sales"];
  }> = {},
) {
  const f = await floorFixture([1], ["read"]);
  const first = f.claim.operations[0]!;
  if (first.payload.kind !== "draft") throw new Error("missing-draft");
  const second = {
    ...first,
    operationId: "operation-2",
    attemptId: "attempt-2",
    listingId: "listing-2",
    channelListingId: "link-2",
    payload: { kind: "draft" as const, draft: { ...first.payload.draft, channelListingId: "link-2" } },
  };
  second.payloadDigest = await browserPayloadDigest(second.payload);
  const operations = [first, second];
  f.claims[0] = { ...f.claim, operations };
  const members = operations.map((op, i) => ({
    operationId: op.operationId,
    attemptId: op.attemptId,
    claimGeneration: String(op.claimGeneration),
    payloadDigest: op.payloadDigest,
    desiredStateSequence: String(op.desiredStateSequence),
    channelListingId: op.channelListingId,
    listingRevision: String(op.listingRevision),
    externalListingId: tcgplayerExternalListingId("product:" + (101 + i), "Near Mint") as string | null,
    current: true,
  }));
  const settings = {
    pairingId: "pairing-1",
    /**
     * The seller the server has bound to the connection, as the basis read reports it: by default the
     * stand-in's signed-in seller. Null is a connection with no confirmed seller.
     */
    boundSeller: (await marketEvidenceSellerDigest(f.input.connectionId, standInSellerKey)) as string | null,
    /** Replace the nth identity response (1-based) without contacting the stand-in. */
    identity: new Map<number, () => Response>(),
    beforeSend: new Map<string, () => void>(),
    /** Replace the nth provider response (1-based, counting the basis read) without contacting the stand-in. */
    respond: new Map<number, () => Response>(),
    /** The platform's answer to the run bind; the default binds. */
    bindResponse: () => Response.json({}) as Response,
    /** The platform's answer to the move admission; the default admits. */
    admitResponse: () => Response.json({}) as Response,
    /**
     * Each member's Live basis as the server answers it, by operation id; by default the stand-in's Live row as a
     * fresh stored export (or `missing` when Live does not list the SKU).
     */
    liveBasis: new Map<string, unknown>(),
    /** The price Chase Sets last proved for each member's listing, by operation id; by default none. */
    chaseSetsPrice: new Map<string, number>(),
    /** What Chase Sets' own unfinished uploads may have left in Staged for each member, by operation id. */
    leftovers: new Map<string, unknown>(),
  };
  const binds: unknown[] = [];
  const admissions: unknown[] = [];
  const decisions: TcgplayerStagedImportBracketDecision[] = [];
  const settle = vi.fn(
    (unit: OperationUnit, run: TcgplayerStagedImportSettledRun, decision: TcgplayerStagedImportBracketDecision) => {
      decisions.push(decision);
      return syntheticSettle(unit, run, decision);
    },
  );
  const executor = createTcgplayerStagedImportExecutor({
    qualification: options.qualification ?? syntheticQualification(),
    providerOrigin: origin,
    clock: { now: f.now },
    settle,
    ...(options.moveQualification
      ? {
          moveToLive: createTcgplayerMoveToLiveStage({
            qualification: options.moveQualification,
            providerOrigin: origin,
            stagedCaptureDigest: "e".repeat(64),
            ...(options.sales ? { sales: options.sales } : {}),
          }),
        }
      : {}),
  });
  const providerRequests: Request[] = [];
  /** The seller identity reads, which go to another host and are not counted among the store's requests. */
  const identityRequests: Request[] = [];
  const request = vi.fn(async (req: Request, options?: ConnectorRequestOptions) => {
    if (!req.url.startsWith(origin) && new URL(req.url).pathname.endsWith("/report")) {
      const body = await req.clone().json();
      if (Object.hasOwn(body, "stagedRun")) {
        binds.push(body);
        return settings.bindResponse();
      }
      if (Object.hasOwn(body, "liveMove")) {
        admissions.push(body);
        return settings.admitResponse();
      }
    }
    // As the extension's transport does: the caller's last check, then the request leaves.
    if (req.url.startsWith(origin) && options?.beforeSend && !(await options.beforeSend()))
      throw new Error("connector-transport-request-expired");
    if (req.url.startsWith(origin) && new URL(req.url).pathname === "/account/auth-detail") {
      identityRequests.push(req.clone());
      const replacement = settings.identity.get(identityRequests.length);
      return replacement ? replacement() : fetch(req);
    }
    if (req.url.startsWith(origin)) {
      providerRequests.push(req.clone());
      const path = new URL(req.url).pathname;
      settings.beforeSend.get(path)?.();
      const replacement = settings.respond.get(providerRequests.length);
      return replacement ? replacement() : fetch(req);
    }
    if (new URL(req.url).searchParams.has("basis")) {
      const dispatch = await (await f.request(req)).json();
      const answered = members.map((member, i) => ({
        ...member,
        liveBasis: settings.liveBasis.has(member.operationId)
          ? settings.liveBasis.get(member.operationId)
          : storedLiveBasis(provider.state.live, String(101 + i)),
        chaseSetsPriceAmountMinor: settings.chaseSetsPrice.get(member.operationId) ?? null,
        stagedLeftovers: settings.leftovers.get(member.operationId) ?? [],
      }));
      return Response.json({ dispatch, maxRows: 250, members: answered, seller: settings.boundSeller });
    }
    return f.request(req);
  });
  const scheduler = createTcgplayerScheduler({
    indexedDB: f.indexedDB,
    now: f.now,
    storeStandIn: origin,
    wait: async (ms) => f.setNow(f.now() + ms),
    request,
  });
  // The stand-in portal is registered as the store's loopback origin, as the extension composition registers it.
  const ports = { ...f.ports, request, executors: [executor], storeStandIn: origin, scheduler };
  return {
    ...f,
    provider,
    settings,
    binds,
    admissions,
    /** The basis endpoint's claimed members; a re-claim advances their fences. */
    basisMembers: members,
    decisions,
    settle,
    executor,
    providerRequests,
    identityRequests,
    request,
    ports,
    run: () => createConnectorOperationCoordinator(ports).coordinate(f.input),
    /** A fresh coordinator over the same IndexedDB, as after a browser restart or worker eviction. */
    restart: () => createConnectorOperationCoordinator(ports).coordinate(f.input),
  };
}
