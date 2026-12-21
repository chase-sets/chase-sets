import { createServer } from "node:http";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { marketEvidenceSellerDigest } from "../domain/market-evidence";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { browserPayloadDigest, type ConnectorExecutor } from "../domain/operation-protocol";
import { stagedImportReadUrls } from "../domain/tcgplayer-staged-import-qualification";
import { backgroundFixture } from "./connector-background-test-support";
import { floorFixture, validationRejectedResult } from "./staged-import-floor-test-support";
import { mutatedStagedImport } from "./coordinator-mutation-support";

const header = ["TCGplayer Id", "Condition", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];
const records = ["101,Near Mint,private-sentinel,3,0,1.15", "102,Near Mint,unchanged,1,0,1.00"];
/** The one Staged read a basis makes, as the stand-in logs it: no bearer token and no cookie header of ours. */
const basisCall = "GET|/Admin/Pricing/DownloadStagedInventoryExportCSV||";
const sellerKey = "stand-in-seller-key";
let reader: ReturnType<typeof stagedImportReadUrls>;
let body: string;
/** Staged reads only; the identity reads are counted in `identity.reads`. */
let calls: string[];
let status: number;
/** How the Staged export is framed: with its length (the default), without one, or compressed. */
let framing: "length" | "chunked" | "gzip" | "brotli";
let identity: { status: number; sellerKey: string | null; reads: number };
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/account/auth-detail") {
    identity.reads += 1;
    res.writeHead(identity.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ seller: identity.sellerKey === null ? {} : { sellerKey: identity.sellerKey } }));
    return;
  }
  calls.push([req.method, path, req.headers.authorization, req.headers.cookie].join("|"));
  if (framing === "chunked") {
    res.writeHead(status, { "Content-Type": "text/csv" });
    res.write(body);
    res.end();
    return;
  }
  const bytes =
    framing === "gzip" ? gzipSync(body) : framing === "brotli" ? brotliCompressSync(body) : Buffer.from(body);
  res.writeHead(status, {
    "Content-Type": "text/csv",
    "Content-Length": String(bytes.byteLength),
    ...(framing === "gzip" ? { "Content-Encoding": "gzip" } : {}),
    ...(framing === "brotli" ? { "Content-Encoding": "br" } : {}),
  });
  res.end(bytes);
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback-unavailable");
  reader = stagedImportReadUrls(`http://127.0.0.1:${address.port}`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function fixture(rows = records, invalidTargets = false, create = createConnectorOperationCoordinator) {
  calls = [];
  status = 200;
  framing = "length";
  identity = { status: 200, sellerKey, reads: 0 };
  // Every record ends with CRLF, the last one included.
  body = [header.join(","), ...rows].join("\r\n") + "\r\n";
  const f = await floorFixture([1], ["read"]);
  let first = f.claim.operations[0]!;
  if (invalidTargets && first.payload.kind === "draft") {
    const payload = {
      ...first.payload,
      draft: { ...first.payload.draft, price: { amountMinor: 100, currency: "CAD" } },
    };
    first = { ...first, payload, payloadDigest: await browserPayloadDigest(payload) };
  }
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
    maxRows: 250,
    /** The seller the server has bound to the connection; null is a connection with none confirmed. */
    seller: (await marketEvidenceSellerDigest(f.input.connectionId, sellerKey)) as string | null,
    staleAfterRead: false,
    wrongPairing: false,
    changedAfterWait: false,
    earlyWake: false,
    authorityStatus: 200,
    oversizedAuthority: false,
    reportFailure: false,
    inventoryHold: null as string | null,
  };
  const windows: { phase: string; cooldownMs: number }[] = [];
  // Every claim, whether it was a provider-window claim, and the sign-in observation it carried.
  const claimLog: { window: boolean; observed: string | null }[] = [];
  const wait = async (ms: number) => f.advance(ms - Number(settings.earlyWake));
  const prepare = vi.fn<ConnectorExecutor["prepare"]>(async (unit, run) => {
    if (!run) throw new Error("missing-automatic-run");
    const prepared = await f.executor.prepare(unit);
    if (!prepared.ready || !prepared.stagedImport || !f.plan) throw new Error("missing-fixture-plan");
    const batch = { batchDigest: run.batchDigest, composedRows: run.composedRows.length };
    return {
      ready: true,
      stagedImport: { ...batch, plan: { ...f.plan, ...batch, requests: batch.composedRows ? f.plan.requests : [] } },
    };
  });
  // Exercise the real coordinator but end at the existing pre-mutation refusal.
  const dispatchOnce = vi.fn<ConnectorExecutor["dispatchOnce"]>(async (unit) =>
    validationRejectedResult(unit, f.settlement),
  );
  /** Where the executor's qualification says to read; a test may point it elsewhere. */
  const basisReader = { ...reader, header };
  const executor: ConnectorExecutor = {
    ...f.executor,
    prepare,
    dispatchOnce,
    stagedBasis: basisReader,
  };
  const request = vi.fn(async (req: Request) => {
    if (req.url === reader.url || req.url === reader.identityUrl) return fetch(req);
    if (settings.reportFailure && req.url.endsWith("/report")) return new Response(null, { status: 503 });
    if (req.url.endsWith("/claim")) {
      const entry = (await req.clone().json()).providerWindow;
      claimLog.push({ window: Boolean(entry), observed: req.headers.get("X-Channel-Seller-Sign-In") });
      if (entry) windows.push(entry);
      else if (settings.inventoryHold !== null)
        return Response.json(
          { reservation: null, pollWindowSeconds: 120 },
          { headers: { "X-Channel-Inventory-Hold": settings.inventoryHold } },
        );
    }
    if (new URL(req.url).searchParams.has("basis")) {
      if (settings.authorityStatus !== 200) return new Response(null, { status: settings.authorityStatus });
      const dispatch = await (await f.request(req)).json();
      if (settings.changedAfterWait && f.ports.clock.monotonic() > 0) dispatch.policy.revision = "a".repeat(64);
      if (settings.wrongPairing) dispatch.pairingId = "changed";
      if (settings.staleAfterRead && calls.length) members[0]!.current = false;
      if (settings.oversizedAuthority)
        return new Response(
          " ".repeat(20000) + JSON.stringify({ dispatch, maxRows: settings.maxRows, members, seller: settings.seller }),
        );
      return Response.json({ dispatch, maxRows: settings.maxRows, members, seller: settings.seller });
    }
    return f.request(req);
  });
  const coordinator = create({
    ...f.ports,
    storeStandIn: new URL(reader.url).origin,
    request,
    wait,
    executors: [executor],
  });
  return {
    ...f,
    members,
    settings,
    basisReader,
    windows,
    claimLog,
    request,
    prepare,
    dispatchOnce,
    run: () => coordinator.coordinate(f.input),
  };
}

describe("automatic Staged reservation preparation", () => {
  it("keeps a hold through waiting and empty claims until the server explicitly clears it", async () => {
    const f = backgroundFixture("paired-idle");
    const stagedHold = {
      heldListings: 1,
      summary: "1 listing on hold. A listing isn't linked to TCGplayer yet.",
      nextAction: "We'll check the link again automatically.",
    };
    vi.mocked(f.ports.transport.coordinate!).mockResolvedValueOnce({
      outcome: "ok",
      stagedHold,
    });
    await f.alarm("connector-work");
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", stagedHold });
    expect(f.ports.action.setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ stagedHold }));
    vi.mocked(f.ports.transport.coordinate!).mockResolvedValueOnce({
      outcome: "ok",
      waitingForWindow: true,
      inventoryClear: true,
    });
    await f.alarm("connector-work");
    expect((await f.background.status()).stagedHold).toEqual(stagedHold);
    await f.alarm("connector-work");
    expect((await f.background.status()).stagedHold).toEqual(stagedHold);
    vi.mocked(f.ports.transport.coordinate!).mockResolvedValueOnce({ outcome: "ok", inventoryClear: true });
    await f.alarm("connector-work");
    expect((await f.background.status()).stagedHold).toBeUndefined();
  });
  // A held connection whose next readback answers `readback` (a status, or a 200 body), then two more ordinary polls.
  async function afterHold(readback: number | string, create = createConnectorOperationCoordinator) {
    const f = await fixture(records, false, create);
    f.settings.inventoryHold = "signIn:3";
    expect((await f.run()).stagedHold).toMatchObject({
      heldListings: 3,
      nextAction: "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    });
    f.settings.inventoryHold = "none";
    expect((await f.run()).inventoryClear).toBe(true);
    // Nothing observed yet, so nothing reported.
    expect(f.claimLog.map(({ observed }) => observed)).toEqual([null, null]);
    expect(calls).toEqual([]);
    const before = f.claimLog.length;
    f.settings.inventoryHold = null;
    if (typeof readback === "number") status = readback;
    else body = readback;
    await f.run();
    expect(calls).toHaveLength(1);
    f.settings.inventoryHold = "none";
    await f.run();
    await f.run();
    return { log: f.claimLog.slice(before), reservedAt: f.claim.reservedAt };
  }
  it("reports a signed-in readback on every later work claim, stamped with its reservation's server time", async () => {
    const { log, reservedAt } = await afterHold(200);
    const observed = `signed-in ${new Date(reservedAt).toISOString()}`;
    expect(log.some(({ window }) => window)).toBe(true);
    // Provider-window claims never carry it; every work claim after the readback does.
    expect(log.filter(({ window }) => window).every(({ observed }) => observed === null)).toBe(true);
    const work = log.filter(({ window }) => !window).map(({ observed }) => observed);
    expect(work.length).toBeGreaterThanOrEqual(3);
    expect(work).toEqual([null, ...work.slice(1).map(() => observed)]);
    // Control: on every claim, the readback's own window completion would carry it.
    const anyClaim = mutatedStagedImport({
      coordinator: [
        [
          "            ...headers,",
          '            ...headers,\n            ...(action === "claim" ? sellerSignIn(input).header() : {}),',
        ],
      ],
    });
    const control = await afterHold(200, anyClaim.createConnectorOperationCoordinator);
    expect(control.log.some(({ window, observed: carried }) => window && carried === observed)).toBe(true);
  });
  it("reports a signed-out readback as signed out, never as signed in", async () => {
    const { log, reservedAt } = await afterHold(401);
    const work = log.filter(({ window }) => !window).map(({ observed }) => observed);
    expect(work.length).toBeGreaterThanOrEqual(3);
    expect(work).toEqual([null, ...work.slice(1).map(() => `signed-out ${new Date(reservedAt).toISOString()}`)]);
  });
  it("records no observation until the readback parsed and proved its rows", async () => {
    const unproven = {
      empty: "",
      signInPage: "<!DOCTYPE html><html><body><form action=/login>Sign in</form></body></html>",
      // The last record has no terminator, so nothing shows the body was not cut there.
      unterminated: [header.join(","), ...records].join("\r\n"),
    };
    const observed = async (create?: typeof createConnectorOperationCoordinator) => {
      const seen: Record<string, (string | null)[]> = {};
      for (const [name, readback] of Object.entries(unproven))
        seen[name] = (await afterHold(readback, create)).log.map(({ observed }) => observed);
      return seen;
    };
    for (const claims of Object.values(await observed())) expect(claims.every((value) => value === null)).toBe(true);
    // Control: marking signed in before validating the streamed rows reports all three.
    const early = mutatedStagedImport({
      basis: [
        [
          "    let pre: TcgplayerStagedImportReadback;\n",
          "    await ports.signedIn?.(true);\n    let pre: TcgplayerStagedImportReadback;\n",
        ],
      ],
    });
    for (const claims of Object.values(await observed(early.createConnectorOperationCoordinator)))
      expect(claims.some((value) => value?.startsWith("signed-in "))).toBe(true);
  });
  it.each(["", "signIn", "signIn:0", "signIn:01", "unknown:1", "signIn:1:extra", "signIn:2147483648", "signIn:1.5"])(
    "refuses malformed inventory status %j",
    async (inventory) => {
      const f = await fixture();
      f.settings.inventoryHold = inventory;
      expect((await f.run()).outcome).toBe("protocol-violation");
      expect(calls).toEqual([]);
    },
  );
  it("reports every invalid target without reading inventory", async () => {
    const f = await fixture(records, true);
    expect((await f.run()).stagedHold?.heldListings).toBe(2);
    expect(
      JSON.parse(f.reports[0]!).outcomes.map((item: { outcome: { reason: string } }) => item.outcome.reason),
    ).toEqual(["staged-invalid", "staged-invalid"]);
    expect(calls).toEqual([]);
  });
  it("does not let a restored hold hide an unacknowledged report", async () => {
    const f = await fixture();
    f.settings.reportFailure = true;
    f.members[1]!.externalListingId = null;
    expect((await f.run()).outcome).toBe("unknown");
    f.settings.inventoryHold = "signIn:1";
    expect(await f.run()).toMatchObject({ outcome: "unknown", stagedHold: { heldListings: 1 } });
  });
  it("returns every missing listing after just one export", async () => {
    const f = await fixture(["103,Near Mint,c,1,0,1.00"]);
    expect((await f.run()).stagedHold?.heldListings).toBe(2);
    expect(
      JSON.parse(f.reports[0]!).outcomes.map((item: { outcome: { reason: string } }) => item.outcome.reason),
    ).toEqual(["staged-absent", "staged-absent"]);
    expect(calls).toHaveLength(1);
  });
  it("uses the paired, paced worker to compare every linked SKU and prepares only changed rows", async () => {
    const f = await fixture();
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(calls).toEqual([basisCall]);
    // The seller is identified once, immediately before the one Staged read.
    expect(identity.reads).toBe(1);
    expect(f.ports.clock.monotonic()).toBe(60_000);
    expect(f.windows).toMatchObject([
      { phase: "begin", cooldownMs: 60_000 },
      { phase: "complete", cooldownMs: 60_000 },
    ]);
    expect(f.prepare).toHaveBeenCalledOnce();
    const run = f.prepare.mock.calls[0]![1]!;
    expect(run).toMatchObject({
      connectionId: f.input.connectionId,
      pairingId: "pairing-1",
      reservationId: f.claim.reservationId,
      members: [
        { operationId: "operation-1", basisTotalQuantity: 3, basisPriceAmountMinor: 115, desiredStateSequence: 1 },
        { operationId: "operation-2", csvRow: null },
      ],
      composedRows: [
        { "TCGplayer Id": "101", Title: "private-sentinel", "Add to Quantity": "-2", "TCG Marketplace Price": "1.00" },
      ],
    });
    expect(f.dispatchOnce).toHaveBeenCalledOnce();
    expect(JSON.stringify([f.reports, await f.journal.read(f.input.connectionId)])).not.toContain("private-sentinel");
  });
  it("composes around a seller's C- row instead of holding the export as incomplete", async () => {
    const f = await fixture([...records, "C-4242,Near Mint,seller-photo-listing,0,0,3.00"]);
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.composedRows).toEqual([
      expect.objectContaining({ "TCGplayer Id": "101", "Add to Quantity": "-2" }),
    ]);
    expect(f.dispatchOnce).toHaveBeenCalledOnce();
    expect(calls).toEqual([basisCall]);
  });
  it("composes the same basis and delta against a 5,000-row export", async () => {
    const largeRows = [
      ...records,
      ...Array.from({ length: 4_998 }, (_, index) => `${index + 1000},Near Mint,unchanged,1,0,1.00`),
    ];
    const f = await fixture(largeRows);
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.composedRows).toHaveLength(1);
    expect(f.dispatchOnce).toHaveBeenCalledOnce();
    expect(calls).toEqual([basisCall]);
  });
  it.each(["changedAfterWait", "earlyWake", "oversizedAuthority"] as const)("never reads after %s", async (reason) => {
    const f = await fixture();
    f.settings[reason] = true;
    expect((await f.run()).stagedHold).toBeDefined();
    expect(calls).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it("reserves lease time for both the paced basis and the later bracket", async () => {
    const f = await fixture();
    f.setNow(Date.parse(f.claim.leaseExpiresAt) - 650_000);
    expect((await f.run()).stagedHold?.summary).toContain("enough time");
    expect(calls).toEqual([]);
    expect(f.ports.clock.monotonic()).toBe(0);
  });
  it("distinguishes expired Chase Sets authorization from a changed seller", async () => {
    const f = await fixture();
    f.settings.authorityStatus = 401;
    expect((await f.run()).stagedHold?.nextAction).toBe("Reconnect the TCGplayer connector.");
    expect(calls).toEqual([]);
  });
  it("never reads without a claim", async () => {
    const f = await fixture();
    f.claims.length = 0;
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(calls).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledOnce();
  });
  it("shows one recovery action on sign-in loss and makes no second request", async () => {
    const f = await fixture();
    status = 401;
    expect((await f.run()).stagedHold).toEqual({
      heldListings: 2,
      summary: "All automatic TCGplayer inventory changes are paused. TCGplayer needs you to sign in.",
      nextAction: "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    });
    expect(calls).toHaveLength(1);
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it("does not generate submissions for a matching basis", async () => {
    const f = await fixture(["101,Near Mint,ok,1,0,1", records[1]!]);
    await f.run();
    expect(f.prepare.mock.calls[0]![1]!.composedRows).toEqual([]);
    expect(calls).toEqual([basisCall]);
    expect(f.starts).toEqual([]);
  });
  it.each([
    "new SKU",
    "duplicate",
    "stale sequence",
    "wrong seller",
    "cap",
    "a server limit above one micro-batch",
    "wrong digest",
  ] as const)("holds all members before a provider request: %s", async (reason) => {
    const f = await fixture();
    if (reason === "new SKU") f.members[1]!.externalListingId = null;
    if (reason === "duplicate") f.members[1]!.externalListingId = f.members[0]!.externalListingId;
    if (reason === "stale sequence") f.members[1]!.desiredStateSequence = "99";
    if (reason === "wrong seller") f.settings.wrongPairing = true;
    if (reason === "cap") f.settings.maxRows = 1;
    if (reason === "a server limit above one micro-batch") f.settings.maxRows = 251;
    if (reason === "wrong digest") f.members[1]!.payloadDigest = "a".repeat(64);
    const hold = (await f.run()).stagedHold;
    expect(hold?.nextAction).toBeTruthy();
    if (reason === "duplicate") expect(hold?.nextAction).toBe("Review your listings in Chase Sets.");
    if (reason === "new SKU") {
      expect(hold?.heldListings).toBe(1);
      expect(
        JSON.parse(f.reports[0]!).outcomes.map((item: { outcome: { reason: string } }) => item.outcome.reason),
      ).toEqual(["claimant-cancelled", "staged-unlinked"]);
    }
    expect(calls).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(JSON.parse(f.reports[0]!).outcomes).toMatchObject([
      { outcome: { kind: "abandoned" } },
      { outcome: { kind: "abandoned" } },
    ]);
  });
  it.each([
    ["absent", records.slice(0, 1), "couldn't match a listing"],
    ["pending", [records[0]!, "102,Near Mint,b,1,-1,1.00"], "pending quantity changes"],
    ["nonmember pending", [...records, "103,Near Mint,c,1,1,1.00"], "pending quantity changes"],
    [
      "oversize",
      [records[0]!, "102,Near Mint," + "x".repeat(16_777_216) + ",1,0,1.00"],
      "limit of 100,000 listings or a 16 MiB",
    ],
    [
      "too many rows",
      Array.from({ length: 100_001 }, (_, i) => i + 101 + ",Near Mint,b,1,0,1.00"),
      "limit of 100,000 listings or a 16 MiB",
    ],
    ["no final terminator", records, "couldn't verify all"],
    ["no declared length", records, "couldn't verify all"],
    ["another encoding", records, "couldn't verify all"],
    ["no rows", [], "couldn't verify all"],
    ["schema", records, "couldn't check TCGplayer inventory"],
    ["desired changed", records, "seller or listing details changed"],
  ] as const)("returns no partial run: %s", async (reason, rows, expected) => {
    const f = await fixture([...rows]);
    if (reason === "no final terminator") body = body.slice(0, -2);
    if (reason === "no declared length") framing = "chunked";
    if (reason === "another encoding") framing = "brotli";
    if (reason === "schema") body = [[...header].reverse().join(","), ...rows].join("\r\n") + "\r\n";
    if (reason === "desired changed") f.settings.staleAfterRead = true;
    const hold = (await f.run()).stagedHold;
    if (reason === "no final terminator") expect(hold?.nextAction).toContain("No partial inventory");
    expect(hold).toMatchObject({
      heldListings: reason === "absent" ? 1 : 2,
      summary: expect.stringContaining(expected),
      nextAction: expect.any(String),
    });
    expect(calls).toEqual([basisCall]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(JSON.stringify(f.reports)).not.toContain("private-sentinel");
  });
  it("accepts a gzip export that declares its length, as the read-only window observed it", async () => {
    const f = await fixture();
    framing = "gzip";
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(calls).toEqual([basisCall]);
    expect(f.prepare.mock.calls[0]![1]!).toMatchObject({
      seller: f.settings.seller,
      composedRows: [expect.objectContaining({ "TCGplayer Id": "101", "Add to Quantity": "-2" })],
    });
  });
  it.each([
    ["a 401 identity read", { status: 401 }],
    ["a 403 identity read", { status: 403 }],
    ["an identity read that names no seller", { sellerKey: null }],
    ["another signed-in seller", { sellerKey: "someone-else" }],
  ])("asks the seller to sign in after %s, before any Staged read", async (_name, answer) => {
    const f = await fixture();
    Object.assign(identity, answer);
    expect((await f.run()).stagedHold).toEqual({
      heldListings: 2,
      summary: "All automatic TCGplayer inventory changes are paused. TCGplayer needs you to sign in.",
      nextAction: "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    });
    expect(identity.reads).toBe(1);
    expect(calls).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
    // The later work claims report the seller as signed out.
    f.settings.inventoryHold = "none";
    await f.run();
    await f.run();
    expect(f.claimLog.at(-1)?.observed).toBe(`signed-out ${new Date(f.claim.reservedAt).toISOString()}`);
  });
  it("holds without a Staged read when the identity read gives no answer", async () => {
    const f = await fixture();
    identity.status = 503;
    expect((await f.run()).stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(identity.reads).toBe(1);
    expect(calls).toEqual([]);
    expect(f.claimLog.every(({ observed }) => observed === null)).toBe(true);
  });
  it("holds a connection with no confirmed seller before any provider request", async () => {
    const f = await fixture();
    f.settings.seller = null;
    expect((await f.run()).stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(identity.reads).toBe(0);
    expect(calls).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it("asks the seller to sign in when the Staged read itself answers 403", async () => {
    const f = await fixture();
    status = 403;
    expect((await f.run()).stagedHold?.summary).toContain("TCGplayer needs you to sign in");
    expect(calls).toHaveLength(1);
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it("never reads a host pair the recorded qualification does not name", async () => {
    const f = await fixture();
    f.basisReader.identityUrl = reader.identityUrl.replace("api-version=1.0", "x=1");
    expect((await f.run()).stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(identity.reads).toBe(0);
    expect(calls).toEqual([]);
  });
});
