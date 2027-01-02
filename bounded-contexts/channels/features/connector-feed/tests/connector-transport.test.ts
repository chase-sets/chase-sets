import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { assertConnectorRunSettlement, type ConnectorRunSettlement } from "../domain/run-settlement";
import type { ConnectorReport } from "../domain/transport";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { manualSyncIngestContract } from "../../manual-sync/domain/contracts";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { assertDerivedTcgplayerSnapshot } from "../../tcgplayer-csv/domain/derived-snapshot";
import { OutboundSyncError, type ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { assertChannelPublicationDraft } from "../../publication-port/domain/validation";
import {
  connectorMaxOperations,
  connectorPolicyDefaults,
  connectorPolicyKeys,
  connectorTransportPolicy,
  decodeConnectorPolicy,
} from "../domain/policy";
import { assertConnectorInbound, assertConnectorReport, isConnectorStagedRunBinding } from "../domain/transport";
import { createConnectorTransportRoutes, type ConnectorTransportRouteServices } from "../api/transport-routes";
import type { ConnectorTransportServices } from "../api/transport";
import { ConnectorPairingError } from "../domain/contracts";

function snapshot() {
  const values: Record<string, string> = {
    "TCGplayer Id": "123",
    "Total Quantity": "2",
    "Add to Quantity": "0",
    "TCG Marketplace Price": "1.00",
    Condition: "Near Mint",
  };
  const csv =
    tcgplayerLiveExportHeader.join(",") + "\n" + tcgplayerLiveExportHeader.map((key) => values[key] ?? "").join(",");
  const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: 100 });
  if (parsed.kind !== "parsed") throw new Error("invalid-test-snapshot");
  return { parsed, fileSha256: "a".repeat(64), capturedAt: "2026-10-07T12:00:00Z" };
}

describe("connector-settlement-wire-contract client graph", () => {
  const entry = resolve(import.meta.dirname, "../../../client.ts");
  const settlement = resolve(import.meta.dirname, "../domain/run-settlement.ts");
  function checkGraph(nodeImportBypass = false) {
    const visited = new Set<string>();
    function visit(path: string) {
      if (visited.has(path)) return;
      visited.add(path);
      const source =
        readFileSync(path, "utf8") + (nodeImportBypass && path === settlement ? '\nimport "node:crypto";' : "");
      const runtime = ts.transpileModule(source, {
        fileName: path,
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
      }).outputText;
      const file = ts.createSourceFile(path, runtime, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      function edge(specifier: string) {
        if (specifier.startsWith("node:")) throw new Error(`client-node-edge: ${specifier}`);
        const resolved = ts.resolveModuleName(
          specifier,
          path,
          {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            module: ts.ModuleKind.ESNext,
            allowJs: true,
          },
          ts.sys,
        ).resolvedModule;
        if (!resolved || resolved.resolvedFileName.endsWith(".d.ts")) {
          throw new Error(`client-runtime-edge-unresolved: ${specifier}`);
        }
        visit(resolve(resolved.resolvedFileName));
      }
      function walk(node: ts.Node) {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          edge(node.moduleSpecifier.text);
        }
        if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          const argument = node.arguments[0];
          if (!argument || !ts.isStringLiteral(argument)) throw new Error("client-dynamic-edge-unresolved");
          edge(argument.text);
        }
        ts.forEachChild(node, walk);
      }
      walk(file);
    }
    visit(entry);
    expect(visited.has(settlement)).toBe(true);
  }
  it("refuses transitive node: edges and kills a Node-import bypass in the settlement module", () => {
    expect(() => checkGraph()).not.toThrow();
    expect(() => checkGraph(true)).toThrow("client-node-edge: node:crypto");
  });
});
function http() {
  const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
  const services = {
    verifyCredential: vi.fn<ConnectorTransportRouteServices["verifyCredential"]>(),
    resolveTransportPolicy: vi
      .fn<ConnectorTransportServices["resolveTransportPolicy"]>()
      .mockResolvedValue(connectorPolicyDefaults),
    claim: vi
      .fn<ConnectorTransportServices["claim"]>()
      .mockResolvedValue({ reservation: null, pollWindowSeconds: 60, connectionState: "active" }),
    report: vi.fn<ConnectorTransportServices["report"]>().mockResolvedValue(undefined),
    ingest: vi.fn<ConnectorTransportServices["ingest"]>().mockResolvedValue(undefined),
    readAdmittedConnectorInboundEvents: vi.fn<ConnectorTransportServices["readAdmittedConnectorInboundEvents"]>(),
    readMarketCoverage: vi.fn<ConnectorTransportServices["readMarketCoverage"]>(),
  };
  const app = createConnectorTransportRoutes(services, { query });
  return {
    services,
    query,
    request: (operation: string, value: unknown = {}, connectionId = "connection_test", headers = {}) =>
      app.request(`/connections/${connectionId}/${operation}`, {
        method: "POST",
        headers: { authorization: "Bearer sentinel-token", "content-type": "application/json", ...headers },
        body: JSON.stringify(value),
      }),
    send: (operation: string, body: ReadableStream<Uint8Array>) =>
      app.request(`/connections/connection_test/${operation}`, {
        method: "POST",
        headers: { authorization: "Bearer sentinel-token", "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
  };
}

it("signals an eligible permission request without returning provider work or changing the claim body", async () => {
  const route = http();
  route.services.claim.mockResolvedValueOnce({
    reservation: null,
    pollWindowSeconds: 60,
    history: "permission",
    connectionState: "active",
  });
  const result = await route.request("claim", { history: "required" });
  expect(result.headers.get("X-Channel-History-Access")).toBe("required");
  expect(result.headers.has("X-Channel-History")).toBe(false);
  expect(await result.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
});

it("signals market evidence access or hands over the issued request in a header, never in the claim body", async () => {
  const route = http();
  route.services.claim.mockResolvedValueOnce({
    reservation: null,
    pollWindowSeconds: 60,
    marketEvidence: "permission",
    connectionState: "active",
  });
  const asked = await route.request("claim", { marketEvidence: "required" });
  expect(asked.headers.get("X-Channel-Market-Evidence-Access")).toBe("required");
  expect(asked.headers.has("X-Channel-Market-Evidence")).toBe(false);
  // What the asks are limited to has its own header: an installed extension refuses a member it doesn't know.
  const only = { 101: { printing: "Holofoil", language: "English" } };
  for (const listingsOnly of [undefined, {}, only]) {
    const work = { request: { requestId: "synthetic" }, seller: null };
    route.services.claim.mockResolvedValueOnce({
      reservation: null,
      pollWindowSeconds: 60,
      marketEvidence: { ...work, listingsOnly } as never,
      connectionState: "active",
    });
    const issued = await route.request("claim", { marketEvidence: "granted" });
    expect(JSON.parse(issued.headers.get("X-Channel-Market-Evidence")!)).toEqual(work);
    const limits = issued.headers.get("X-Channel-Market-Evidence-Listings");
    expect(limits === null ? null : JSON.parse(limits)).toEqual(listingsOnly === only ? only : null);
    expect(await issued.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
  }
});

it("signals buyer messaging access in a header without returning a claim-body value", async () => {
  const route = http();
  route.services.claim.mockResolvedValueOnce({
    reservation: null,
    pollWindowSeconds: 60,
    buyerMessages: "permission",
    connectionState: "active",
  });
  const response = await route.request("claim", { buyerMessages: "required" });
  expect(response.headers.get("X-Channel-Buyer-Messages-Access")).toBe("required");
  expect(await response.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
});

it("tells a heartbeat whether the server still holds the connection active", async () => {
  const route = http();
  route.services.claim.mockResolvedValueOnce({ reservation: null, pollWindowSeconds: 60, connectionState: "active" });
  expect((await route.request("claim")).headers.get("X-Channel-Connection-State")).toBe("active");
  route.services.claim.mockResolvedValueOnce({ reservation: null, pollWindowSeconds: 60, connectionState: "inactive" });
  const inactive = await route.request("claim");
  expect(inactive.headers.get("X-Channel-Connection-State")).toBe("inactive");
  expect(await inactive.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
  route.services.claim.mockResolvedValueOnce({
    reservation: null,
    pollWindowSeconds: 60,
    providerWindow: undefined,
    requiredLeaseMs: undefined,
  });
  expect((await route.request("claim")).headers.has("X-Channel-Connection-State")).toBe(false);
});

it("passes only a closed-grammar seller sign-in observation to the claim, and refuses anything else", async () => {
  const route = http();
  const at = "2026-10-07T12:00:00.000Z";
  const claim = (headers: Record<string, string>) => route.request("claim", {}, "connection_test", headers);
  expect((await claim({})).status).toBe(200);
  expect((await claim({ "X-Channel-Seller-Sign-In": `signed-in ${at}` })).status).toBe(200);
  expect((await claim({ "X-Channel-Seller-Sign-In": `signed-out ${at}` })).status).toBe(200);
  // The fixture-era boolean hint is no longer read.
  expect((await claim({ "X-Channel-Sign-In-Recovered": "1" })).status).toBe(200);
  expect(route.services.claim.mock.calls.map((call) => call[4])).toEqual([
    null,
    { state: "signed-in", observedAt: at },
    { state: "signed-out", observedAt: at },
    null,
  ]);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  for (const value of [
    "signed-in",
    "1",
    `signed-in  ${at}`,
    `Signed-In ${at}`,
    `signed-in 2026-10-07T12:00:00Z`,
    `signed-in 2026-02-30T12:00:00.000Z`,
    `signed-in ${future}`,
    "signed-in 0000-01-01T00:00:00.000Z",
    "signed-in 2019-12-31T23:59:59.999Z",
    `signed-in ${at} extra`,
  ]) {
    const response = await claim({ "X-Channel-Seller-Sign-In": value });
    expect(response.status, value).toBe(400);
  }
  expect(route.services.claim).toHaveBeenCalledTimes(4);
});

describe("connector staged run binding on the report route", () => {
  it("routes only a closed { reservationId, seller, stagedRun } body to the bind, leaving reports to the report grammar", () => {
    const seller = "5".repeat(64);
    expect(isConnectorStagedRunBinding({ reservationId: "reservation-1", seller, stagedRun: {} })).toBe(true);
    expect(isConnectorStagedRunBinding({ reservationId: "reservation-1", outcomes: [], runSettlement: null })).toBe(
      false,
    );
    expect(isConnectorStagedRunBinding(null)).toBe(false);
    expect(isConnectorStagedRunBinding([])).toBe(false);
    // A body that claims to bind but carries anything else is refused, never read as a report.
    for (const body of [
      { reservationId: "reservation-1", seller, stagedRun: {}, outcomes: [] },
      { seller, stagedRun: {} },
      { reservationId: "", seller, stagedRun: {} },
      // The signed-in seller is required, and only as the connection-salted digest.
      { reservationId: "reservation-1", stagedRun: {} },
      { reservationId: "reservation-1", seller: null, stagedRun: {} },
      { reservationId: "reservation-1", seller: "5".repeat(63), stagedRun: {} },
      { reservationId: "reservation-1", seller: "F".repeat(64), stagedRun: {} },
    ])
      expect(() => isConnectorStagedRunBinding(body)).toThrow();
  });
});

describe("connector-policy-manual-ingest-parity", () => {
  it("shares ingest defaults and independently names policy keys", () => {
    expect(connectorTransportPolicy.defaultValue).toEqual(connectorPolicyDefaults);
    expect(connectorPolicyDefaults.maxIngestBytes).toBe(manualSyncIngestContract.maxBytes);
    expect(connectorPolicyDefaults.maxIngestRecords).toBe(manualSyncIngestContract.maxRecords);
    expect(Object.keys(connectorPolicyDefaults)).toEqual([...connectorPolicyKeys]);
    expect(
      decodeConnectorPolicy({
        ...connectorPolicyDefaults,
        maxIngestRecords: 1,
        maxOperationsPerClaim: connectorMaxOperations,
      }),
    ).toMatchObject({ maxIngestRecords: 1, maxOperationsPerClaim: 1_000_000 });
  });
  it("pins the ceiling to the actual producer assertion rather than a transport-only fixture", () => {
    const source = readFileSync(new URL("../../outbound-sync/api/store.ts", import.meta.url), "utf8");
    const assertion = source.slice(
      source.indexOf("function assertReserveClaimedOutboundOperationsInput("),
      source.indexOf("async function reserveClaimedOutboundOperations("),
    );
    const match = /input\.maxOperations > ([\d_]+)/.exec(assertion);
    expect(match).not.toBeNull();
    expect(Number(match?.[1]?.replaceAll("_", ""))).toBe(connectorMaxOperations);
  });
  it.each([
    null,
    {},
    { ...connectorPolicyDefaults, unknown: true },
    { ...connectorPolicyDefaults, leaseMs: 59_999 },
    { ...connectorPolicyDefaults, leaseMs: 7_200_001 },
    { ...connectorPolicyDefaults, pollWindowSeconds: 0 },
    { ...connectorPolicyDefaults, maxOperationsPerClaim: 1_000_001 },
    { ...connectorPolicyDefaults, maxIngestBytes: 134_217_729 },
    { ...connectorPolicyDefaults, maxIngestRecords: 1.5 },
    { ...connectorPolicyDefaults, maxIngestRecords: "100" },
  ])("refuses malformed active values: %j", (value) => {
    expect(() => decodeConnectorPolicy(value)).toThrow();
  });
});

describe("connector-feed-malformed-payload", () => {
  it("accepts the real pure parser result without changing it", () => {
    const payload = snapshot();
    const before = JSON.stringify(payload);
    assertDerivedTcgplayerSnapshot(payload, { maxBytes: manualSyncIngestContract.maxBytes, maxRecords: 1 });
    expect(JSON.stringify(payload)).toBe(before);
    assertConnectorInbound(
      { inboundKind: "export", externalReference: "export.v1:abc", payload },
      connectorPolicyDefaults,
    );
  });
  it("refuses raw CSV, refused/staged results and recursive extra fields", () => {
    const payload = snapshot();
    for (const invalid of [
      "csv,text",
      { ...payload, raw: "csv" },
      { ...payload, parsed: { kind: "refused", reason: "empty-export" } },
      { ...payload, parsed: { ...payload.parsed, surface: "staged" } },
      { ...payload, capturedAt: "2026-10-07" },
      { ...payload, fileSha256: "A".repeat(64) },
      { ...payload, parsed: { ...payload.parsed, extra: true } },
      { ...payload, parsed: { ...payload.parsed, parsedRowCount: 2 } },
      { ...payload, parsed: { ...payload.parsed, rows: payload.parsed.rows.map((row) => ({ ...row, extra: true })) } },
      {
        ...payload,
        parsed: {
          ...payload.parsed,
          rows: payload.parsed.rows.map((row) => ({ ...row, referenceColumns: { unlisted: "x" } })),
        },
      },
      {
        ...payload,
        parsed: { ...payload.parsed, rows: payload.parsed.rows.map((row) => ({ ...row, totalQuantity: 1_000_001 })) },
      },
      {
        ...payload,
        parsed: {
          ...payload.parsed,
          rows: payload.parsed.rows.map((row) => ({ ...row, rowNumber: Number.MAX_SAFE_INTEGER + 1 })),
        },
      },
    ]) {
      expect(() =>
        assertDerivedTcgplayerSnapshot(invalid, { maxBytes: manualSyncIngestContract.maxBytes, maxRecords: 1 }),
      ).toThrow();
      expect(() =>
        assertConnectorInbound(
          { inboundKind: "export", externalReference: "export.v1:invalid", payload: invalid },
          connectorPolicyDefaults,
        ),
      ).toThrow();
    }
  });
  it("takes an export with or without its listings with photos, and refuses damaged ones", () => {
    const payload = snapshot();
    const listing = {
      externalId: "C-700",
      productLine: "Pokemon",
      setName: "Example Set",
      productName: "Example Card",
      title: "Example Card",
      number: "4/62",
      conditionText: "Near Mint",
      quantity: 1,
      priceAmountText: "120.00",
      priceAmountMinor: 12_000,
      photoUrl: "https://pictures.example/700.jpg",
      rowNumber: 90,
    };
    const check = (customListings: unknown, maxRecords = 3) =>
      assertDerivedTcgplayerSnapshot(
        { ...payload, parsed: { ...payload.parsed, customListings } },
        { maxBytes: manualSyncIngestContract.maxBytes, maxRecords },
      );
    expect(() => check([])).not.toThrow();
    expect(() => check([listing])).not.toThrow();
    expect(() =>
      check([{ ...listing, conditionText: null, quantity: null, priceAmountMinor: null, photoUrl: null }]),
    ).not.toThrow();
    for (const invalid of [
      null,
      {},
      [{ ...listing, extra: true }],
      [{ ...listing, externalId: "700" }],
      [{ ...listing, externalId: "C-" + "7".repeat(64) }],
      [{ ...listing, quantity: -1 }],
      [{ ...listing, quantity: 1.5 }],
      [{ ...listing, priceAmountMinor: -1 }],
      [{ ...listing, photoUrl: "http://pictures.example/700.jpg" }],
      [{ ...listing, photoUrl: "https://pictures.example/700.jpg?token=private" }],
      [{ ...listing, rowNumber: payload.parsed.rows[0]!.rowNumber }],
      [listing, { ...listing, rowNumber: 91 }],
      [listing, { ...listing, externalId: "C-701" }],
    ])
      expect(() => check(invalid)).toThrow();
    // Both kinds of row count toward the limit of one export.
    expect(() => check([listing], 1)).toThrow();
  });
  it("enforces logical rows, increasing unique row numbers, reference grammar and exact byte ceiling", () => {
    const payload = snapshot();
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    expect(() => assertDerivedTcgplayerSnapshot(payload, { maxBytes: bytes, maxRecords: 1 })).not.toThrow();
    expect(() => assertDerivedTcgplayerSnapshot(payload, { maxBytes: bytes - 1, maxRecords: 1 })).toThrow();
    const two = {
      ...payload,
      parsed: { ...payload.parsed, parsedRowCount: 2, rows: [...payload.parsed.rows, ...payload.parsed.rows] },
    };
    expect(() => assertDerivedTcgplayerSnapshot(two, { maxBytes: bytes * 3, maxRecords: 1 })).toThrow();
    expect(() => assertDerivedTcgplayerSnapshot(two, { maxBytes: bytes * 3, maxRecords: 2 })).toThrow();
    for (const externalReference of ["", "x".repeat(513), "a/b", '{"order":1}', "é"]) {
      expect(() =>
        assertConnectorInbound(
          { inboundKind: "order", externalReference, payload: { version: 1, records: [{}] } },
          connectorPolicyDefaults,
        ),
      ).toThrow();
    }
  });
  it("derives nested acknowledgement grammar from the producer and closes run settlement", () => {
    const valid = {
      reservationId: "cor_1",
      outcomes: [
        {
          operationId: "cop_1",
          attemptId: "coa_1",
          claimGeneration: 1,
          desiredStateSequence: 1,
          outcome: { kind: "outcome-unknown" },
        },
      ],
    };
    expect(() => assertConnectorReport(valid)).not.toThrow();
    for (const invalid of [
      { ...valid, extra: true },
      { ...valid, outcomes: [{ ...valid.outcomes[0], desiredStateSequence: 0 }] },
      { ...valid, outcomes: [{ ...valid.outcomes[0], outcome: { kind: "outcome-unknown", extra: true } }] },
      { ...valid, runSettlement: { context: { extra: true } } },
    ])
      expect(() => assertConnectorReport(invalid)).toThrow();
  });
  it("connector-settlement-wire-contract: validates every branch without changing context-free fields", () => {
    const runSettlement = {
      runId: "run_test",
      expectedRunRevision: 1,
      stagedReadback: null,
      fromState: "claimed",
      toState: "applied",
      verificationSnapshotId: "snapshot_test",
      verificationSnapshotGeneration: 1,
      uploadAttemptedAt: "2026-10-07T12:00:00Z",
      uploadFileName: "synthetic.csv",
      importSummary: {
        fileName: "synthetic.csv",
        dateImportedText: "October 7",
        numberOfProducts: 1,
        recordedAt: "2026-10-07T12:00:00Z",
      },
    } satisfies ConnectorRunSettlement;
    const report: ConnectorReport = { reservationId: "cor_test", outcomes: [], runSettlement };
    const bytes = JSON.stringify(report);
    expect(() => assertConnectorReport(report)).not.toThrow();
    expect(JSON.stringify(report)).toBe(bytes);
    assertConnectorRunSettlement(runSettlement);
    const nullable = {
      ...runSettlement,
      expectedRunRevision: 0,
      stagedReadback: null,
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
    };
    for (const fromState of ["composed", "claimed", "awaiting-verification"] as const) {
      for (const toState of [
        "applied",
        "validation-rejected",
        "application-unknown",
        "superseded",
        "stale-basis",
        "abandoned",
      ] as const) {
        const branch = { ...nullable, fromState, toState };
        const before = JSON.stringify(branch);
        assertConnectorRunSettlement(branch);
        expect(JSON.stringify(branch)).toBe(before);
      }
    }
    assertConnectorRunSettlement({
      ...runSettlement,
      runId: "x".repeat(512),
      expectedRunRevision: Number.MAX_SAFE_INTEGER,
      verificationSnapshotId: "x".repeat(512),
      verificationSnapshotGeneration: Number.MAX_SAFE_INTEGER,
      uploadFileName: "x".repeat(512),
      importSummary: {
        ...runSettlement.importSummary,
        fileName: "x".repeat(512),
        dateImportedText: "x".repeat(512),
        numberOfProducts: Number.MAX_SAFE_INTEGER,
      },
    });
    for (const key of Object.keys(runSettlement)) {
      const missing = Object.fromEntries(Object.entries(runSettlement).filter(([name]) => name !== key));
      expect(() => assertConnectorRunSettlement(missing), key).toThrow();
    }
    for (const key of Object.keys(runSettlement.importSummary)) {
      const missing = Object.fromEntries(Object.entries(runSettlement.importSummary).filter(([name]) => name !== key));
      expect(() => assertConnectorRunSettlement({ ...runSettlement, importSummary: missing }), key).toThrow();
    }
    for (const invalid of [
      null,
      [],
      {},
      { ...runSettlement, context: null },
      {
        ...runSettlement,
        context: { tenantId: "tnt_test", audit: { forAccountId: "acc_test", performedByUserId: "usr_test" } },
      },
      ...["tenantId", "audit", "trace", "claimant", "unknown"].map((key) => ({ ...runSettlement, [key]: "forged" })),
      { ...runSettlement, fromState: "applied" },
      { ...runSettlement, toState: "claimed" },
      { ...runSettlement, runId: 1 },
      { ...runSettlement, runId: "" },
      { ...runSettlement, runId: "bad\u0000" },
      { ...runSettlement, runId: "\ud800" },
      { ...runSettlement, uploadAttemptedAt: "2026-10-07" },
      { ...runSettlement, uploadAttemptedAt: "2026-10-07T12:00:00" },
      { ...runSettlement, uploadAttemptedAt: `2026-10-07T12:00:00.${"0".repeat(512)}Z` },
      { ...runSettlement, expectedRunRevision: Number.MAX_SAFE_INTEGER + 1 },
      ...[-1, 0.5, "1", null, NaN].map((expectedRunRevision) => ({ ...runSettlement, expectedRunRevision })),
      ...[0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((verificationSnapshotGeneration) => ({
        ...runSettlement,
        verificationSnapshotGeneration,
      })),
      { ...runSettlement, verificationSnapshotId: "x".repeat(513) },
      { ...runSettlement, uploadFileName: "x".repeat(513) },
      { ...runSettlement, importSummary: { ...runSettlement.importSummary, numberOfProducts: "1" } },
      { ...runSettlement, importSummary: { ...runSettlement.importSummary, extra: true } },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((numberOfProducts) => ({
        ...runSettlement,
        importSummary: { ...runSettlement.importSummary, numberOfProducts },
      })),
      ...["fileName", "dateImportedText"].map((key) => ({
        ...runSettlement,
        importSummary: { ...runSettlement.importSummary, [key]: "x".repeat(513) },
      })),
      { ...runSettlement, importSummary: { ...runSettlement.importSummary, recordedAt: "2026-10-07" } },
      {
        ...runSettlement,
        importSummary: { ...runSettlement.importSummary, recordedAt: `2026-10-07T12:00:00.${"0".repeat(512)}Z` },
      },
      { ...runSettlement, importSummary: { ...runSettlement.importSummary, context: null } },
    ]) {
      expect(() => assertConnectorRunSettlement(invalid)).toThrow();
      expect(() => assertConnectorReport({ ...report, runSettlement: invalid })).toThrow();
    }
  });
  it("bounds opaque order content without interpreting consumer fields", () => {
    const payload = { version: 1, records: [{ order: { revision: 2, customer: ["synthetic", null, true] } }] };
    const envelope = { inboundKind: "order", externalReference: "order.v1:revision-2", payload };
    const before = JSON.stringify(envelope);
    expect(() => assertConnectorInbound(envelope, connectorPolicyDefaults)).not.toThrow();
    expect(JSON.stringify(envelope)).toBe(before);
    for (const record of [
      { field: "unsafe\u0000scalar" },
      { field: "\ud800" },
      { field: Number.MAX_SAFE_INTEGER + 1 },
      { constructor: "unsafe" },
      { field: Infinity },
      { field: "x".repeat(513) },
    ])
      expect(() =>
        assertConnectorInbound(
          { ...envelope, payload: { version: 1, records: [record] } },
          { ...connectorPolicyDefaults, maxIngestBytes: 512 },
        ),
      ).toThrow();
    expect(() =>
      assertConnectorInbound(
        { ...envelope, payload: { version: 1, records: [{}, {}] } },
        { ...connectorPolicyDefaults, maxIngestRecords: 1 },
      ),
    ).toThrow();
  });
});

describe("connector-feed-audit-completeness", () => {
  it("streams a producer-maximum member without a smaller response cap or identity substitution", async () => {
    const h = http();
    const draft = {
      channelListingId: "l".repeat(128),
      listingRevision: Number.MAX_SAFE_INTEGER,
      title: "x".repeat(4096),
      description: "x".repeat(100_000),
      categoryKey: "x".repeat(256),
      conditionKey: "x".repeat(256),
      price: { amountMinor: Number.MAX_SAFE_INTEGER, currency: "USD" },
      quantity: 1_000_000,
      attributes: Array.from({ length: 200 }, (_, index) => ({
        key: String(index).padEnd(256, "x"),
        value: "x".repeat(4096),
      })),
    };
    assertChannelPublicationDraft(draft);
    const providerIdentity = { providerKey: "tcgplayer", environment: "sandbox" as const };
    const reservation: ClaimedOperationReservation = {
      reservationId: "cor_max",
      connectionId: "connection_test",
      providerIdentity,
      claimant: { claimantKind: "connector", claimantId: "pair_test" },
      reservedAt: "2026-10-07T12:00:00Z",
      leaseExpiresAt: "2026-10-07T12:30:00Z",
      operations: [
        {
          operationId: "cop_max",
          attemptId: "coa_max",
          claimGeneration: Number.MAX_SAFE_INTEGER,
          connectionId: "connection_test",
          providerIdentity,
          channelListingId: draft.channelListingId,
          listingId: "listing_max",
          operationKind: "publish",
          listingRevision: draft.listingRevision,
          desiredStateSequence: Number.MAX_SAFE_INTEGER,
          payload: { kind: "draft", draft },
          payloadDigest: "a".repeat(64),
          sourceOccurredAt: "2026-10-07T12:00:00Z",
          enqueuedAt: "2026-10-07T12:00:00Z",
        },
      ],
    };
    h.services.claim.mockResolvedValue({ reservation, pollWindowSeconds: 3600, connectionState: "active" });
    const response = await h.request("claim");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reservation, pollWindowSeconds: 3600 });
    expect(h.query).toHaveBeenCalledTimes(1);
  });
  it.each([connectorPolicyDefaults.maxOperationsPerClaim, 1])(
    "refuses a report above the resolved policy byte bound (%i operations) before calling the service",
    async (maxOperationsPerClaim) => {
      const h = http();
      h.services.resolveTransportPolicy.mockResolvedValue({ ...connectorPolicyDefaults, maxOperationsPerClaim });
      const bound = maxOperationsPerClaim * 16_384 + 65_536 + 1_048_576;
      const response = await h.request("report", "x".repeat(bound - 1));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "report-refused", reason: "invalid-input" });
      expect(h.services.report).not.toHaveBeenCalled();
      expect(h.query).toHaveBeenCalledTimes(1);
    },
  );
  it.each([connectorPolicyDefaults.maxOperationsPerClaim, 1])(
    "passes a report at the resolved policy byte bound (%i operations) to the service",
    async (maxOperationsPerClaim) => {
      const h = http();
      h.services.resolveTransportPolicy.mockResolvedValue({ ...connectorPolicyDefaults, maxOperationsPerClaim });
      const bound = maxOperationsPerClaim * 16_384 + 65_536 + 1_048_576;
      const value = "x".repeat(bound - 2);
      const response = await h.request("report", value);
      expect(response.status).toBe(200);
      expect(h.services.report).toHaveBeenCalledExactlyOnceWith(
        { token: "sentinel-token", connectionId: "connection_test" },
        value,
        expect.any(Function),
      );
      expect(h.query).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["ingest", "report"])(
    "reads no %s body for a credential this connection does not know",
    async (operation) => {
      const h = http();
      h.services.verifyCredential.mockRejectedValue(new ConnectorPairingError("invalid-credential"));
      const pull = vi.fn<(controller: ReadableStreamDefaultController<Uint8Array>) => void>((controller) =>
        controller.enqueue(new Uint8Array(1024)),
      );
      const response = await h.send(operation, new ReadableStream({ pull }, { highWaterMark: 0 }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "authorization-refused" });
      expect(pull).not.toHaveBeenCalled();
      expect(h.services.verifyCredential).toHaveBeenCalledExactlyOnceWith({
        token: "sentinel-token",
        connectionId: "connection_test",
      });
      expect(h.services[operation as "ingest" | "report"]).not.toHaveBeenCalled();
      expect(h.query.mock.calls[0]?.[1]?.slice(1, 6)).toEqual([
        null,
        null,
        operation,
        "refused",
        "authorization-refused",
      ]);
    },
  );
  it.each(["ingest", "report"])(
    "returns byte-identical %s success without a replay discriminator and audits once per call",
    async (operation) => {
      const h = http();
      const first = await h.request(operation);
      const repeat = await h.request(operation);
      expect(first.status).toBe(operation === "ingest" ? 202 : 200);
      expect(repeat.status).toBe(first.status);
      expect(await first.text()).toBe("{}");
      expect(await repeat.text()).toBe("{}");
      expect([...first.headers]).toEqual([...repeat.headers]);
      expect(first.headers.get("X-Channel-Server-Time")).toBeNull();
      expect(h.query).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(h.query.mock.calls)).not.toContain("sentinel-token");
    },
  );
  it("acknowledges a timed report without changing its body or exposing a replay discriminator", async () => {
    const h = http();
    const response = await h.request("report", {}, "connection_test", { "X-Channel-Server-Time": "requested" });
    const time = response.headers.get("X-Channel-Server-Time")!;
    expect(new Date(time).toISOString()).toBe(time);
    expect(await response.text()).toBe("{}");
  });
  it.each([
    "reservation-expired",
    "reservation-membership-mismatch",
    "stale-fence",
    "run-settlement-unavailable",
    "invalid-input",
  ] as const)("preserves the closed producer refusal %s", async (reason) => {
    const h = http();
    h.services.report.mockRejectedValue(new OutboundSyncError(reason, "raw-secret-sentinel"));
    const response = await h.request("report");
    expect(response.status).toBe(reason === "invalid-input" ? 400 : 409);
    expect(await response.json()).toEqual({ code: "report-refused", reason });
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.query.mock.calls)).not.toContain("raw-secret-sentinel");
  });
  it("advertises the required lease without changing the empty claim envelope", async () => {
    const h = http();
    h.services.claim.mockResolvedValue({
      reservation: null,
      pollWindowSeconds: 60,
      requiredLeaseMs: 2_700_000,
      connectionState: "active",
    });
    const response = await h.request("claim");
    expect(response.headers.get("X-Channel-Required-Lease-Ms")).toBe("2700000");
    const serverTime = response.headers.get("X-Channel-Server-Time")!;
    expect(new Date(serverTime).toISOString()).toBe(serverTime);
    expect(await response.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
  });
  it("returns a value-free 401 when the stored claim credential is invalidated by Unpair", async () => {
    const h = http();
    h.services.claim.mockRejectedValue(new ConnectorPairingError("invalid-credential"));
    const response = await h.request("claim");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ code: "invalid-credential" });
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0]?.[1]?.slice(1, 6)).toEqual([null, null, "claim", "refused", "authorization-refused"]);
  });
  it("keeps verified claim authority refusals at 403", async () => {
    const h = http();
    h.services.claim.mockImplementation(async (_input, _value, identify) => {
      identify({ connectionId: "connection_test", pairingId: "pair_test" });
      throw new ConnectorPairingError("authorization-refused");
    });
    const response = await h.request("claim");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "authorization-refused" });
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0]?.[1]?.slice(1, 6)).toEqual([
      "connection_test",
      "pair_test",
      "claim",
      "refused",
      "authorization-refused",
    ]);
  });
  it("keeps invalid claims at 400", async () => {
    const h = http();
    h.services.claim.mockRejectedValue(new ConnectorPairingError("invalid-request"));
    const response = await h.request("claim");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "invalid-input" });
    expect(h.query).toHaveBeenCalledTimes(1);
  });
  it.each(["claim", "ingest", "report"] as const)("hides foreign and nonexistent %s targets", async (operation) => {
    const h = http();
    h.services[operation]
      .mockRejectedValueOnce(new ConnectorPairingError("invalid-credential"))
      .mockRejectedValueOnce(new ConnectorPairingError("connection-not-found"));
    const first = await h.request(operation, {}, "foreign_connection");
    const second = await h.request(operation, {}, "nonexistent_connection");
    expect(first.status).toBe(operation === "claim" ? 401 : 403);
    expect(second.status).toBe(first.status);
    expect([...second.headers]).toEqual([...first.headers]);
    expect(await first.text()).toBe(await second.text());
    expect(h.query).toHaveBeenCalledTimes(2);
    for (const [, params] of h.query.mock.calls) expect(params?.slice(1, 3)).toEqual([null, null]);
  });
  it.each(["claim", "ingest"] as const)(
    "does not acknowledge or leak a failed required %s audit",
    async (operation) => {
      const h = http();
      const logs = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        if (operation === "claim") h.services.claim.mockRejectedValue(new ConnectorPairingError("invalid-credential"));
        h.query.mockRejectedValue(new Error("audit-secret-sentinel"));
        const response = await h.request(operation);
        expect(response.status).toBe(503);
        expect(await response.text()).toBe('{"code":"unavailable"}');
        expect(h.query).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(logs.mock.calls)).not.toContain("audit-secret-sentinel");
      } finally {
        logs.mockRestore();
      }
    },
  );
  it.each([
    [new OutboundSyncError("execution-mode-mismatch", "raw-secret-sentinel"), "execution-mode-mismatch"],
    [Object.assign(new Error("raw-secret-sentinel"), { code: "55P03" }), "55P03"],
    [
      new Error("raw-secret-sentinel", { cause: Object.assign(new Error("raw"), { code: "ECONNREFUSED" }) }),
      "ECONNREFUSED",
    ],
    [Object.assign(new Error("raw-secret-sentinel"), { code: "raw secret sentinel" }), "unexpected"],
  ])("logs which error an unavailable answer stands for, never its text", async (failure, error) => {
    const h = http();
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      h.services.claim.mockImplementation(async (_input, _value, identify) => {
        identify({ connectionId: "connection_test", pairingId: "pair_test" });
        throw failure;
      });
      expect((await h.request("claim")).status).toBe(503);
      expect(logs.mock.calls).toEqual([
        [
          "[channels] a connector request was answered as unavailable",
          { route: "claim", connectionId: "connection_test", error, kind: failure.constructor.name },
        ],
      ]);
    } finally {
      logs.mockRestore();
    }
  });
  it("bounds unknown failures without logging their exception message", async () => {
    const h = http();
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.services.claim.mockRejectedValue(new Error("raw-secret-sentinel"));
      const response = await h.request("claim");
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"code":"unavailable"}');
      expect(JSON.stringify([h.query.mock.calls, logs.mock.calls])).not.toContain("raw-secret-sentinel");
      expect(h.query).toHaveBeenCalledTimes(1);
    } finally {
      logs.mockRestore();
    }
  });
});
