import { createServer } from "node:http";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { marketEvidenceSellerDigest } from "../domain/market-evidence";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { browserPayloadDigest, type ConnectorExecutor } from "../domain/operation-protocol";
import { stagedImportReadUrls } from "../domain/tcgplayer-staged-import-qualification";
import { stagedLiveBasisMaxEncodedBytes } from "../../connector-feed/domain/staged-live-basis";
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

/** A member's Live basis from Live export rows in the fixture's column order, or `missing` when none lists the SKU. */
function liveBasisOf(rows: readonly string[], sku: string) {
  const row = rows.map((line) => line.split(",")).find((cells) => cells[0] === sku);
  if (!row) return { state: "missing" };
  const [id, condition, title, total, , price] = row;
  return {
    state: "fresh",
    totalQuantity: Number(total),
    priceAmountMinor: Math.round(Number(price) * 100),
    referenceColumns: { "TCGplayer Id": id, Condition: condition, Title: title, "Total Quantity": total },
  };
}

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
    /**
     * Each member's Live basis as the server answers it, by operation id. By default the stored Live export holds
     * the same row as the Staged export, so a listing Staged holds shows no foreign pending change.
     */
    liveBasis: new Map<string, unknown>(),
    /** The price Chase Sets last proved for each member's listing, by operation id; by default none. */
    chaseSetsPrice: new Map<string, number>(),
    /** What Chase Sets' own unfinished uploads may have left in Staged for each member, by operation id. */
    leftovers: new Map<string, unknown>(),
    /** Every Live export row as `TCGplayer Id,Condition,Title,Total Quantity,Add to Quantity,TCG Marketplace Price`. */
    live: rows,
    /** Each member's Live basis once the paced wait has passed, by operation id, as if a new export landed. */
    liveBasisAfterWait: new Map<string, unknown>(),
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
      const answered = members.map((member, i) => ({
        ...member,
        liveBasis:
          f.ports.clock.monotonic() > 0 && settings.liveBasisAfterWait.has(member.operationId)
            ? settings.liveBasisAfterWait.get(member.operationId)
            : settings.liveBasis.has(member.operationId)
              ? settings.liveBasis.get(member.operationId)
              : liveBasisOf(settings.live, String(101 + i)),
        chaseSetsPriceAmountMinor: settings.chaseSetsPrice.get(member.operationId) ?? null,
        stagedLeftovers: settings.leftovers.get(member.operationId) ?? [],
      }));
      if (settings.oversizedAuthority)
        return new Response(
          " ".repeat(20000 * 16) +
            JSON.stringify({ dispatch, maxRows: settings.maxRows, members: answered, seller: settings.seller }),
        );
      return Response.json({ dispatch, maxRows: settings.maxRows, members: answered, seller: settings.seller });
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
    /** One run, and what it said besides that Chase Sets answered. */
    observed: async () => {
      const events: string[] = [];
      const result = await coordinator.coordinate({ ...f.input, observe: (event) => events.push(event) });
      return { result, events: events.filter((event) => event !== "answered") };
    },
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
  it("hands a reservation back once when preparation fails after its reads, and closes the provider window", async () => {
    const f = await fixture();
    f.prepare.mockRejectedValueOnce(new Error("private preparation detail"));
    await f.run();
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(f.starts).toEqual([]);
    expect(f.windows.map(({ phase }) => phase)).toEqual(["begin", "complete"]);
    expect(f.reports.map((report) => JSON.parse(report))).toEqual([
      {
        reservationId: f.claim.reservationId,
        outcomes: f.members.map(({ operationId }) =>
          expect.objectContaining({ operationId, outcome: { kind: "abandoned", reason: "claimant-cancelled" } }),
        ),
      },
    ]);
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
  it("says the seller is signed in when a batch is held after the readback proved it, and only then", async () => {
    const pending = await fixture(["101,Near Mint,seller-change,3,-2,1.15", "102,Near Mint,seller-change,1,2,1.00"]);
    const held = await pending.observed();
    expect(held.result.stagedHold?.heldListings).toBe(2);
    expect(pending.dispatchOnce).not.toHaveBeenCalled();
    expect(held.events).toEqual(["signed-in", "reported"]);
    expect(identity.reads).toBe(1);
    expect(calls).toEqual([basisCall]);

    const signedOut = await fixture();
    status = 401;
    expect((await signedOut.observed()).events).not.toContain("signed-in");
    const cut = await fixture();
    body = [header.join(","), ...records].join("\r\n");
    expect((await cut.observed()).events).not.toContain("signed-in");
    const other = await fixture();
    identity.sellerKey = "another-seller-key";
    expect((await other.observed()).events).not.toContain("signed-in");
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
    ["pending", [records[0]!, "102,Near Mint,b,1,-1,1.00"], "changes waiting in TCGplayer Staged"],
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
    ["no header", [], "couldn't verify all"],
    ["schema", records, "couldn't check TCGplayer inventory"],
    ["desired changed", records, "seller or listing details changed"],
  ] as const)("returns no partial run: %s", async (reason, rows, expected) => {
    const f = await fixture([...rows]);
    // The stored Live export lists the two members; only the Staged read is oversized.
    if (reason === "oversize" || reason === "too many rows") f.settings.live = [...records];
    if (reason === "no header") body = "";
    if (reason === "no final terminator") body = body.slice(0, -2);
    if (reason === "no declared length") framing = "chunked";
    if (reason === "another encoding") framing = "brotli";
    if (reason === "schema") body = [[...header].reverse().join(","), ...rows].join("\r\n") + "\r\n";
    if (reason === "desired changed") f.settings.staleAfterRead = true;
    const hold = (await f.run()).stagedHold;
    if (reason === "no final terminator") expect(hold?.nextAction).toContain("No partial inventory");
    expect(hold).toMatchObject({
      heldListings: reason === "absent" || reason === "pending" ? 1 : 2,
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

/**
 * TCGplayer's Staged inventory is a sparse list of staged rows, not a mirror of Live. These cases are shaped like the
 * founder's account (2026-12-21): 34 Staged rows against a much larger Live inventory, most of them someone else's
 * pending price changes, two equal to Live and one not on Live at all, every row with Add to Quantity 0.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
describe("a basis over a sparse Staged list", () => {
  const foreign = [
    ...Array.from({ length: 30 }, (_, i) => `${2001 + i},Near Mint,foreign-pending,${1 + i},0,9.99`),
    "2031,Near Mint,equal-to-live,2,0,1.00",
    "2032,Near Mint,equal-to-live,4,0,3.00",
    "2033,Near Mint,not-on-live,0,0,5.00",
  ];
  /** Member 101 is in Staged; member 102 is not, and Live holds it at 2 for 0.90. */
  const sparse = [records[0]!, ...foreign];
  const live102 = "102,Near Mint,live-title,2,0,0.90";
  const reasons = (f: Awaited<ReturnType<typeof fixture>>) =>
    JSON.parse(f.reports[0]!).outcomes.map((item: { outcome: { reason: string } }) => item.outcome.reason);

  it("composes the member in Staged from its row and the absent member from the stored Live export", async () => {
    const f = await fixture(sparse);
    f.settings.live = [records[0]!, live102];
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(calls).toEqual([basisCall]);
    const run = f.prepare.mock.calls[0]![1]!;
    expect(run.absentFromStaged).toEqual(["operation-2"]);
    expect(run.members).toMatchObject([
      { operationId: "operation-1", basisTotalQuantity: 3, basisPriceAmountMinor: 115 },
      { operationId: "operation-2", basisTotalQuantity: 2, basisPriceAmountMinor: 90 },
    ]);
    // The added row carries the Live export's own cells, in the pinned Staged header's order.
    expect(run.composedRows[1]).toEqual({
      "TCGplayer Id": "102",
      Condition: "Near Mint",
      Title: "live-title",
      "Total Quantity": "2",
      "Add to Quantity": "-1",
      "TCG Marketplace Price": "1.00",
    });
    expect(Object.keys(run.composedRows[1]!)).toEqual(header);
    // The foreign pending rows hold nothing and are never composed.
    expect(run.composedRows.map((row) => row["TCGplayer Id"])).toEqual(["101", "102"]);
    expect(f.dispatchOnce).toHaveBeenCalledOnce();
  });

  it("composes both members from Live when the Staged list holds only its header", async () => {
    const f = await fixture([]);
    f.settings.live = ["101,Near Mint,a,3,0,1.15", live102];
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.absentFromStaged).toEqual(["operation-1", "operation-2"]);
  });

  it.each([
    // Someone else's price waits in Staged for the member: overwriting it would lose their edit.
    ["a foreign pending price", ["101,Near Mint,a,3,0,1.50", ...foreign], null, null, "pending"],
    ["a foreign pending quantity", ["101,Near Mint,a,3,2,1.15", ...foreign], null, null, "pending"],
    // Chase Sets' own proven price is not someone else's change, but a pending quantity still is.
    ["Chase Sets' own price with a pending quantity", ["101,Near Mint,a,3,2,1.50", ...foreign], null, 150, "pending"],
    ["a staged row Live does not list", sparse, { state: "missing" }, null, "pending"],
    [
      "no fresh Live export to compare a staged price with",
      ["101,Near Mint,a,3,0,1.50", ...foreign],
      { state: "stale" },
      null,
      "liveSnapshot",
    ],
  ] as const)("holds only the member with %s", async (_label, rows, basis, own, reason) => {
    const f = await fixture([...rows]);
    f.settings.live = ["101,Near Mint,a,3,0,1.15", live102];
    if (basis) f.settings.liveBasis.set("operation-1", basis);
    if (own !== null) f.settings.chaseSetsPrice.set("operation-1", own);
    const hold = (await f.run()).stagedHold;
    expect(hold).toMatchObject({ heldListings: 1, summary: expect.stringMatching(/^1 listing on hold\. /) });
    expect(reasons(f)).toEqual([`staged-${reason}`, "claimant-cancelled"]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it("replaces a staged price that is Chase Sets' own proven change", async () => {
    const f = await fixture(["101,Near Mint,a,3,0,1.50", ...foreign]);
    f.settings.live = ["101,Near Mint,a,3,0,1.15", live102];
    f.settings.chaseSetsPrice.set("operation-1", 150);
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.members[0]).toMatchObject({ basisPriceAmountMinor: 150 });
  });

  // Each member's target is 1 at 1.00. Issue: https://github.com/chase-sets/chase-sets/issues/13387
  it("finishes Chase Sets' own leftover by uploading only the rest of the change", async () => {
    // Live holds 3; an earlier upload left -1 waiting, so Staged totals 2, and a sale took one more since.
    const f = await fixture(["101,Near Mint,a,1,-1,1.50", ...foreign]);
    f.settings.live = ["101,Near Mint,a,3,0,1.15", live102];
    f.settings.leftovers.set("operation-1", [{ addToQuantity: -1, priceAmountMinor: 150 }]);
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    const run = f.prepare.mock.calls[0]![1]!;
    // Live holds the Staged total less what waits, and the upload adds only what the total still lacks.
    expect(run.members[0]).toMatchObject({ basisTotalQuantity: 2, basisPriceAmountMinor: 150, targetQuantity: 1 });
    expect(run.composedRows[0]).toMatchObject({ "Add to Quantity": "0", "TCG Marketplace Price": "1.00" });
  });

  it("moves a leftover that already equals the target, with a pending quantity or a price alone", async () => {
    for (const [staged, leftover, basisTotalQuantity] of [
      ["101,Near Mint,a,1,-2,1.00", { addToQuantity: -2, priceAmountMinor: 100 }, 3],
      ["101,Near Mint,a,1,0,1.00", { addToQuantity: 0, priceAmountMinor: 100 }, 1],
    ] as const) {
      const f = await fixture([staged, ...foreign]);
      f.settings.live = [`101,Near Mint,a,${basisTotalQuantity},0,1.15`, live102];
      f.settings.leftovers.set("operation-1", [leftover]);
      expect(await f.run()).toMatchObject({ outcome: "ok" });
      const run = f.prepare.mock.calls[0]![1]!;
      expect(run.members[0]).toMatchObject({ basisTotalQuantity, basisPriceAmountMinor: 100 });
      expect(run.composedRows[0]).toMatchObject({ "TCGplayer Id": "101", "Add to Quantity": "0" });
    }
  });

  it("sends nothing for a staged row equal to the target once Live shows the same price", async () => {
    const f = await fixture(["101,Near Mint,a,1,0,1.00", ...foreign]);
    f.settings.live = ["101,Near Mint,a,1,0,1.00", live102];
    f.settings.leftovers.set("operation-1", [{ addToQuantity: 0, priceAmountMinor: 100 }]);
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.members[0]!.csvRow).toBeNull();
  });

  it.each([
    ["a quantity nobody at Chase Sets uploaded", "101,Near Mint,a,4,1,1.50", null, "pending"],
    ["its own quantity at someone else's price", "101,Near Mint,a,2,-1,1.60", null, "pending"],
    ["someone else's units on top of its own", "101,Near Mint,a,3,0,1.60", null, "pending"],
    ["a total smaller than what it says was added", "101,Near Mint,a,0,2,1.50", null, "pending"],
    ["the target already staged and no recent Live export", "101,Near Mint,a,1,0,1.00", "stale", "liveSnapshot"],
  ] as const)("holds a leftover with %s", async (_label, staged, state, reason) => {
    const f = await fixture([staged, ...foreign]);
    f.settings.live = ["101,Near Mint,a,3,0,1.15", live102];
    if (state) f.settings.liveBasis.set("operation-1", { state });
    f.settings.leftovers.set("operation-1", [
      { addToQuantity: -1, priceAmountMinor: 150 },
      { addToQuantity: 2, priceAmountMinor: 150 },
      { addToQuantity: 0, priceAmountMinor: 100 },
    ]);
    expect((await f.run()).stagedHold).toMatchObject({ heldListings: 1 });
    expect(reasons(f)).toEqual([`staged-${reason}`, "claimant-cancelled"]);
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["no list", null],
    ["too many", Array.from({ length: 9 }, () => ({ addToQuantity: 1, priceAmountMinor: 1 }))],
    ["a fraction", [{ addToQuantity: 0.5, priceAmountMinor: 1 }]],
    ["an extra field", [{ addToQuantity: 1, priceAmountMinor: 1, runId: "x" }]],
  ])("treats leftovers with %s as a changed contract and reads nothing", async (_label, leftovers) => {
    const f = await fixture(sparse);
    f.settings.leftovers.set("operation-1", leftovers === null ? "none" : leftovers);
    expect((await f.run()).stagedHold?.summary).toContain("seller or listing details changed");
    expect(calls).toEqual([]);
  });

  it.each([
    ["no Live export inside the age bound", { state: "stale" }, "liveSnapshot", "recent read of your TCGplayer Live"],
    ["a Live export that does not list it", { state: "missing" }, "absent", "couldn't match a listing"],
    [
      "a Live row without a price",
      { state: "fresh", totalQuantity: 2, priceAmountMinor: null, referenceColumns: {} },
      "invalid",
      "invalid price or quantity",
    ],
  ] as const)("holds an absent member with %s", async (_label, basis, reason, copy) => {
    const f = await fixture(sparse);
    f.settings.liveBasis.set("operation-2", basis);
    const hold = (await f.run()).stagedHold;
    expect(hold?.summary).toContain(copy);
    expect(hold?.heldListings).toBe(1);
    expect(reasons(f)).toEqual(["claimant-cancelled", `staged-${reason}`]);
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("refuses a Live row that does not fill the pinned Staged header", async () => {
    const f = await fixture(sparse);
    f.settings.liveBasis.set("operation-2", {
      state: "fresh",
      totalQuantity: 2,
      priceAmountMinor: 90,
      referenceColumns: { "TCGplayer Id": "102", Condition: "Near Mint", "Total Quantity": "2" },
    });
    expect((await f.run()).stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("reads every member's Live basis at the largest encoded size the server sends", async () => {
    const f = await fixture(sparse);
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const padded = (id: string) => {
      const basis = liveBasisOf([records[0]!, live102], id) as { referenceColumns: Record<string, string> };
      // Columns of up to 1,024 characters each, as the grammar allows, filling the encoded bound exactly.
      for (let i = 0; bytes(basis) < stagedLiveBasisMaxEncodedBytes; i++) {
        const room = stagedLiveBasisMaxEncodedBytes - bytes(basis) - `,"pad${i}":""`.length;
        basis.referenceColumns = {
          ...basis.referenceColumns,
          [`pad${i}`]: "x".repeat(Math.max(0, Math.min(1024, room))),
        };
      }
      expect(bytes(basis)).toBe(stagedLiveBasisMaxEncodedBytes);
      return basis;
    };
    f.settings.liveBasis.set("operation-1", padded("101"));
    f.settings.liveBasis.set("operation-2", padded("102"));
    expect(await f.run()).toMatchObject({ outcome: "ok" });
    expect(f.prepare.mock.calls[0]![1]!.absentFromStaged).toEqual(["operation-2"]);
  });

  it("refuses a Live row for another listing", async () => {
    const f = await fixture(sparse);
    f.settings.live = [records[0]!, "102,Lightly Played,live-title,2,0,0.90"];
    f.settings.liveBasis.set("operation-2", {
      state: "fresh",
      totalQuantity: 2,
      priceAmountMinor: 90,
      referenceColumns: { "TCGplayer Id": "102", Condition: "Lightly Played", Title: "x", "Total Quantity": "2" },
    });
    expect((await f.run()).stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown state", { state: "unknown" }],
    ["a fresh basis without its row", { state: "fresh" }],
    ["a negative quantity", { state: "fresh", totalQuantity: -1, priceAmountMinor: 90, referenceColumns: {} }],
    ["an extra field", { state: "stale", capturedAt: "2026-12-21T00:00:00Z" }],
  ])("treats %s as a changed contract and reads nothing", async (_label, basis) => {
    const f = await fixture(sparse);
    f.settings.liveBasis.set("operation-2", basis);
    expect((await f.run()).stagedHold?.summary).toContain("seller or listing details changed");
    expect(calls).toEqual([]);
  });

  it("treats a Live basis that changed across the paced wait as changed", async () => {
    const f = await fixture(sparse);
    f.settings.live = [records[0]!, live102];
    f.settings.liveBasisAfterWait.set("operation-2", { state: "stale" });
    expect((await f.run()).stagedHold?.summary).toContain("seller or listing details changed");
    expect(calls).toEqual([]);
  });
});
